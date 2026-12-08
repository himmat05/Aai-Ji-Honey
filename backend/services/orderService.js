const db = require('../config/db');
const crypto = require('crypto');

/**
 * Extract numeric weight and unit ('g' or 'kg') from a product name string if missing.
 */
const parseWeightFromName = (name) => {
  if (!name || typeof name !== 'string') return { weight: null, weightUnit: 'g' };
  const match = name.match(/(\d+(?:\.\d+)?)\s*(kgs?|grams?|gms?|g)\b/i);
  if (!match) return { weight: null, weightUnit: 'g' };
  const num = parseFloat(match[1]);
  if (isNaN(num) || num <= 0) return { weight: null, weightUnit: 'g' };
  const unit = match[2].toLowerCase().startsWith('k') ? 'kg' : 'g';
  return { weight: num, weightUnit: unit };
};

/**
 * Fetch product catalog metadata (flavour, weight, weightUnit) for a list of IDs.
 */
const fetchProductCatalogMap = async (productIds = []) => {
  const uniqueIds = Array.from(new Set(productIds.filter(Boolean).map(String)));
  const catalogMap = new Map();
  if (uniqueIds.length === 0) return catalogMap;

  try {
    const res = await db.query(
      `SELECT id, name, flavour, weight::float AS weight, COALESCE(weight_unit, 'g') AS "weightUnit"
       FROM products
       WHERE id = ANY($1::varchar[])`,
      [uniqueIds]
    );
    for (const row of res.rows) {
      catalogMap.set(String(row.id), {
        id: row.id,
        name: row.name,
        flavour: row.flavour || null,
        weight: row.weight !== null && row.weight !== undefined ? parseFloat(row.weight) : null,
        weightUnit: row.weightUnit || 'g',
      });
    }
  } catch (err) {
    console.warn('Could not fetch product catalog metadata for orders:', err.message);
  }
  return catalogMap;
};

/**
 * Enrich a single product object (and its items array if present) with DB flavour & weight.
 */
const enrichProductObject = (rawProduct, catalogMap) => {
  let prod = rawProduct;
  if (typeof prod === 'string') {
    try {
      prod = JSON.parse(prod);
    } catch (e) {
      prod = {};
    }
  }
  if (!prod || typeof prod !== 'object') prod = {};

  const enriched = { ...prod };
  if (enriched.price !== undefined && enriched.price !== null) {
    enriched.price = parseFloat(enriched.price) || 0;
  }

  const pid = enriched.id || enriched._id || enriched.productId;
  const dbMatch = pid ? catalogMap.get(String(pid)) : null;

  if (!enriched.flavour && dbMatch?.flavour) {
    enriched.flavour = dbMatch.flavour;
  }

  if (enriched.weight === undefined || enriched.weight === null || enriched.weight === '') {
    if (dbMatch && dbMatch.weight !== null && dbMatch.weight !== undefined) {
      enriched.weight = dbMatch.weight;
      enriched.weightUnit = dbMatch.weightUnit || 'g';
    } else {
      const parsed = parseWeightFromName(enriched.name);
      if (parsed.weight !== null) {
        enriched.weight = parsed.weight;
        enriched.weightUnit = parsed.weightUnit;
      }
    }
  } else {
    enriched.weight = parseFloat(enriched.weight) || null;
    enriched.weightUnit = enriched.weightUnit === 'kg' ? 'kg' : 'g';
  }

  if (Array.isArray(enriched.items) && enriched.items.length > 0) {
    enriched.items = enriched.items.map((it) => enrichProductObject(it, catalogMap));
    if (!enriched.flavour) {
      const flavours = Array.from(
        new Set(enriched.items.map((i) => i.flavour).filter(Boolean))
      );
      if (flavours.length > 0) enriched.flavour = flavours.join(', ');
    }
  }

  return enriched;
};

/**
 * Collect referenced product IDs across a list of order rows and hydrate their product metadata.
 */
const enrichOrderRows = async (rows = []) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const parsedRows = rows.map((o) => {
    let prod = o.product;
    if (typeof prod === 'string') {
      try { prod = JSON.parse(prod); } catch (e) { prod = {}; }
    }
    return { ...o, product: prod || {} };
  });

  const ids = [];
  for (const row of parsedRows) {
    const p = row.product;
    if (p.id || p._id || p.productId) ids.push(p.id || p._id || p.productId);
    if (Array.isArray(p.items)) {
      for (const item of p.items) {
        if (item?.id || item?._id || item?.productId) {
          ids.push(item.id || item._id || item.productId);
        }
      }
    }
  }

  const catalogMap = await fetchProductCatalogMap(ids);
  return parsedRows.map((row) => ({
    ...row,
    product: enrichProductObject(row.product, catalogMap),
  }));
};

