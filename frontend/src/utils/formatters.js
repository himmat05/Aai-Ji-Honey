/**
 * Format number as INR currency
 */
export const formatCurrency = (amount) => {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(amount || 0);
};

/**
 * Format Date to localized string
 */
export const formatDate = (dateInput) => {
  if (!dateInput) return '';
  return new Date(dateInput).toLocaleDateString('en-IN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

/**
 * Extract weight numeric value, normalized unit ('g' | 'kg'), grams, and label from product object.
 */
export const parseProductWeight = (product) => {
  if (!product || typeof product !== 'object') {
    return { weight: null, unit: 'g', grams: 0, label: '', jarLabel: '' };
  }

  let weightNum = null;
  let unit = product.weightUnit === 'kg' ? 'kg' : 'g';

  if (product.weight !== undefined && product.weight !== null && String(product.weight).trim() !== '') {
    const parsed = parseFloat(product.weight);
    if (!isNaN(parsed) && parsed > 0) {
      weightNum = parsed;
    }
  }

  if (weightNum === null && product.name) {
    const match = String(product.name).match(/(\d+(?:\.\d+)?)\s*(kgs?|grams?|gms?|g)\b/i);
    if (match) {
      const parsed = parseFloat(match[1]);
      if (!isNaN(parsed) && parsed > 0) {
        weightNum = parsed;
        unit = match[2].toLowerCase().startsWith('k') ? 'kg' : 'g';
      }
    }
  }

  if (weightNum === null) {
    return { weight: null, unit: 'g', grams: 0, label: '', jarLabel: '' };
  }

  const grams = unit === 'kg' ? Math.round(weightNum * 1000) : Math.round(weightNum);
  const label = `${weightNum}${unit}`;
  return {
    weight: weightNum,
    unit,
    grams,
    label,
    jarLabel: `${label} Jar`,
  };
};

/**
 * Format total weight in grams cleanly into g or kg.
 */
export const formatTotalGrams = (totalGrams) => {
  if (!totalGrams || totalGrams <= 0) return '';
  if (totalGrams >= 1000) {
    const kgs = parseFloat((totalGrams / 1000).toFixed(2));
    return `${kgs}kg`;
  }
  return `${Math.round(totalGrams)}g`;
};

/**
 * Extract legacy flavour hint from older order product names (e.g. "Aai Ji Honey (400gm) Berseem Flora").
 */
const parseFlavourFromName = (name) => {
  if (!name || typeof name !== 'string' || /cart\s+checkout/i.test(name)) return '';
  let cleaned = name
    .replace(/aai\s*ji\s*honey/gi, '')
    .replace(/\(?\s*\d+(?:\.\d+)?\s*(?:kgs?|grams?|gms?|g)\s*\)?/gi, '')
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned;
};

export const FREE_SHIPPING_THRESHOLD = 999;
export const STANDARD_DELIVERY_FEE = 50;
export const GST_RATE = 0.05;

/**
 * Normalize complete product metadata (flavour, jar weight, total weight, billing, items)
 * for any order (Buy Now, Multi-item Cart Checkout, or legacy historical orders).
 */
export const getOrderProductMeta = (order) => {
  const prod = order?.product || {};
  const qty = Math.max(1, parseInt(order?.quantity, 10) || 1);
  const items = Array.isArray(prod.items) && prod.items.length > 0 ? prod.items : null;

  // 1. Flavour Resolution
  let flavour = prod.flavour ? String(prod.flavour).trim() : '';
  if (!flavour && items) {
    flavour = Array.from(new Set(items.map((i) => i.flavour).filter(Boolean))).join(', ');
  }
  if (!flavour) {
    flavour = parseFlavourFromName(prod.name) || 'Wild Flora Blossom';
  }

  // 2. Weight Resolution (Single Jar Pack Size + Total Order Weight)
  let jarWeightLabel = '';
  let totalWeightLabel = '';

  if (items) {
    let sumGrams = 0;
    const itemWeights = [];
    for (const it of items) {
      const itQty = Math.max(1, parseInt(it.quantity, 10) || 1);
      const pw = parseProductWeight(it);
      if (pw.grams > 0) {
        sumGrams += pw.grams * itQty;
        itemWeights.push(pw.jarLabel);
      }
    }
    const uniqueWeights = Array.from(new Set(itemWeights));
    jarWeightLabel = uniqueWeights.length === 1 ? uniqueWeights[0] : uniqueWeights.length > 1 ? 'Mixed Packs' : 'Standard Pack';
    totalWeightLabel = sumGrams > 0 ? formatTotalGrams(sumGrams) : '';
  } else {
    const pw = parseProductWeight(prod);
    if (pw.grams > 0) {
      jarWeightLabel = pw.jarLabel;
      totalWeightLabel = formatTotalGrams(pw.grams * qty);
    } else {
      jarWeightLabel = 'Standard Pack';
    }
  }

  // 3. Billing Resolution (Aligned 100% with Checkout & Razorpay calculation)
  const hasUnitPrice = prod.price !== undefined && prod.price !== null && Number(prod.price) > 0;
  const unitPrice = hasUnitPrice
    ? Number(prod.price)
    : items && items.length === 1 && items[0].price
    ? Number(items[0].price)
    : null;

  const itemsSum = items
    ? items.reduce((sum, it) => {
        const itQty = Math.max(1, parseInt(it.quantity, 10) || 1);
        const line =
          it.totalprice !== undefined && it.totalprice !== null
            ? Number(it.totalprice)
            : (Number(it.price) || 0) * itQty;
        return sum + line;
      }, 0)
    : null;

  const subtotalBilled =
    prod.subtotal !== undefined && prod.subtotal !== null
      ? Number(prod.subtotal)
      : unitPrice !== null
      ? unitPrice * qty
      : itemsSum !== null
      ? itemsSum
      : Number(prod.totalprice || 0);

  const couponCode = prod.coupon || null;
  const couponDiscount = Math.max(0, Number(prod.couponDiscount || 0));
  const taxableAmount = Math.max(0, subtotalBilled - couponDiscount);
  const deliveryFee =
    prod.shipping !== undefined && prod.shipping !== null
      ? Number(prod.shipping)
      : subtotalBilled === 0 || subtotalBilled >= FREE_SHIPPING_THRESHOLD
      ? 0
      : STANDARD_DELIVERY_FEE;
  const gstAmount =
    prod.tax !== undefined && prod.tax !== null
      ? Number(prod.tax)
      : Math.round(taxableAmount * GST_RATE);
  const computedTotal = Math.max(0, Math.round(taxableAmount + deliveryFee + gstAmount));

  const paidTotal =
    prod.totalprice !== undefined && prod.totalprice !== null ? Number(prod.totalprice) : null;

  return {
    name: prod.name || 'Artisanal Honey',
    flavour,
    quantity: qty,
    jarWeightLabel,
    totalWeightLabel,
    unitPrice,
    subtotalBilled,
    couponCode,
    couponDiscount,
    taxableAmount,
    deliveryFee,
    gstAmount,
    computedTotal,
    paidTotal,
    items,
  };
};