/**
 * Generate sequential invoice number
 * Format: AJh/{nextYear},{paddedCount}
 */
const generateInvoiceNumber = async () => {
  const res = await db.query('SELECT COUNT(*) FROM orders');
  const count = parseInt(res.rows[0].count, 10) || 0;
  const next = count + 1;
  const year = new Date().getFullYear();
  return `AJh/${year},${String(next).padStart(4, '0')}`;
};

/**
 * Create a new customer order in Neon PostgreSQL
 */
const createOrder = async (orderData) => {
  const invoiceNumber = await generateInvoiceNumber();
  const id = crypto.randomBytes(12).toString('hex'); // 24-char hex matches MongoDB ObjectId format

  // Attach items list into product JSON if provided (e.g. Cart Checkout) and enrich from catalog
  const baseProduct = { ...(orderData.product || {}) };
  if (Array.isArray(orderData.items) && orderData.items.length > 0 && !Array.isArray(baseProduct.items)) {
    baseProduct.items = orderData.items;
  }

  const candidateIds = [
    baseProduct.id || baseProduct._id || baseProduct.productId,
    ...(Array.isArray(baseProduct.items)
      ? baseProduct.items.map((i) => i?.id || i?._id || i?.productId)
      : []),
  ];
  const catalogMap = await fetchProductCatalogMap(candidateIds);
  const enrichedProduct = enrichProductObject(baseProduct, catalogMap);

  const queryText = `
    INSERT INTO orders (id, name, email, mobile, address, quantity, product, invoice_number, payment_id, status, user_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING id AS "_id", name, email, mobile, address, quantity, product, 
              invoice_number AS "invoiceNumber", payment_id AS "paymentId", 
              status, created_at AS "createdAt", user_id AS "userId"
  `;

  const values = [
    id,
    orderData.name,
    orderData.email || null,
    orderData.mobile,
    orderData.address,
    parseInt(orderData.quantity, 10) || 1,
    JSON.stringify(enrichedProduct),
    invoiceNumber,
    orderData.paymentId || null,
    orderData.status || 'Pending',
    orderData.userId || orderData.user_id || null,
  ];

  const res = await db.query(queryText, values);
  const [hydrated] = await enrichOrderRows(res.rows);
  return hydrated || null;
};

/**
 * Get paginated orders from Neon PostgreSQL
 */
const getOrders = async (page = 1, limit = 10) => {
  const pageNum = parseInt(page, 10) || 1;
  const limitNum = parseInt(limit, 10) || 10;
  const offset = (pageNum - 1) * limitNum;

  const queryText = `
    SELECT id AS "_id", name, email, mobile, address, quantity, product, 
           invoice_number AS "invoiceNumber", payment_id AS "paymentId", 
           status, created_at AS "createdAt"
    FROM orders
    ORDER BY created_at DESC
    LIMIT $1 OFFSET $2
  `;

  const res = await db.query(queryText, [limitNum, offset]);
  return enrichOrderRows(res.rows);
};

/**
 * Update order status
 */
const updateOrderStatus = async (id, status) => {
  const queryText = `
    UPDATE orders
    SET status = $1
    WHERE id = $2
    RETURNING id AS "_id", name, email, mobile, address, quantity, product, 
              invoice_number AS "invoiceNumber", payment_id AS "paymentId", 
              status, created_at AS "createdAt"
  `;
  const res = await db.query(queryText, [status, id]);
  const [hydrated] = await enrichOrderRows(res.rows);
  return hydrated || null;
};

/**
 * Delete order by ID
 */
const deleteOrder = async (id) => {
  const res = await db.query('DELETE FROM orders WHERE id = $1 RETURNING id', [id]);
  return res.rows[0] || null;
};

/**
 * Get all orders placed by a specific customer (matching user_id or email)
 */
const getOrdersByCustomer = async (userId, email) => {
  const normalizedEmail = email ? email.toLowerCase().trim() : null;
  const queryText = `
    SELECT id AS "_id", name, email, mobile, address, quantity, product, 
           invoice_number AS "invoiceNumber", payment_id AS "paymentId", 
           status, created_at AS "createdAt", user_id AS "userId"
    FROM orders
    WHERE (user_id IS NOT NULL AND user_id = $1)
       OR (email IS NOT NULL AND LOWER(email) = LOWER($2))
    ORDER BY created_at DESC
  `;

  const res = await db.query(queryText, [userId || '', normalizedEmail || '']);
  return enrichOrderRows(res.rows);
};

module.exports = {
  generateInvoiceNumber,
  createOrder,
  getOrders,
  updateOrderStatus,
  deleteOrder,
  getOrdersByCustomer,
};
