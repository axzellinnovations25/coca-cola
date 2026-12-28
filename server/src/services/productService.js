const pool = require('../db');
const messagingService = require('./messagingService');
const { createHash, randomUUID } = require('crypto');
const {
  ORDER_FINANCIALS_CTES,
  getOrderFinancials,
  getShopCreditSummary,
} = require('./financialService');

const LEGACY_AMOUNT_RETURN_ITEM_PREFIX = 'legacy-return-amount:';

function invoiceNumberFromFingerprint(requestFingerprint) {
  if (!requestFingerprint || !String(requestFingerprint).startsWith('legacy:')) return null;
  return String(requestFingerprint).slice('legacy:'.length) || null;
}

function normalizeInvoiceNumber(invoiceNumber) {
  if (invoiceNumber === undefined) return undefined;
  const normalized = String(invoiceNumber || '').trim();
  if (!normalized) return null;
  if (normalized.length > 80) throw new Error('Invoice number must be 80 characters or less');
  return normalized;
}

async function logProductAction({ product_id, user_id, action, details, client }) {
  const logId = randomUUID();
  const executor = client || pool;
  await executor.query(
    'INSERT INTO product_logs (id, product_id, user_id, action, details, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
    [logId, product_id, user_id, action, details ? JSON.stringify(details) : null]
  );
}

async function logOrderAction({ order_id, sales_rep_id, action, details, client }) {
  const executor = client || pool;

  // If this is a create action, fetch product names for the items
  if (action === 'create' && details && details.items) {
    try {
      //console.log('Logging order creation with items:', details.items);
      
      // Get product IDs from the items
      const productIds = details.items.map(item => item.product_id);
      //console.log('Product IDs to fetch:', productIds);
      
      // Fetch product names
      const productNamesQuery = await executor.query(
        'SELECT id, name FROM products WHERE id = ANY($1)',
        [productIds]
      );
      //console.log('Product names query result:', productNamesQuery.rows);
      
      // Create a map of product_id to product_name
      const productMap = {};
      productNamesQuery.rows.forEach(product => {
        productMap[product.id] = product.name;
      });
      //console.log('Product map:', productMap);
      
      // Update the items in details to include product names
      details.items = details.items.map(item => ({
        ...item,
        product_name: productMap[item.product_id] || 'Unknown Product'
      }));
      //console.log('Updated items with product names:', details.items);
    } catch (error) {
      //console.error('Error fetching product names for order log:', error);
      // Continue without product names if there's an error
    }
  }

  if (action === 'return' && details && details.returned_items) {
    try {
      const productIds = details.returned_items.map(item => item.product_id);
      const productNamesQuery = await executor.query(
        'SELECT id, name FROM products WHERE id = ANY($1)',
        [productIds]
      );
      const productMap = {};
      productNamesQuery.rows.forEach(product => {
        productMap[product.id] = product.name;
      });
      details.returned_items = details.returned_items.map(item => ({
        ...item,
        product_name: productMap[item.product_id] || 'Unknown Product'
      }));
    } catch (error) {
      // Continue without product names if there's an error
    }
  }
  
  await executor.query(
    'INSERT INTO order_logs (order_id, sales_rep_id, action, details, created_at) VALUES ($1, $2, $3, $4, NOW())',
    [order_id, sales_rep_id, action, details ? JSON.stringify(details) : null]
  );
}

async function logPaymentAction({ payment_id, order_id, sales_rep_id, action, details, client }) {
  const logId = randomUUID();
  const executor = client || pool;
  await executor.query(
    'INSERT INTO payment_logs (id, payment_id, order_id, sales_rep_id, action, details, created_at) VALUES ($1, $2, $3, $4, $5, $6, NOW())',
    [logId, payment_id, order_id, sales_rep_id, action, details ? JSON.stringify(details) : null]
  );
}

async function listProducts() {
  const result = await pool.query('SELECT * FROM products ORDER BY created_at DESC');
  return result.rows;
}

function normalizeUnitsPerCase(units_per_case) {
  const parsed = Number(units_per_case);
  if (!Number.isInteger(parsed) || parsed < 1) return 12;
  return parsed;
}

async function addProduct({ name, description, unit_price, stock, units_per_case, user_id }) {
  const id = randomUUID();
  const unitsPerCase = normalizeUnitsPerCase(units_per_case);
  const result = await pool.query(
    `INSERT INTO products (id, name, description, unit_price, stock, units_per_case)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [id, name, description, unit_price, stock, unitsPerCase]
  );
  const product = result.rows[0];
  await logProductAction({ product_id: product.id, user_id, action: 'add', details: { name, description, unit_price, stock, units_per_case: unitsPerCase } });
  return product;
}

async function editProduct({ id, name, description, unit_price, stock, units_per_case, user_id }) {
  // Fetch before for log
  const beforeRes = await pool.query('SELECT * FROM products WHERE id = $1', [id]);
  if (beforeRes.rows.length === 0) throw new Error('Product not found');
  const before = beforeRes.rows[0];
  const unitsPerCase = units_per_case === undefined || units_per_case === null || units_per_case === ''
    ? before.units_per_case
    : normalizeUnitsPerCase(units_per_case);
  const result = await pool.query(
    `UPDATE products SET name = $1, description = $2, unit_price = $3, stock = $4, units_per_case = $5, updated_at = now()
     WHERE id = $6 RETURNING *`,
    [name, description, unit_price, stock, unitsPerCase, id]
  );
  if (result.rows.length === 0) throw new Error('Product not found');
  const after = result.rows[0];
  await logProductAction({ product_id: id, user_id, action: 'edit', details: { before, after } });
  return after;
}

async function deleteProduct(id, user_id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Fetch before for log
    const beforeRes = await client.query('SELECT * FROM products WHERE id = $1', [id]);
    if (beforeRes.rows.length === 0) throw new Error('Product not found');
    const before = beforeRes.rows[0];

    // Prevent deleting products that are referenced by orders.
    // Keeping order history is usually required; deleting would violate FK constraints.
    const orderItemRefRes = await client.query(
      'SELECT 1 FROM order_items WHERE product_id = $1 LIMIT 1',
      [id]
    );
    if (orderItemRefRes.rows.length > 0) {
      throw new Error('Cannot delete product: it is used in existing orders');
    }

    // Log before deleting, while the product row still exists (FK on product_logs.product_id).
    await logProductAction({
      product_id: id,
      user_id,
      action: 'delete',
      details: { before },
      client
    });

    // Remove dependent rows to satisfy FK constraints (preserving product deletion).
    await client.query('DELETE FROM product_logs WHERE product_id = $1', [id]);

    const result = await client.query('DELETE FROM products WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) throw new Error('Product not found');
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

async function listProductLogs() {
  const result = await pool.query(`
    SELECT l.*, u.email as user_email, u.role as user_role, p.name as product_name
    FROM product_logs l
    LEFT JOIN users u ON l.user_id = u.id
    LEFT JOIN products p ON l.product_id = p.id
    ORDER BY l.created_at DESC
  `);
  return result.rows;
}

async function listShops() {
  const result = await pool.query(`
    SELECT s.*, u.first_name as sales_rep_first_name, u.last_name as sales_rep_last_name
    FROM shops s
    LEFT JOIN users u ON s.sales_rep_id = u.id
    ORDER BY s.created_at DESC
  `);
  return result.rows;
}

function normalizeShopPayload({ name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills }) {
  const text = (value) => {
    if (value === undefined || value === null) return '';
    const trimmed = String(value).trim();
    return trimmed;
  };
  const nullableText = (value) => {
    const trimmed = text(value);
    return trimmed || null;
  };
  const shopName = text(name);
  const maxBillAmount = Number(max_bill_amount);
  const maxActiveBills = Number.parseInt(max_active_bills, 10);

  if (!shopName) throw new Error('Shop name is required');
  if (!Number.isFinite(maxBillAmount)) throw new Error('Max bill amount is required');
  if (!Number.isFinite(maxActiveBills)) throw new Error('Max active bills is required');

  return {
    name: shopName,
    address: nullableText(address),
    owner_nic: nullableText(owner_nic),
    email: nullableText(email),
    phone: nullableText(phone),
    sales_rep_id: nullableText(sales_rep_id),
    max_bill_amount: maxBillAmount,
    max_active_bills: maxActiveBills,
  };
}

async function addShop({ name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills, user_id }) {
  const shopPayload = normalizeShopPayload({ name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills });
  const id = randomUUID();
  const result = await pool.query(
    `INSERT INTO shops (id, name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      id,
      shopPayload.name,
      shopPayload.address,
      shopPayload.owner_nic,
      shopPayload.email,
      shopPayload.phone,
      shopPayload.sales_rep_id,
      shopPayload.max_bill_amount,
      shopPayload.max_active_bills,
    ]
  );
  const shop = result.rows[0];
  await logShopAction({ shop_id: shop.id, user_id, action: 'add', details: shopPayload });
  return shop;
}

async function editShop({ id, name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills, user_id }) {
  const shopPayload = normalizeShopPayload({ name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills });
  const beforeRes = await pool.query('SELECT * FROM shops WHERE id = $1', [id]);
  if (beforeRes.rows.length === 0) throw new Error('Shop not found');
  const before = beforeRes.rows[0];
  const result = await pool.query(
    `UPDATE shops SET name = $1, address = $2, owner_nic = $3, email = $4, phone = $5, sales_rep_id = $6, max_bill_amount = $7, max_active_bills = $8, updated_at = now()
     WHERE id = $9 RETURNING *`,
    [
      shopPayload.name,
      shopPayload.address,
      shopPayload.owner_nic,
      shopPayload.email,
      shopPayload.phone,
      shopPayload.sales_rep_id,
      shopPayload.max_bill_amount,
      shopPayload.max_active_bills,
      id,
    ]
  );
  if (result.rows.length === 0) throw new Error('Shop not found');
  const after = result.rows[0];
  await logShopAction({ shop_id: id, user_id, action: 'edit', details: { before, after } });
  return after;
}

async function deleteShop(id, user_id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const beforeRes = await client.query('SELECT * FROM shops WHERE id = $1', [id]);
    if (beforeRes.rows.length === 0) throw new Error('Shop not found');

    // Prevent deleting shops that are referenced by orders (keep order history).
    const orderRefRes = await client.query('SELECT 1 FROM orders WHERE shop_id = $1 LIMIT 1', [id]);
    if (orderRefRes.rows.length > 0) {
      throw new Error('Cannot delete shop: it is used in existing orders');
    }

    // Remove dependent rows to satisfy FK constraints.
    await client.query('DELETE FROM shop_logs WHERE shop_id = $1', [id]);

    const result = await client.query('DELETE FROM shops WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) throw new Error('Shop not found');

    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

async function logShopAction({ shop_id, user_id, action, details }) {
  const logId = randomUUID();
  await pool.query(
    'INSERT INTO shop_logs (id, shop_id, user_id, action, details, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
    [logId, shop_id, user_id, action, details ? JSON.stringify(details) : null]
  );
}

async function listShopLogs() {
  const result = await pool.query(`
    SELECT l.*, u.email as user_email, u.role as user_role, s.name as shop_name
    FROM shop_logs l
    LEFT JOIN users u ON l.user_id = u.id
    LEFT JOIN shops s ON l.shop_id = s.id
    ORDER BY l.created_at DESC
  `);
  return result.rows;
}

async function listAssignedShops(sales_rep_id) {
  const result = await pool.query(`
    WITH ${ORDER_FINANCIALS_CTES},
    shop_financials AS (
      SELECT shop_id,
        COALESCE(SUM(outstanding) FILTER (WHERE status = 'approved'), 0) AS collectible_outstanding,
        COALESCE(SUM(outstanding) FILTER (WHERE status = 'approved' AND NOT is_legacy), 0) AS credit_outstanding,
        COALESCE(SUM(outstanding) FILTER (WHERE status = 'approved' AND is_legacy), 0) AS legacy_outstanding,
        COALESCE(SUM(gross_total) FILTER (WHERE status = 'pending' AND NOT is_legacy), 0) AS pending_order_value,
        COUNT(*) FILTER (
          WHERE NOT is_legacy AND ((status = 'approved' AND outstanding > 0) OR status = 'pending')
        ) AS active_bills
      FROM order_financials
      GROUP BY shop_id
    )
    SELECT s.*,
      u.first_name AS sales_rep_first_name,
      u.last_name AS sales_rep_last_name,
      COALESCE(sf.collectible_outstanding, 0) AS current_outstanding,
      -- Older APKs calculate available credit locally from this field. Keep the
      -- full balance in current_outstanding, but expose only credit-limit-bearing
      -- (non-legacy) invoices here so those APKs do not count legacy bills.
      COALESCE(sf.credit_outstanding, 0) AS collectible_outstanding,
      COALESCE(sf.credit_outstanding, 0) AS credit_outstanding,
      COALESCE(sf.legacy_outstanding, 0) AS legacy_outstanding,
      COALESCE(sf.pending_order_value, 0) AS pending_order_value,
      COALESCE(sf.credit_outstanding, 0) + COALESCE(sf.pending_order_value, 0) AS credit_used,
      GREATEST(s.max_bill_amount::numeric - COALESCE(sf.credit_outstanding, 0) - COALESCE(sf.pending_order_value, 0), 0) AS available_credit,
      COALESCE(sf.active_bills, 0) AS active_bills
    FROM shops s
    LEFT JOIN shop_financials sf ON sf.shop_id = s.id
    LEFT JOIN users u ON u.id = s.sales_rep_id
    WHERE ($1::text IS NULL OR s.sales_rep_id = $1)
    ORDER BY s.created_at DESC
  `, [sales_rep_id]);
  // Legacy APK search calls toLowerCase() on these fields without null checks.
  // Preserve the original API contract even when newer shop records are incomplete.
  return result.rows.map((shop) => ({
    ...shop,
    name: String(shop.name || ''),
    address: String(shop.address || ''),
    phone: String(shop.phone || ''),
  }));
}

async function getAdminOrderEntryOptions() {
  const [shops, products, representativesRes] = await Promise.all([
    listAssignedShops(null),
    listOrderProducts(),
    pool.query(`
      SELECT id, first_name, last_name, email
      FROM users
      WHERE role = 'representative'
      ORDER BY first_name ASC, last_name ASC
    `),
  ]);

  return {
    shops,
    products,
    representatives: representativesRes.rows,
  };
}

async function listOrderProducts() {
  const result = await pool.query(`
    SELECT *, (stock - reserved_stock) AS available_stock
    FROM products
    ORDER BY name ASC
  `);
  return result.rows;
}

function buildOrderFingerprint({ shop_id, sales_rep_id, notes, items }) {
  const canonicalItems = items
    .map(item => ({
      product_id: String(item.product_id),
      quantity: Number(item.quantity),
      unit_price: Number(item.unit_price),
    }))
    .sort((a, b) => (
      a.product_id.localeCompare(b.product_id)
      || a.unit_price - b.unit_price
      || a.quantity - b.quantity
    ));

  return createHash('sha256')
    .update(JSON.stringify({
      shop_id: String(shop_id),
      sales_rep_id: String(sales_rep_id),
      notes: notes || '',
      items: canonicalItems,
    }))
    .digest('hex');
}

async function createOrder({ shop_id, sales_rep_id, notes, items, created_by_admin_id = null }) {
  if (!shop_id || !sales_rep_id) throw new Error('Shop and sales representative are required');
  if (!Array.isArray(items) || items.length === 0) throw new Error('At least one order item is required');

  const normalizedItems = items.map(item => {
    const quantity = Number(item.quantity);
    const unitPrice = Number(item.unit_price);
    if (!item.product_id || !Number.isInteger(quantity) || quantity <= 0) {
      throw new Error('Each order item must have a product and a positive whole-number quantity');
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new Error('Each order item must have a valid unit price');
    }
    return {
      product_id: String(item.product_id),
      quantity,
      unit_price: unitPrice,
    };
  });

  const orderId = randomUUID();
  const total = Math.round((
    normalizedItems.reduce((sum, item) => sum + (item.unit_price * item.quantity), 0)
    + Number.EPSILON
  ) * 100) / 100;
  const requestFingerprint = buildOrderFingerprint({
    shop_id,
    sales_rep_id,
    notes,
    items: normalizedItems,
  });

  // Aggregate total quantity needed per product (handles free-item duplicates)
  const productQuantities = new Map();
  for (const item of normalizedItems) {
    const existing = productQuantities.get(item.product_id) || 0;
    productQuantities.set(item.product_id, existing + Number(item.quantity));
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Serialize order creation per shop. This makes credit checks consistent and
    // ensures an APK retry waits for the original request before checking for it.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`create-order:${shop_id}`]);

    const representativeRes = await client.query(
      `SELECT id FROM users WHERE id = $1 AND role = 'representative'`,
      [sales_rep_id]
    );
    if (representativeRes.rows.length === 0) throw new Error('Sales representative not found');

    const duplicateRes = await client.query(
      `SELECT *
       FROM orders
       WHERE shop_id = $1
         AND sales_rep_id = $2
         AND request_fingerprint = $3
         AND created_at::timestamptz >= NOW() - INTERVAL '5 minutes'
       ORDER BY created_at::timestamptz DESC
       LIMIT 1`,
      [shop_id, sales_rep_id, requestFingerprint]
    );
    if (duplicateRes.rows.length > 0) {
      await client.query('COMMIT');
      return duplicateRes.rows[0];
    }

    // Perform credit validation while holding the per-shop transaction lock.
    const shop = await getShopCreditSummary(shop_id, client);
    if (!shop) throw new Error('Shop not found');
    const availableCredit = shop.available_credit;
    if (total > availableCredit) {
      throw new Error(`Order total exceeds available credit (${availableCredit.toFixed(2)} LKR).`);
    }
    if (shop.active_bills >= shop.max_active_bills) {
      throw new Error(`Shop has reached the maximum number of active bills (${shop.max_active_bills}).`);
    }

    const productIds = Array.from(productQuantities.keys()).sort();
    const stockRes = await client.query(
      `SELECT id, stock, reserved_stock, name
       FROM products
       WHERE id = ANY($1::text[])
       ORDER BY id
       FOR UPDATE`,
      [productIds]
    );
    if (stockRes.rows.length !== productIds.length) throw new Error('Product not found');

    const productsById = new Map(stockRes.rows.map(product => [String(product.id), product]));
    for (const [productId, totalQty] of productQuantities) {
      const product = productsById.get(productId);
      if (!product) throw new Error('Product not found');
      const { stock, reserved_stock, name } = product;
      const available = Number(stock) - Number(reserved_stock);
      if (totalQty > available) {
        throw new Error(`Insufficient stock for "${name}". Available: ${available}, Requested: ${totalQty}`);
      }
    }

    const reservationRows = Array.from(productQuantities, ([product_id, quantity]) => ({
      product_id,
      quantity,
    }));
    await client.query(
      `UPDATE products AS p
       SET reserved_stock = p.reserved_stock + reservation.quantity
       FROM jsonb_to_recordset($1::jsonb) AS reservation(product_id text, quantity integer)
       WHERE p.id = reservation.product_id`,
      [JSON.stringify(reservationRows)]
    );

    // Create order and items
    const orderRes = await client.query(
      `INSERT INTO orders (id, shop_id, sales_rep_id, notes, total, status, created_at, request_fingerprint)
       VALUES ($1, $2, $3, $4, $5, 'pending', NOW(), $6) RETURNING *`,
      [orderId, shop_id, sales_rep_id, notes, total, requestFingerprint]
    );
    const order = orderRes.rows[0];

    const orderItemRows = normalizedItems.map(item => ({
      id: randomUUID(),
      product_id: item.product_id,
      unit_price: item.unit_price,
      quantity: item.quantity,
      total: Math.round(((item.unit_price * item.quantity) + Number.EPSILON) * 100) / 100,
    }));
    await client.query(
      `INSERT INTO order_items (id, order_id, product_id, unit_price, quantity, total)
       SELECT item.id, $2, item.product_id, item.unit_price, item.quantity, item.total
       FROM jsonb_to_recordset($1::jsonb) AS item(
         id text,
         product_id text,
         unit_price numeric,
         quantity integer,
         total numeric
       )`,
      [JSON.stringify(orderItemRows), order.id]
    );

    const logDetails = {
      shop_id,
      total,
      notes,
      status: 'pending',
      ...(created_by_admin_id ? { created_by_admin_id } : {}),
      items: normalizedItems.map(item => ({
          product_id: item.product_id,
          product_name: productsById.get(item.product_id)?.name || 'Unknown Product',
          unit_price: item.unit_price,
          quantity: item.quantity,
          total: item.unit_price * item.quantity
      })),
    };
    await client.query(
      `INSERT INTO order_logs (order_id, sales_rep_id, action, details, created_at)
       VALUES ($1, $2, 'create', $3, NOW())`,
      [order.id, sales_rep_id, JSON.stringify(logDetails)]
    );

    await client.query('COMMIT');

    return order;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function updatePendingOrderForSalesRep({ order_id, sales_rep_id, notes, items }) {
  if (!order_id) throw new Error('Order ID is required');
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Order items are required');
  }

  const orderRes = await pool.query(
    'SELECT id, shop_id, sales_rep_id, status, total, notes FROM orders WHERE id = $1',
    [order_id]
  );
  if (orderRes.rows.length === 0) throw new Error('Order not found');
  const order = orderRes.rows[0];
  if (order.sales_rep_id !== sales_rep_id && order.sales_rep_id !== String(sales_rep_id)) {
    throw new Error('Access denied - Order does not belong to you');
  }
  if (order.status !== 'pending') {
    throw new Error('Only pending orders can be edited');
  }

  const normalizedItems = items.map(item => ({
    product_id: item.product_id,
    quantity: Number(item.quantity),
    unit_price: Number(item.unit_price)
  }));

  if (normalizedItems.some(item => !item.product_id || isNaN(item.quantity) || item.quantity <= 0)) {
    throw new Error('Invalid order items');
  }

  const uniqueProductIds = [...new Set(normalizedItems.map(item => item.product_id))];
  const productsRes = await pool.query(
    'SELECT id FROM products WHERE id = ANY($1)',
    [uniqueProductIds]
  );
  if (productsRes.rows.length !== uniqueProductIds.length) {
    throw new Error('One or more products are invalid');
  }

  const total = normalizedItems.reduce((sum, item) => sum + (item.unit_price * item.quantity), 0);

  const shop = await getShopCreditSummary(order.shop_id, pool, order_id);
  if (!shop) throw new Error('Shop not found');
  const availableCredit = shop.available_credit;
  if (total > availableCredit) {
    throw new Error(`Order total exceeds available credit (${availableCredit.toFixed(2)} LKR).`);
  }
  if (shop.active_bills >= shop.max_active_bills) {
    throw new Error(`Shop has reached the maximum number of active bills (${shop.max_active_bills}).`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const beforeItemsRes = await client.query(
      'SELECT product_id, unit_price, quantity, total FROM order_items WHERE order_id = $1',
      [order_id]
    );

    // Compute reservation diff: group quantities by product_id for before and after
    const beforeMap = new Map();
    for (const item of beforeItemsRes.rows) {
      const existing = beforeMap.get(item.product_id) || 0;
      beforeMap.set(item.product_id, existing + Number(item.quantity));
    }
    const afterMap = new Map();
    for (const item of normalizedItems) {
      const existing = afterMap.get(item.product_id) || 0;
      afterMap.set(item.product_id, existing + Number(item.quantity));
    }
    const allProductIds = new Set([...beforeMap.keys(), ...afterMap.keys()]);
    for (const productId of allProductIds) {
      const beforeQty = beforeMap.get(productId) || 0;
      const afterQty = afterMap.get(productId) || 0;
      const diff = afterQty - beforeQty;
      if (diff === 0) continue;
      if (diff > 0) {
        const stockRes = await client.query(
          'SELECT stock, reserved_stock, name FROM products WHERE id = $1 FOR UPDATE',
          [productId]
        );
        if (stockRes.rows.length === 0) throw new Error('Product not found');
        const { stock, reserved_stock, name } = stockRes.rows[0];
        const available = Number(stock) - Number(reserved_stock);
        if (diff > available) {
          throw new Error(`Insufficient stock for "${name}". Available: ${available}, Additional needed: ${diff}`);
        }
      }
      await client.query(
        'UPDATE products SET reserved_stock = reserved_stock + $1 WHERE id = $2',
        [diff, productId]
      );
    }

    await client.query(
      'UPDATE orders SET notes = $1, total = $2 WHERE id = $3',
      [notes || null, total, order_id]
    );

    await client.query('DELETE FROM order_items WHERE order_id = $1', [order_id]);

      for (const item of normalizedItems) {
        await client.query(
          `INSERT INTO order_items (id, order_id, product_id, unit_price, quantity, total)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [randomUUID(), order_id, item.product_id, item.unit_price, item.quantity, item.unit_price * item.quantity]
        );
      }

    await client.query('COMMIT');

    await logOrderAction({
      order_id,
      sales_rep_id,
      action: 'edit',
      details: {
        before: {
          total: Number(order.total),
          notes: order.notes,
          items: beforeItemsRes.rows
        },
        after: {
          total,
          notes: notes || null,
          items: normalizedItems
        }
      }
    });

    return { id: order_id, total, notes: notes || null, status: order.status };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function updateOrderAsAdmin({ order_id, admin_id, notes, items, invoice_number }) {
  if (!order_id) throw new Error('Order ID is required');
  const normalizedInvoiceNumber = normalizeInvoiceNumber(invoice_number);
  const shouldUpdateInvoiceNumber = normalizedInvoiceNumber !== undefined && normalizedInvoiceNumber !== null;
  const hasItemPayload = Array.isArray(items);

  const orderRes = await pool.query(
    'SELECT id, shop_id, sales_rep_id, status, total, notes, request_fingerprint FROM orders WHERE id = $1',
    [order_id]
  );
  if (orderRes.rows.length === 0) throw new Error('Order not found');
  const order = orderRes.rows[0];

  const currentItemsRes = await pool.query(
    'SELECT product_id, unit_price, quantity, total FROM order_items WHERE order_id = $1 ORDER BY product_id, unit_price, quantity',
    [order_id]
  );
  const currentItems = currentItemsRes.rows.map(item => ({
    product_id: item.product_id,
    quantity: Number(item.quantity),
    unit_price: Number(item.unit_price)
  }));
  const normalizedItems = hasItemPayload
    ? items.map(item => ({
        product_id: item.product_id,
        quantity: Number(item.quantity),
        unit_price: Number(item.unit_price)
      }))
    : currentItems;

  if (hasItemPayload && normalizedItems.length === 0) {
    throw new Error('Order items are required');
  }
  if (normalizedItems.some(item => !item.product_id || isNaN(item.quantity) || item.quantity <= 0)) {
    throw new Error('Invalid order items');
  }

  const uniqueProductIds = [...new Set(normalizedItems.map(item => item.product_id))];
  const productsRes = await pool.query(
    'SELECT id FROM products WHERE id = ANY($1)',
    [uniqueProductIds]
  );
  if (productsRes.rows.length !== uniqueProductIds.length) {
    throw new Error('One or more products are invalid');
  }

  const normalizeComparableItems = orderItems => orderItems
    .map(item => ({
      product_id: String(item.product_id),
      quantity: Number(item.quantity),
      unit_price: Number(item.unit_price)
    }))
    .sort((a, b) => `${a.product_id}:${a.unit_price}:${a.quantity}`.localeCompare(`${b.product_id}:${b.unit_price}:${b.quantity}`));
  const requestedNotes = notes === undefined ? order.notes : (notes || null);
  const notesChanged = requestedNotes !== (order.notes || null);
  const itemsChanged = JSON.stringify(normalizeComparableItems(normalizedItems)) !== JSON.stringify(normalizeComparableItems(currentItems));
  if (order.status !== 'pending' && (itemsChanged || notesChanged)) {
    throw new Error('Issued invoices are immutable; use a return and credit note instead');
  }

  const total = normalizedItems.reduce((sum, item) => sum + (item.unit_price * item.quantity), 0);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const beforeItemsRes = await client.query(
      'SELECT product_id, unit_price, quantity, total FROM order_items WHERE order_id = $1',
      [order_id]
    );

    if (order.status === 'approved') {
      // Stock already deducted at approval — adjust the diff
      const beforeMap = new Map();
      for (const item of beforeItemsRes.rows) {
        const existing = beforeMap.get(item.product_id) || 0;
        beforeMap.set(item.product_id, existing + Number(item.quantity));
      }
      const afterMap = new Map();
      for (const item of normalizedItems) {
        const existing = afterMap.get(item.product_id) || 0;
        afterMap.set(item.product_id, existing + Number(item.quantity));
      }

      const productSet = new Set([...beforeMap.keys(), ...afterMap.keys()]);
      for (const productId of productSet) {
        const beforeQty = beforeMap.get(productId) || 0;
        const afterQty = afterMap.get(productId) || 0;
        const diff = afterQty - beforeQty;
        if (diff === 0) continue;

        const stockRes = await client.query(
          'SELECT stock FROM products WHERE id = $1 FOR UPDATE',
          [productId]
        );
        if (stockRes.rows.length === 0) throw new Error('Product not found');
        const currentStock = Number(stockRes.rows[0].stock);
        const newStock = currentStock - diff;
        if (newStock < 0) throw new Error('Insufficient inventory for approved order update');
        await client.query('UPDATE products SET stock = $1 WHERE id = $2', [newStock, productId]);
      }
    } else if (order.status === 'pending') {
      // Adjust reservations for the diff (pending orders have reserved_stock)
      const beforeMap = new Map();
      for (const item of beforeItemsRes.rows) {
        const existing = beforeMap.get(item.product_id) || 0;
        beforeMap.set(item.product_id, existing + Number(item.quantity));
      }
      const afterMap = new Map();
      for (const item of normalizedItems) {
        const existing = afterMap.get(item.product_id) || 0;
        afterMap.set(item.product_id, existing + Number(item.quantity));
      }

      const productSet = new Set([...beforeMap.keys(), ...afterMap.keys()]);
      for (const productId of productSet) {
        const beforeQty = beforeMap.get(productId) || 0;
        const afterQty = afterMap.get(productId) || 0;
        const diff = afterQty - beforeQty;
        if (diff === 0) continue;
        if (diff > 0) {
          const stockRes = await client.query(
            'SELECT stock, reserved_stock, name FROM products WHERE id = $1 FOR UPDATE',
            [productId]
          );
          if (stockRes.rows.length === 0) throw new Error('Product not found');
          const { stock, reserved_stock, name } = stockRes.rows[0];
          const available = Number(stock) - Number(reserved_stock);
          if (diff > available) {
            throw new Error(`Insufficient stock for "${name}". Available: ${available}, Additional needed: ${diff}`);
          }
        } else {
          await client.query('SELECT 1 FROM products WHERE id = $1 FOR UPDATE', [productId]);
        }
        await client.query(
          'UPDATE products SET reserved_stock = reserved_stock + $1 WHERE id = $2',
          [diff, productId]
        );
      }
    }

    await client.query(
      `UPDATE orders
       SET notes = $1,
           total = $2,
           request_fingerprint = CASE WHEN $4::text IS NULL THEN request_fingerprint ELSE $4::text END
       WHERE id = $3`,
      [requestedNotes, total, order_id, shouldUpdateInvoiceNumber ? `legacy:${normalizedInvoiceNumber}` : null]
    );

    if (itemsChanged) {
      await client.query('DELETE FROM order_items WHERE order_id = $1', [order_id]);
      for (const item of normalizedItems) {
        await client.query(
          `INSERT INTO order_items (id, order_id, product_id, unit_price, quantity, total)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [randomUUID(), order_id, item.product_id, item.unit_price, item.quantity, item.unit_price * item.quantity]
        );
      }
    }

    await client.query('COMMIT');

    await logOrderAction({
      order_id,
      sales_rep_id: admin_id,
      action: 'admin_edit',
      details: {
        before: {
          total: Number(order.total),
          notes: order.notes,
          invoice_number: invoiceNumberFromFingerprint(order.request_fingerprint),
          items: beforeItemsRes.rows
        },
        after: {
          total,
          notes: requestedNotes,
          invoice_number: shouldUpdateInvoiceNumber ? normalizedInvoiceNumber : invoiceNumberFromFingerprint(order.request_fingerprint),
          items: normalizedItems
        },
        status: order.status
      }
    });

    return {
      id: order_id,
      total,
      notes: requestedNotes,
      invoice_number: shouldUpdateInvoiceNumber ? normalizedInvoiceNumber : invoiceNumberFromFingerprint(order.request_fingerprint),
      status: order.status
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function deleteOrderAsAdmin({ order_id, admin_id }) {
  if (!order_id) throw new Error('Order ID is required');
  if (!admin_id) throw new Error('Admin not found');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const orderRes = await client.query(
      `SELECT id, shop_id, sales_rep_id, status, total
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [order_id]
    );
    if (orderRes.rows.length === 0) {
      const error = new Error('Order not found');
      error.statusCode = 404;
      throw error;
    }
    const order = orderRes.rows[0];

    const itemRes = await client.query(
      `SELECT id, product_id, quantity
       FROM order_items
       WHERE order_id = $1
       FOR UPDATE`,
      [order_id]
    );
    const orderedQuantityByProduct = new Map();
    for (const item of itemRes.rows) {
      if (!item.product_id) continue;
      orderedQuantityByProduct.set(
        item.product_id,
        (orderedQuantityByProduct.get(item.product_id) || 0) + Number(item.quantity || 0)
      );
    }

    // Returns already put confirmed quantities back into stock. Restore only the
    // still-deducted quantity when an approved order is deleted.
    const returnedRes = await client.query(
      `SELECT ri.product_id, COALESCE(SUM(ri.quantity), 0) AS quantity
       FROM return_items ri
       JOIN returns r ON r.id = ri.return_id
       WHERE r.order_id = $1 AND r.status = 'confirmed'
       GROUP BY ri.product_id`,
      [order_id]
    );
    const returnedQuantityByProduct = new Map(
      returnedRes.rows.map((row) => [row.product_id, Number(row.quantity || 0)])
    );

    const paymentSummaryRes = await client.query(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount::numeric), 0) AS total
       FROM payments
       WHERE order_id = $1`,
      [order_id]
    );
    const paymentSummary = paymentSummaryRes.rows[0];

    const inventoryAdjustments = [];
    if (order.status === 'pending') {
      for (const [productId, quantity] of orderedQuantityByProduct) {
        if (quantity <= 0) continue;
        await client.query(
          `UPDATE products
           SET reserved_stock = GREATEST(reserved_stock - $1, 0), updated_at = NOW()
           WHERE id = $2`,
          [quantity, productId]
        );
        inventoryAdjustments.push({ product_id: productId, reserved_stock_released: quantity, stock_restored: 0 });
      }
    } else if (order.status === 'approved') {
      for (const [productId, orderedQuantity] of orderedQuantityByProduct) {
        const returnedQuantity = returnedQuantityByProduct.get(productId) || 0;
        const stockToRestore = Math.max(orderedQuantity - returnedQuantity, 0);
        if (stockToRestore > 0) {
          await client.query(
            'UPDATE products SET stock = stock + $1, updated_at = NOW() WHERE id = $2',
            [stockToRestore, productId]
          );
        }
        inventoryAdjustments.push({
          product_id: productId,
          ordered_quantity: orderedQuantity,
          already_returned_quantity: returnedQuantity,
          reserved_stock_released: 0,
          stock_restored: stockToRestore,
        });
      }
    }

    const paymentLogsDeleted = await client.query(
      `DELETE FROM payment_logs
       WHERE order_id = $1
          OR payment_id IN (SELECT id FROM payments WHERE order_id = $1)
       RETURNING id`,
      [order_id]
    );
    const paymentsDeleted = await client.query(
      'DELETE FROM payments WHERE order_id = $1 RETURNING id',
      [order_id]
    );
    const salesLogsDeleted = await client.query(
      'DELETE FROM sales_quantity_logs WHERE order_id = $1 RETURNING id',
      [order_id]
    );
    const orderLogsDeleted = await client.query(
      'DELETE FROM order_logs WHERE order_id = $1 RETURNING id',
      [order_id]
    );
    const creditNotesDeleted = await client.query(
      'DELETE FROM credit_notes WHERE order_id = $1 RETURNING id',
      [order_id]
    );
    const returnItemsDeleted = await client.query(
      `DELETE FROM return_items
       WHERE return_id IN (SELECT id FROM returns WHERE order_id = $1)
          OR order_item_id IN (SELECT id FROM order_items WHERE order_id = $1)
       RETURNING id`,
      [order_id]
    );
    const returnsDeleted = await client.query(
      'DELETE FROM returns WHERE order_id = $1 RETURNING id',
      [order_id]
    );
    const customerCreditsDeleted = await client.query(
      'DELETE FROM customer_credit_resolutions WHERE order_id = $1 RETURNING id',
      [order_id]
    );
    const outOfDateItemsDeleted = await client.query(
      `DELETE FROM out_of_date_items
       WHERE out_of_date_id IN (SELECT id FROM out_of_date WHERE order_id = $1)
       RETURNING id`,
      [order_id]
    );
    const outOfDateDeleted = await client.query(
      'DELETE FROM out_of_date WHERE order_id = $1 RETURNING id',
      [order_id]
    );
    const orderItemsDeleted = await client.query(
      'DELETE FROM order_items WHERE order_id = $1 RETURNING id',
      [order_id]
    );
    const orderDeleted = await client.query(
      'DELETE FROM orders WHERE id = $1 RETURNING id',
      [order_id]
    );
    if (orderDeleted.rowCount !== 1) throw new Error('Order deletion failed');

    await client.query('COMMIT');

    return {
      order_id,
      deleted_by: admin_id,
      status: order.status,
      order_total: Number(order.total || 0),
      collections_removed: paymentsDeleted.rowCount,
      collection_total_removed: Number(paymentSummary.total || 0),
      payment_logs_removed: paymentLogsDeleted.rowCount,
      order_items_removed: orderItemsDeleted.rowCount,
      order_logs_removed: orderLogsDeleted.rowCount,
      sales_logs_removed: salesLogsDeleted.rowCount,
      returns_removed: returnsDeleted.rowCount,
      return_items_removed: returnItemsDeleted.rowCount,
      credit_notes_removed: creditNotesDeleted.rowCount,
      out_of_date_records_removed: outOfDateDeleted.rowCount,
      out_of_date_items_removed: outOfDateItemsDeleted.rowCount,
      customer_credit_resolutions_removed: customerCreditsDeleted.rowCount,
      inventory_adjustments: inventoryAdjustments,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function listOrders(sales_rep_id) {
  const result = await pool.query(`
    SELECT o.id, s.name as shop_name, o.created_at, o.total, o.status,
      (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) as item_count
    FROM orders o
    LEFT JOIN shops s ON o.shop_id = s.id
    WHERE o.sales_rep_id = $1
    ORDER BY o.created_at DESC
  `, [sales_rep_id]);
  return result.rows.map((order) => ({
    ...order,
    shop_name: String(order.shop_name || ''),
    status: String(order.status || ''),
  }));
}

const ADMIN_ORDER_COLUMNS = `
  o.id, o.shop_id, COALESCE(s.name, '') as shop_name, o.created_at, o.total, o.status, o.notes,
  CASE
    WHEN o.request_fingerprint LIKE 'legacy:%' THEN NULLIF(SUBSTRING(o.request_fingerprint FROM 8), '')
    ELSE NULL
  END as invoice_number,
  u.first_name as sales_rep_first_name, u.last_name as sales_rep_last_name, u.email as sales_rep_email
`;

const ADMIN_ORDER_JOINS = `
  FROM orders o
  LEFT JOIN shops s ON o.shop_id = s.id
  LEFT JOIN users u ON o.sales_rep_id = u.id
`;

async function listAllOrders() {
  const result = await pool.query(`
    SELECT ${ADMIN_ORDER_COLUMNS},
      (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) as item_count
    ${ADMIN_ORDER_JOINS}
    ORDER BY o.created_at DESC
  `);
  return result.rows;
}

async function listFilteredOrders({ search, status, from, until, page, pageSize, exportAll }) {
  const filters = [];
  const params = [];
  if (status) {
    params.push(status);
    filters.push(`o.status = $${params.length}`);
  }
  if (from) {
    params.push(from);
    filters.push(`o.created_at >= $${params.length}`);
  }
  if (until) {
    params.push(until);
    filters.push(`o.created_at < $${params.length}`);
  }
  const orderSource = `
    SELECT ${ADMIN_ORDER_COLUMNS}
    ${ADMIN_ORDER_JOINS}
    ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
  `;
  let filteredOrders = orderSource;
  if (search) {
    params.push(search);
    const term = `LOWER($${params.length})`;
    filteredOrders = `
      SELECT *
      FROM (${orderSource}) orders
      WHERE STRPOS(LOWER(shop_name), ${term}) > 0
        OR STRPOS(LOWER(invoice_number), ${term}) > 0
        OR STRPOS(LOWER(sales_rep_first_name), ${term}) > 0
        OR STRPOS(LOWER(sales_rep_last_name), ${term}) > 0
        OR STRPOS(LOWER(sales_rep_email), ${term}) > 0
        OR STRPOS(total::text, ${term}) > 0
    `;
  }

  if (exportAll) {
    const result = await pool.query(`${filteredOrders} ORDER BY created_at DESC, id DESC`, params);
    return { orders: result.rows };
  }

  const limit = params.push(pageSize);
  const offset = params.push((page - 1) * pageSize);
  const overallSummary = from || until ? `
    CROSS JOIN (SELECT COUNT(*) AS all_count, COALESCE(SUM(total::numeric), 0) AS all_value FROM orders) overall
  ` : '';
  const result = await pool.query(`
    WITH filtered AS (${filteredOrders}),
    summary AS (
      SELECT COUNT(*) AS count, COALESCE(SUM(total::numeric), 0) AS value,
        COUNT(*) FILTER (WHERE status = 'pending') AS pending,
        COUNT(*) FILTER (WHERE status = 'approved') AS approved,
        COUNT(*) FILTER (WHERE status = 'rejected') AS rejected
      FROM filtered
    ),
    page_orders AS (
      SELECT *
      FROM filtered
      ORDER BY created_at DESC, id DESC
      LIMIT $${limit} OFFSET $${offset}
    )
    SELECT page_orders.*, row_to_json(summary) AS summary
      ${overallSummary ? ', overall.all_count, overall.all_value' : ''}
    FROM summary
    ${overallSummary}
    LEFT JOIN LATERAL (
      SELECT page_orders.*,
        (SELECT COUNT(*) FROM order_items WHERE order_id = page_orders.id) AS item_count
      FROM page_orders
    ) page_orders ON true
    ORDER BY page_orders.created_at DESC, page_orders.id DESC
  `, params);

  const { summary, all_count, all_value } = result.rows[0];
  const orders = result.rows.flatMap(({ summary, all_count, all_value, ...order }) => (
    order.id ? [order] : []
  ));
  return {
    orders,
    summary,
    overall: { count: Number(all_count ?? summary.count), value: Number(all_value ?? summary.value) }
  };
}

// New function to approve an order
async function approveOrder(order_id, admin_id) {
  // Check if order exists and is pending
  const orderRes = await pool.query('SELECT status FROM orders WHERE id = $1', [order_id]);
  if (orderRes.rows.length === 0) throw new Error('Order not found');
  if (orderRes.rows[0].status !== 'pending') throw new Error('Order is not pending approval');
  
  // Get order details including items and shop information
  const orderDetailsRes = await pool.query(`
    SELECT o.id, o.shop_id, o.sales_rep_id, o.total, o.status, o.notes, o.created_at,
           oi.product_id, oi.quantity, oi.unit_price, oi.total as item_total,
           s.name as shop_name, s.address, s.phone,
           p.name as product_name
    FROM orders o
    LEFT JOIN order_items oi ON o.id = oi.order_id
    LEFT JOIN shops s ON o.shop_id = s.id
    LEFT JOIN products p ON oi.product_id = p.id
    WHERE o.id = $1
  `, [order_id]);
  
  if (orderDetailsRes.rows.length === 0) throw new Error('Order not found');
  
  const orderData = orderDetailsRes.rows[0];
  const orderItems = orderDetailsRes.rows.filter(row => row.product_id);
  
  // Start transaction for inventory updates
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Update order status to approved
    await client.query('UPDATE orders SET status = $1 WHERE id = $2', ['approved', order_id]);

    // Deduct stock and release reservation (grouped by product_id to handle free-item rows)
    const productQtyMap = new Map();
    for (const item of orderItems) {
      const existing = productQtyMap.get(item.product_id) || 0;
      productQtyMap.set(item.product_id, existing + Number(item.quantity));
    }
    for (const [productId, totalQty] of productQtyMap) {
      await client.query(
        'UPDATE products SET stock = stock - $1, reserved_stock = reserved_stock - $1 WHERE id = $2',
        [totalQty, productId]
      );
    }

    await client.query('COMMIT');

    // Log the approval action
    await logOrderAction({
      order_id: order_id,
      sales_rep_id: admin_id,
      action: 'approve',
      details: {
        previous_status: 'pending',
        new_status: 'approved',
        approved_by: admin_id,
        inventory_updated: true,
        items_processed: orderItems.length
      }
    });

    // Send SMS notification to shop owner
    let smsSent = false;
    let smsError = null;
    
    try {
      // Prepare order object for messaging
      const order = {
        id: orderData.id,
        total: orderData.total,
        notes: orderData.notes,
        created_at: orderData.created_at
      };
      
      // Prepare shop object for messaging
      const shop = {
        name: orderData.shop_name,
        address: orderData.address,
        phone: orderData.phone
      };
      
      // Prepare items array for messaging
      const items = orderItems.map(item => ({
        name: item.product_name,
        quantity: item.quantity,
        unit_price: item.unit_price,
        total: item.item_total
      }));
      
      // Send SMS notification
      if (shop.phone) {
        const smsResult = await messagingService.sendOrderApprovalNotification(
          order,
          shop,
          items,
          ['sms']
        );
        
        if (smsResult.sms && smsResult.sms.success) {
          smsSent = true;
        } else {
          smsError = smsResult.sms?.error || 'SMS sending failed';
        }
      } else {
        smsError = 'Shop phone number not available';
      }
    } catch (smsError) {
      console.error('Failed to send order approval SMS notification:', smsError);
      smsError = smsError.message || 'SMS sending failed';
      // Don't throw error - order approval was successful, SMS failure shouldn't affect approval
    }
    
    return { 
      message: 'Order approved successfully',
      inventory_updated: false,
      items_processed: orderItems.length,
      sms_sent: smsSent,
      sms_error: smsError
    };
    
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// New function to reject an order
async function rejectOrder(order_id, admin_id, rejection_reason) {
  // Check if order exists and is pending
  const orderRes = await pool.query('SELECT status FROM orders WHERE id = $1', [order_id]);
  if (orderRes.rows.length === 0) throw new Error('Order not found');
  if (orderRes.rows[0].status !== 'pending') throw new Error('Order is not pending approval');
  
  // Get order details including items and shop information
  const orderDetailsRes = await pool.query(`
    SELECT o.id, o.shop_id, o.sales_rep_id, o.total, o.status, o.notes, o.created_at,
           oi.product_id, oi.quantity, oi.unit_price, oi.total as item_total,
           s.name as shop_name, s.address, s.phone,
           p.name as product_name
    FROM orders o
    LEFT JOIN order_items oi ON o.id = oi.order_id
    LEFT JOIN shops s ON o.shop_id = s.id
    LEFT JOIN products p ON oi.product_id = p.id
    WHERE o.id = $1
  `, [order_id]);
  
  if (orderDetailsRes.rows.length === 0) throw new Error('Order not found');
  
  const orderData = orderDetailsRes.rows[0];
  const orderItems = orderDetailsRes.rows.filter(row => row.product_id);
  
  // Start transaction
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Update order status to rejected and add rejection reason
    await client.query(
      'UPDATE orders SET status = $1, rejection_reason = $2, rejected_at = now() WHERE id = $3',
      ['rejected', rejection_reason, order_id]
    );

    // Release reserved stock (grouped by product_id to handle free-item rows)
    const productQtyMap = new Map();
    for (const item of orderItems) {
      const existing = productQtyMap.get(item.product_id) || 0;
      productQtyMap.set(item.product_id, existing + Number(item.quantity));
    }
    for (const [productId, totalQty] of productQtyMap) {
      await client.query(
        'UPDATE products SET reserved_stock = reserved_stock - $1 WHERE id = $2',
        [totalQty, productId]
      );
    }

    await client.query('COMMIT');
    
    // Log the rejection action
    await logOrderAction({
      order_id: order_id,
      sales_rep_id: admin_id, // admin_id will be the one rejecting
      action: 'reject',
      details: {
        previous_status: 'pending',
        new_status: 'rejected',
        rejected_by: admin_id,
        rejection_reason: rejection_reason,
        items_count: orderItems.length
      }
    });

    // Send SMS notification to shop owner
    let smsSent = false;
    let smsError = null;
    
    try {
      // Prepare order object for messaging
      const order = {
        id: orderData.id,
        total: orderData.total,
        notes: orderData.notes,
        created_at: orderData.created_at,
        rejection_reason: rejection_reason
      };
      
      // Prepare shop object for messaging
      const shop = {
        name: orderData.shop_name,
        address: orderData.address,
        phone: orderData.phone
      };
      
      // Prepare items array for messaging
      const items = orderItems.map(item => ({
        name: item.product_name,
        quantity: item.quantity,
        unit_price: item.unit_price,
        total: item.item_total
      }));
      
      // Send SMS notification
      if (shop.phone) {
        const smsResult = await messagingService.sendOrderRejectionNotification(
          order,
          shop,
          items,
          ['sms']
        );
        
        if (smsResult.sms && smsResult.sms.success) {
          smsSent = true;
        } else {
          smsError = smsResult.sms?.error || 'SMS sending failed';
        }
      } else {
        smsError = 'Shop phone number not available';
      }
    } catch (smsError) {
      console.error('Failed to send order rejection SMS notification:', smsError);
      smsError = smsError.message || 'SMS sending failed';
      // Don't throw error - order rejection was successful, SMS failure shouldn't affect rejection
    }
    
    return { 
      message: 'Order rejected successfully',
      rejection_reason: rejection_reason,
      items_count: orderItems.length,
      sms_sent: smsSent,
      sms_error: smsError
    };
    
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function billsForRepresentative(sales_rep_id) {
  // Get all shops assigned to this rep
  const shopsRes = await pool.query('SELECT id, name FROM shops WHERE sales_rep_id = $1::text', [sales_rep_id]);
  const shopIds = shopsRes.rows.map(s => s.id);
  if (shopIds.length === 0) return [];
  // Get all approved orders for these shops
  const ordersRes = await pool.query(`
    WITH ${ORDER_FINANCIALS_CTES}
    SELECT o.id, o.shop_id, o.created_at, o.total, of.is_legacy,
      CASE
        WHEN o.request_fingerprint LIKE 'legacy:%' THEN NULLIF(SUBSTRING(o.request_fingerprint FROM 8), '')
        ELSE NULL
      END AS invoice_number,
      of.collected, of.out_of_date_credit, of.return_credit, of.approved_credit,
      of.net_collectible, of.outstanding, of.customer_credit,
      COALESCE((
        SELECT SUM(odi.line_total::numeric)
        FROM out_of_date_items odi
        JOIN out_of_date od ON od.id = odi.out_of_date_id
        WHERE od.order_id = o.id
      ), 0) as out_of_date_value
    FROM orders o
    JOIN order_financials of ON of.order_id = o.id
    WHERE o.shop_id = ANY($1::text[])
    AND o.status = 'approved'
    ORDER BY o.created_at DESC
  `, [shopIds]);
  // Group orders by shop
  const shopMap = {};
  for (const shop of shopsRes.rows) {
    shopMap[shop.id] = {
      shop_id: shop.id,
      shop_name: shop.name,
      total_outstanding: 0,
      total_refund_due: 0,
      bills: []
    };
  }
  for (const order of ordersRes.rows) {
    const outOfDateValue = Number(order.out_of_date_value || 0);
    const outOfDateCredit = Number(order.out_of_date_credit || 0);
    const returnCredit = Number(order.return_credit || 0);
    const netDue = Number(order.net_collectible || 0);
    const outstanding = Number(order.outstanding || 0);
    const refund_due = Number(order.customer_credit || 0);
    if (!shopMap[order.shop_id]) continue;
    shopMap[order.shop_id].bills.push({
      id: order.id,
      created_at: order.created_at,
      total: Number(order.total),
      collected: Number(order.collected),
      out_of_date_value: outOfDateValue,
      out_of_date_credit: outOfDateCredit,
      return_credit: returnCredit,
      approved_credit: Number(order.approved_credit || 0),
      net_due: netDue,
      outstanding,
      refund_due,
      source: order.is_legacy ? 'legacy' : 'current',
      invoice_number: order.invoice_number || null,
      return_mode: order.is_legacy ? 'amount' : 'items'
    });
    shopMap[order.shop_id].total_outstanding += outstanding;
    shopMap[order.shop_id].total_refund_due += refund_due;
  }
  // Return as array
  return Object.values(shopMap);
}

async function recordPayment({ order_id, sales_rep_id, amount, notes }) {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) throw new Error('Invalid payment amount');
  const paymentAmount = Math.round((numericAmount + Number.EPSILON) * 100) / 100;
  if (paymentAmount <= 0) throw new Error('Invalid payment amount');
  
  // Get order and outstanding
  const orderRes = await pool.query(`
    SELECT o.*, s.name as shop_name, s.address, s.phone 
    FROM orders o 
    JOIN shops s ON o.shop_id = s.id 
    WHERE o.id = $1
  `, [order_id]);
  
  if (orderRes.rows.length === 0) throw new Error('Order not found');
  const order = orderRes.rows[0];
  const total = Number(order.total);
  const financials = await getOrderFinancials(order_id, pool);
  const collected = Number(financials?.collected || 0);
  const outstanding = Number(financials?.outstanding || 0);
  if (outstanding <= 0) throw new Error('No outstanding balance to collect for this order');
  
  if (paymentAmount > outstanding) throw new Error('Payment exceeds outstanding amount');
  
  // Insert payment with explicit timestamp
  const paymentId = randomUUID();
  const paymentRes = await pool.query(
    'INSERT INTO payments (id, order_id, sales_rep_id, amount, notes, created_at) VALUES ($1, $2, $3, $4, $5, now()) RETURNING *',
    [paymentId, order_id, sales_rep_id, paymentAmount, notes || null]
  );
  const payment = paymentRes.rows[0];
  
  // Log the payment recording
  await logPaymentAction({
    payment_id: payment.id,
    order_id,
    sales_rep_id,
    action: 'record',
    details: {
      amount: paymentAmount,
      notes: notes || null,
      order_total: total,
      previous_collected: collected,
      new_outstanding: Math.max(outstanding - paymentAmount, 0)
    }
  });

  return {
    ...payment,
    sms_sent: false,
    sms_error: null,
    sms_skipped: true,
  };
}

async function recordPaymentAsAdmin({ order_id, admin_id, amount, notes }) {
  if (!admin_id) throw new Error('Admin not found');

  const orderRes = await pool.query('SELECT id, sales_rep_id, status FROM orders WHERE id = $1', [order_id]);
  if (orderRes.rows.length === 0) throw new Error('Order not found');
  const order = orderRes.rows[0];
  if (order.status !== 'approved') throw new Error('Only approved orders can be collected');

  const payment = await recordPayment({
    order_id,
    sales_rep_id: order.sales_rep_id,
    amount,
    notes
  });

  await logPaymentAction({
    payment_id: payment.id,
    order_id,
    sales_rep_id: order.sales_rep_id,
    action: 'admin_record',
    details: {
      admin_id,
      amount: Number(amount),
      notes: notes || null
    }
  });

  return payment;
}

async function createOutOfDate({ order_id, admin_id, notes, items, credit_amount }) {
  if (!order_id) throw new Error('Order ID is required');
  if (!admin_id) throw new Error('Admin not found');

  const parsedCreditAmount = Number(credit_amount);
  if (credit_amount === '' || credit_amount === null || credit_amount === undefined || !Number.isFinite(parsedCreditAmount) || parsedCreditAmount < 0) {
    throw new Error('A valid out-of-date credit amount is required');
  }
  const creditAmount = Math.round(parsedCreditAmount * 100) / 100;

  const normalizedItems = Array.isArray(items) ? items.map(i => ({
    product_id: i.product_id,
    unit_price: Number(i.unit_price),
    qty: Number(i.qty)
  })) : [];
  if (normalizedItems.some(i => !i.product_id || !Number.isFinite(i.unit_price) || i.unit_price < 0 || !Number.isInteger(i.qty) || i.qty <= 0)) {
    throw new Error('Invalid out-of-date items');
  }

  const orderRes = await pool.query(
    `SELECT id, shop_id, status,
       COALESCE(request_fingerprint LIKE 'legacy:%', FALSE) AS is_legacy
     FROM orders
     WHERE id = $1`,
    [order_id]
  );
  if (orderRes.rows.length === 0) throw new Error('Order not found');
  const order = orderRes.rows[0];
  if (order.status !== 'approved') throw new Error('Only approved orders can be marked out-of-date');
  if (normalizedItems.length === 0 && !order.is_legacy) {
    throw new Error('Out-of-date items are required');
  }
  const isLegacyCreditOnly = order.is_legacy && normalizedItems.length === 0;

  const orderItemMap = new Map();
  if (!isLegacyCreditOnly) {
    // Load order items to validate quantities and prices
    const orderItemsRes = await pool.query(
      'SELECT product_id, quantity, unit_price FROM order_items WHERE order_id = $1',
      [order_id]
    );
    for (const row of orderItemsRes.rows) {
      const productId = row.product_id;
      const unitPrice = Number(row.unit_price);
      const key = `${productId}:${unitPrice}`;
      const existing = orderItemMap.get(key) || { quantity: 0, unit_price: unitPrice };
      orderItemMap.set(key, { quantity: existing.quantity + Number(row.quantity), unit_price: unitPrice });
    }

    // Load already out-of-date qty per product
    const alreadyRes = await pool.query(`
      SELECT odi.product_id, odi.unit_price, COALESCE(SUM(odi.qty), 0) as qty
      FROM out_of_date_items odi
      JOIN out_of_date od ON od.id = odi.out_of_date_id
      WHERE od.order_id = $1
      GROUP BY odi.product_id, odi.unit_price
    `, [order_id]);
    const alreadyMap = new Map(alreadyRes.rows.map(r => [`${r.product_id}:${Number(r.unit_price)}`, Number(r.qty)]));

    const returnedRes = await pool.query(`
      SELECT ri.product_id, ri.unit_credit, COALESCE(SUM(ri.quantity), 0) AS qty
      FROM return_items ri
      JOIN returns r ON r.id = ri.return_id
      WHERE r.order_id = $1 AND r.status = 'confirmed'
      GROUP BY ri.product_id, ri.unit_credit
    `, [order_id]);
    const returnedMap = new Map(returnedRes.rows.map(r => [`${r.product_id}:${Number(r.unit_credit)}`, Number(r.qty)]));

    for (const item of normalizedItems) {
      const key = `${item.product_id}:${item.unit_price}`;
      const orderItem = orderItemMap.get(key);
      if (!orderItem) throw new Error('Invalid product/price line for this order');
      const alreadyQty = alreadyMap.get(key) || 0;
      const returnedQty = returnedMap.get(key) || 0;
      const remaining = orderItem.quantity - alreadyQty - returnedQty;
      if (item.qty > remaining) throw new Error('Out-of-date qty exceeds remaining order qty');
    }
  }

  const outOfDateId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Serialize out-of-date credits with product returns for the same invoice.
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [order_id]);
    if (!isLegacyCreditOnly) {
      const creditedQtyRes = await client.query(`
        SELECT product_id, unit_price, SUM(qty) AS qty
        FROM (
          SELECT odi.product_id, odi.unit_price::numeric AS unit_price, odi.qty
          FROM out_of_date_items odi
          JOIN out_of_date od ON od.id = odi.out_of_date_id
          WHERE od.order_id = $1
          UNION ALL
          SELECT ri.product_id, ri.unit_credit::numeric AS unit_price, ri.quantity AS qty
          FROM return_items ri
          JOIN returns r ON r.id = ri.return_id
          WHERE r.order_id = $1 AND r.status = 'confirmed'
        ) credited
        GROUP BY product_id, unit_price
      `, [order_id]);
      const creditedQtyMap = new Map(creditedQtyRes.rows.map(row => [
        `${row.product_id}:${Number(row.unit_price)}`,
        Number(row.qty),
      ]));
      for (const item of normalizedItems) {
        const key = `${item.product_id}:${item.unit_price}`;
        const orderItem = orderItemMap.get(key);
        if (item.qty > orderItem.quantity - (creditedQtyMap.get(key) || 0)) {
          throw new Error('Out-of-date qty exceeds remaining order qty');
        }
      }
    }

    await client.query(
      'INSERT INTO out_of_date (id, order_id, shop_id, admin_id, notes, credit_amount, created_at) VALUES ($1, $2, $3, $4, $5, $6, now())',
      [outOfDateId, order_id, order.shop_id, admin_id, notes || null, creditAmount]
    );

    let outOfDateValue = 0;
    for (const item of normalizedItems) {
      const key = `${item.product_id}:${item.unit_price}`;
      const orderItem = orderItemMap.get(key);
      const unitPrice = orderItem.unit_price;
      const lineTotal = unitPrice * item.qty;
      outOfDateValue += lineTotal;
      await client.query(
        'INSERT INTO out_of_date_items (id, out_of_date_id, product_id, qty, unit_price, line_total) VALUES ($1, $2, $3, $4, $5, $6)',
        [randomUUID(), outOfDateId, item.product_id, item.qty, unitPrice, lineTotal]
      );
    }

    await logOrderAction({
      order_id,
      sales_rep_id: null,
      action: 'out_of_date',
      client,
      details: {
        admin_id,
        notes: notes || null,
        items: normalizedItems,
        out_of_date_value: outOfDateValue,
        out_of_date_credit: creditAmount
      }
    });

    await client.query('COMMIT');

    return {
      id: outOfDateId,
      order_id,
      shop_id: order.shop_id,
      out_of_date_value: outOfDateValue,
      out_of_date_credit: creditAmount
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function getOrderOutOfDateHistory(order_id) {
  const res = await pool.query(`
    SELECT od.id, od.notes, od.created_at, od.admin_id, od.credit_amount,
      u.first_name as admin_first_name, u.last_name as admin_last_name,
      COALESCE(SUM(odi.line_total::numeric), 0) as out_of_date_value
    FROM out_of_date od
    LEFT JOIN out_of_date_items odi ON odi.out_of_date_id = od.id
    LEFT JOIN users u ON u.id = od.admin_id
    WHERE od.order_id = $1
    GROUP BY od.id, u.first_name, u.last_name
    ORDER BY od.created_at DESC
  `, [order_id]);

  return res.rows.map(r => ({
    id: r.id,
    notes: r.notes,
    created_at: r.created_at,
    admin: {
      id: r.admin_id,
      first_name: r.admin_first_name,
      last_name: r.admin_last_name
    },
    out_of_date_value: Number(r.out_of_date_value),
    out_of_date_credit: Number(r.credit_amount || 0)
  }));
}

async function recordLegacyAmountReturn({ order_id, sales_rep_id, amount, notes, idempotency_key }) {
  const numericAmount = Math.round(Number(amount) * 100) / 100;
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error('Return amount must be greater than zero');
  }
  const effectiveIdempotencyKey = idempotency_key || `legacy-apk-${randomUUID()}`;
  if (typeof effectiveIdempotencyKey !== 'string' || effectiveIdempotencyKey.length > 200) {
    throw new Error('A valid return idempotency key is required');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const duplicateRes = await client.query(
      `SELECT r.id, r.order_id, r.total_credit, r.status, cn.id AS credit_note_id
       FROM returns r
       LEFT JOIN credit_notes cn ON cn.return_id = r.id
       WHERE r.sales_rep_id = $1 AND r.idempotency_key = $2`,
      [sales_rep_id, effectiveIdempotencyKey]
    );
    if (duplicateRes.rows.length) {
      await client.query('COMMIT');
      return { ...duplicateRes.rows[0], duplicate: true };
    }

    const orderRes = await client.query(
      `SELECT id, shop_id, sales_rep_id, status, total,
         COALESCE(request_fingerprint LIKE 'legacy:%', FALSE) AS is_legacy
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [order_id]
    );
    if (orderRes.rows.length === 0) throw new Error('Order not found');
    const order = orderRes.rows[0];
    if (order.status !== 'approved') throw new Error('Returns are allowed only for approved orders');
    if (String(order.sales_rep_id) !== String(sales_rep_id)) {
      throw new Error('Access denied - Order does not belong to you');
    }
    if (!order.is_legacy) {
      throw new Error('Amount-only returns are allowed only for legacy bills');
    }

    const financials = await getOrderFinancials(order_id, client);
    const outstanding = Number(financials?.outstanding || 0);
    if (outstanding <= 0) throw new Error('No outstanding balance remains on this legacy bill');
    if (numericAmount > outstanding) {
      throw new Error(`Return amount exceeds the outstanding balance (${outstanding.toFixed(2)} LKR)`);
    }

    const returnId = randomUUID();
    const creditNoteId = randomUUID();
    await client.query(
      `INSERT INTO returns
       (id, order_id, shop_id, sales_rep_id, status, notes, idempotency_key, total_credit, created_at)
       VALUES ($1, $2, $3, $4, 'confirmed', $5, $6, $7, NOW())`,
      [returnId, order_id, order.shop_id, sales_rep_id, notes || null, effectiveIdempotencyKey, numericAmount]
    );
    await client.query(
      `INSERT INTO credit_notes (id, order_id, return_id, amount, status, created_at)
       VALUES ($1, $2, $3, $4, 'approved', NOW())`,
      [creditNoteId, order_id, returnId, numericAmount]
    );

    await client.query('COMMIT');

    await logOrderAction({
      order_id,
      sales_rep_id,
      action: 'return',
      details: {
        return_id: returnId,
        credit_note_id: creditNoteId,
        return_mode: 'amount',
        original_invoice_total: Number(order.total),
        return_credit: numericAmount,
        notes: notes || null
      }
    });

    const updatedFinancials = await getOrderFinancials(order_id, pool);
    return {
      id: returnId,
      order_id,
      credit_note_id: creditNoteId,
      return_credit: numericAmount,
      invoice_total: Number(order.total),
      net_due: Number(updatedFinancials.net_collectible),
      outstanding: Number(updatedFinancials.outstanding),
      customer_credit: Number(updatedFinancials.customer_credit),
      status: 'confirmed',
      duplicate: false,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function recordReturn({ order_id, sales_rep_id, items, amount, notes, idempotency_key, return_mode }) {
  if (return_mode === 'amount') {
    return recordLegacyAmountReturn({ order_id, sales_rep_id, amount, notes, idempotency_key });
  }
  const legacyAmountItemId = `${LEGACY_AMOUNT_RETURN_ITEM_PREFIX}${order_id}`;
  if (Array.isArray(items) && items.length === 1 && items[0]?.order_item_id === legacyAmountItemId) {
    return recordLegacyAmountReturn({
      order_id,
      sales_rep_id,
      amount: items[0].quantity,
      notes,
      idempotency_key,
    });
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Return items are required');
  }
  if (!idempotency_key || typeof idempotency_key !== 'string' || idempotency_key.length > 200) {
    throw new Error('A valid return idempotency key is required');
  }

  const normalizedItems = items.map(item => ({
    order_item_id: String(item.order_item_id || ''),
    quantity: Number(item.quantity)
  }));

  if (normalizedItems.some(item => !item.order_item_id || !Number.isInteger(item.quantity) || item.quantity <= 0)) {
    throw new Error('Invalid return items');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const duplicateRes = await client.query(
      `SELECT r.id, r.order_id, r.total_credit, r.status, cn.id AS credit_note_id
       FROM returns r
       LEFT JOIN credit_notes cn ON cn.return_id = r.id
       WHERE r.sales_rep_id = $1 AND r.idempotency_key = $2`,
      [sales_rep_id, idempotency_key]
    );
    if (duplicateRes.rows.length) {
      await client.query('COMMIT');
      return { ...duplicateRes.rows[0], duplicate: true };
    }

    const orderRes = await client.query(
      'SELECT id, shop_id, sales_rep_id, status, total FROM orders WHERE id = $1 FOR UPDATE',
      [order_id]
    );
    if (orderRes.rows.length === 0) throw new Error('Order not found');
    const order = orderRes.rows[0];
    if (order.status !== 'approved') throw new Error('Returns are allowed only for approved orders');
    if (String(order.sales_rep_id) !== String(sales_rep_id)) {
      throw new Error('Access denied - Order does not belong to you');
    }

    const orderItemsRes = await client.query(
      `SELECT oi.id, oi.product_id, p.name as product_name, oi.unit_price, oi.quantity,
         COALESCE((
           SELECT SUM(ri.quantity)
           FROM return_items ri
           JOIN returns r ON r.id = ri.return_id
           WHERE ri.order_item_id = oi.id AND r.status = 'confirmed'
         ), 0) AS returned_quantity,
         COALESCE((
           SELECT SUM(odi.qty)
           FROM out_of_date_items odi
           JOIN out_of_date od ON od.id = odi.out_of_date_id
           WHERE od.order_id = oi.order_id
             AND odi.product_id = oi.product_id
             AND odi.unit_price::numeric = oi.unit_price::numeric
         ), 0) AS out_of_date_quantity
       FROM order_items oi
       LEFT JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = $1
       FOR UPDATE OF oi`,
      [order_id]
    );
    const orderItemsMap = new Map();
    orderItemsRes.rows.forEach(item => {
      orderItemsMap.set(item.id, {
        product_id: item.product_id,
        product_name: item.product_name || null,
        unit_price: Number(item.unit_price),
        quantity: Number(item.quantity),
        returned_quantity: Number(item.returned_quantity || 0),
        out_of_date_quantity: Number(item.out_of_date_quantity || 0),
      });
    });

    let totalCredit = 0;
    for (const item of normalizedItems) {
      const existing = orderItemsMap.get(item.order_item_id);
      if (!existing) throw new Error('Return item not found in order');
      const availableQuantity = existing.quantity - existing.returned_quantity - existing.out_of_date_quantity;
      if (item.quantity > availableQuantity) throw new Error('Return quantity exceeds the remaining returnable quantity');
      totalCredit += existing.unit_price * item.quantity;
    }

    const returnId = randomUUID();
    const creditNoteId = randomUUID();
    await client.query(
      `INSERT INTO returns
       (id, order_id, shop_id, sales_rep_id, status, notes, idempotency_key, total_credit, created_at)
       VALUES ($1, $2, $3, $4, 'confirmed', $5, $6, $7, NOW())`,
      [returnId, order_id, order.shop_id, sales_rep_id, notes || null, idempotency_key, totalCredit]
    );

    for (const item of normalizedItems) {
      const existing = orderItemsMap.get(item.order_item_id);
      const lineCredit = existing.unit_price * item.quantity;
      await client.query(
        `INSERT INTO return_items
         (id, return_id, order_item_id, product_id, quantity, unit_credit, line_credit)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), returnId, item.order_item_id, existing.product_id, item.quantity, existing.unit_price, lineCredit]
      );
      await client.query(
        'UPDATE products SET stock = stock + $1 WHERE id = $2',
        [item.quantity, existing.product_id]
      );
    }

    await client.query(
      `INSERT INTO credit_notes (id, order_id, return_id, amount, status, created_at)
       VALUES ($1, $2, $3, $4, 'approved', NOW())`,
      [creditNoteId, order_id, returnId, totalCredit]
    );

    await client.query('COMMIT');

    const returnedItemsForLog = normalizedItems.map((item) => {
      const existing = orderItemsMap.get(item.order_item_id);
      return {
        ...item,
        product_id: existing?.product_id ?? null,
        product_name: existing?.product_name ?? null,
      };
    });

    await logOrderAction({
      order_id,
      sales_rep_id,
      action: 'return',
      details: {
        return_id: returnId,
        credit_note_id: creditNoteId,
        returned_items: returnedItemsForLog,
        original_invoice_total: Number(order.total),
        return_credit: totalCredit
      }
    });

    const financials = await getOrderFinancials(order_id, pool);
    return {
      id: returnId,
      order_id,
      credit_note_id: creditNoteId,
      return_credit: totalCredit,
      invoice_total: Number(order.total),
      net_due: Number(financials.net_collectible),
      outstanding: Number(financials.outstanding),
      customer_credit: Number(financials.customer_credit),
      status: 'confirmed',
      duplicate: false,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function resolveCustomerCredit({ order_id, admin_id, resolution_type, amount, notes }) {
  const numericAmount = Number(amount);
  if (!['refund', 'account_credit'].includes(resolution_type)) {
    throw new Error('Resolution type must be refund or account_credit');
  }
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error('Resolution amount must be greater than zero');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderRes = await client.query(
      'SELECT id, shop_id, status FROM orders WHERE id = $1 FOR UPDATE',
      [order_id]
    );
    if (!orderRes.rows.length) throw new Error('Order not found');
    if (orderRes.rows[0].status !== 'approved') {
      throw new Error('Customer credit can be resolved only for approved invoices');
    }

    const financials = await getOrderFinancials(order_id, client);
    const availableCustomerCredit = Number(financials?.customer_credit || 0);
    if (numericAmount > availableCustomerCredit) {
      throw new Error(`Amount exceeds unresolved customer credit (${availableCustomerCredit.toFixed(2)} LKR)`);
    }

    const id = randomUUID();
    await client.query(
      `INSERT INTO customer_credit_resolutions
       (id, order_id, shop_id, admin_id, resolution_type, amount, notes, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
      [id, order_id, orderRes.rows[0].shop_id, admin_id, resolution_type, numericAmount, notes || null]
    );
    await client.query('COMMIT');

    return {
      id,
      order_id,
      resolution_type,
      amount: numericAmount,
      remaining_customer_credit: Math.max(availableCustomerCredit - numericAmount, 0),
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function listOrderLogs() {
  const result = await pool.query(`
    SELECT ol.*, 
           u.email as sales_rep_email, 
           u.first_name as sales_rep_first_name, 
           u.last_name as sales_rep_last_name,
           u.role as sales_rep_role,
           o.total as order_total,
           s.name as shop_name
    FROM order_logs ol
    LEFT JOIN users u ON ol.sales_rep_id = u.id
    LEFT JOIN orders o ON ol.order_id = o.id
    LEFT JOIN shops s ON o.shop_id = s.id
    ORDER BY ol.created_at DESC
  `);
  
  // Process each log to add product names if missing
  const processedLogs = await Promise.all(result.rows.map(async (log) => {
    if (log.details && log.details.items && Array.isArray(log.details.items)) {
      // Check if items already have product names
      const hasProductNames = log.details.items.some(item => item.product_name);
      
      if (!hasProductNames) {
        try {
          // Get product IDs from the items
          const productIds = log.details.items.map(item => item.product_id);
          
          // Fetch product names
          const productNamesQuery = await pool.query(
            'SELECT id, name FROM products WHERE id = ANY($1)',
            [productIds]
          );
          
          // Create a map of product_id to product_name
          const productMap = {};
          productNamesQuery.rows.forEach(product => {
            productMap[product.id] = product.name;
          });
          
          // Update the items in details to include product names
          log.details.items = log.details.items.map(item => ({
            ...item,
            product_name: productMap[item.product_id] || 'Unknown Product'
          }));
          
          // Update the log in the database for future requests
          await pool.query(
            'UPDATE order_logs SET details = $1 WHERE id = $2',
            [JSON.stringify(log.details), log.id]
          );
        } catch (error) {
          //console.error(`Error updating product names for log ${log.id}:`, error);
        }
      }
    }
    if (log.details && log.details.returned_items && Array.isArray(log.details.returned_items)) {
      const hasProductNames = log.details.returned_items.some(item => item.product_name);
      if (!hasProductNames) {
        try {
          const returnedItems = log.details.returned_items;
          const missingProductId = returnedItems.some((item) => !item.product_id && item.order_item_id);

          if (missingProductId) {
            const orderItemIds = returnedItems.map((item) => item.order_item_id).filter(Boolean);
            const orderItemsQuery = await pool.query(
              `SELECT oi.id as order_item_id, oi.product_id, p.name
               FROM order_items oi
               LEFT JOIN products p ON p.id = oi.product_id
               WHERE oi.id = ANY($1)`,
              [orderItemIds],
            );

            const orderItemMap = {};
            orderItemsQuery.rows.forEach((row) => {
              orderItemMap[row.order_item_id] = { product_id: row.product_id, product_name: row.name || null };
            });

            log.details.returned_items = returnedItems.map((item) => {
              const found = item.order_item_id ? orderItemMap[item.order_item_id] : null;
              return {
                ...item,
                product_id: item.product_id || found?.product_id || null,
                product_name: item.product_name || found?.product_name || null,
              };
            });
          }

          const productIds = log.details.returned_items.map(item => item.product_id).filter(Boolean);
          const productNamesQuery = productIds.length
            ? await pool.query('SELECT id, name FROM products WHERE id = ANY($1)', [productIds])
            : { rows: [] };
          const productMap = {};
          productNamesQuery.rows.forEach(product => {
            productMap[product.id] = product.name;
          });

          log.details.returned_items = log.details.returned_items.map(item => ({
            ...item,
            product_name: item.product_name || productMap[item.product_id] || 'Unknown Product'
          }));
          await pool.query(
            'UPDATE order_logs SET details = $1 WHERE id = $2',
            [JSON.stringify(log.details), log.id]
          );
        } catch (error) {
          // Continue without product names
        }
      }
    }
    return log;
  }));
  
  return processedLogs;
}

async function listPaymentLogs() {
  const result = await pool.query(`
    SELECT pl.*, 
           u.email as sales_rep_email, 
           u.first_name as sales_rep_first_name, 
           u.last_name as sales_rep_last_name,
           u.role as sales_rep_role,
           p.amount as payment_amount,
           p.notes as payment_notes,
           o.total as order_total,
           s.name as shop_name
    FROM payment_logs pl
    LEFT JOIN users u ON pl.sales_rep_id = u.id
    LEFT JOIN payments p ON pl.payment_id = p.id
    LEFT JOIN orders o ON pl.order_id = o.id
    LEFT JOIN shops s ON o.shop_id = s.id
    ORDER BY pl.created_at DESC
  `);
  return result.rows;
}

async function getSalesRepresentativesWithStats() {
  // Get all representatives
  const repsRes = await pool.query(`
    -- Keep this query compatible with older schemas by selecting only core columns.
    -- (Some deployments may not have phone_no/nic_no columns.)
    SELECT id, first_name, last_name, email, role, created_at
    FROM users 
    WHERE role = 'representative'
    ORDER BY created_at DESC
  `);
  
  const representatives = await Promise.all(repsRes.rows.map(async (rep) => {
    const [shopsRes, ordersRes, pendingRes, rejectedRes, lastOrderRes, lastCollectionRes, returnsRes] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) as shop_count FROM shops WHERE sales_rep_id = $1`,
        [rep.id]
      ),
      pool.query(
        `WITH ${ORDER_FINANCIALS_CTES}
         SELECT o.id, o.total, o.created_at,
           of.collected AS collected_amount,
           of.approved_credit,
           of.net_collectible,
           of.outstanding,
           of.customer_credit
         FROM orders o
         JOIN order_financials of ON of.order_id = o.id
         WHERE o.sales_rep_id = $1 AND o.status = 'approved'
         ORDER BY o.created_at DESC`,
        [rep.id]
      ),
      pool.query(
        `SELECT COUNT(*) as count, COALESCE(SUM(CAST(total AS numeric)), 0) as value
         FROM orders WHERE sales_rep_id = $1 AND status = 'pending'`,
        [rep.id]
      ),
      pool.query(
        `SELECT COUNT(*) as count FROM orders WHERE sales_rep_id = $1 AND status = 'rejected'`,
        [rep.id]
      ),
      pool.query(
        `SELECT MAX(created_at) as last_order_date FROM orders WHERE sales_rep_id = $1`,
        [rep.id]
      ),
      pool.query(
        `SELECT MAX(created_at) as last_collection_date FROM payments WHERE sales_rep_id = $1`,
        [rep.id]
      ),
      pool.query(
        `SELECT COUNT(*) as count FROM order_logs WHERE sales_rep_id = $1 AND action = 'return'`,
        [rep.id]
      ),
    ]);

    const orders = ordersRes.rows;
    const totalRevenue = orders.reduce((sum, o) => sum + Number(o.total || 0), 0);
    const avgOrderValue = orders.length > 0 ? totalRevenue / orders.length : 0;
    const collectedAmount = orders.reduce((sum, o) => sum + Number(o.collected_amount || 0), 0);
    const approvedCredits = orders.reduce((sum, o) => sum + Number(o.approved_credit || 0), 0);
    const netCollectibleRevenue = orders.reduce((sum, o) => sum + Number(o.net_collectible || 0), 0);
    const outstandingAmount = orders.reduce((sum, o) => sum + Number(o.outstanding || 0), 0);
    const customerCredit = orders.reduce((sum, o) => sum + Number(o.customer_credit || 0), 0);
    const collectedAgainstInvoices = orders.reduce(
      (sum, o) => sum + Math.min(Number(o.collected_amount || 0), Number(o.net_collectible || 0)),
      0
    );
    const collectionRate = netCollectibleRevenue > 0
      ? (collectedAgainstInvoices / netCollectibleRevenue) * 100
      : 0;

    let performanceRating = 'Poor';
    if (collectionRate >= 75) performanceRating = 'Excellent';
    else if (collectionRate >= 50) performanceRating = 'Good';
    else if (collectionRate >= 25) performanceRating = 'Average';

    return {
      ...rep,
      shop_count: Number(shopsRes.rows[0]?.shop_count || 0),
      order_count: orders.length,
      avg_order_value: avgOrderValue,
      total_revenue: totalRevenue,
      approved_credits: approvedCredits,
      net_collectible_revenue: netCollectibleRevenue,
      outstanding_amount: outstandingAmount,
      collected_amount: collectedAmount,
      customer_credit: customerCredit,
      collection_rate: collectionRate,
      performance_rating: performanceRating,
      pending_order_count: Number(pendingRes.rows[0]?.count || 0),
      pending_order_value: Number(pendingRes.rows[0]?.value || 0),
      rejected_order_count: Number(rejectedRes.rows[0]?.count || 0),
      return_count: Number(returnsRes.rows[0]?.count || 0),
      last_order_date: lastOrderRes.rows[0]?.last_order_date || null,
      last_collection_date: lastCollectionRes.rows[0]?.last_collection_date || null,
      status: 'Active',
    };
  }));
  
  return representatives;
}

// New function to get pending orders count for a representative
async function getPendingOrdersCount(sales_rep_id) {
  const result = await pool.query(`
    SELECT COUNT(*) as pending_count
    FROM orders 
    WHERE sales_rep_id = $1 AND status = 'pending'
  `, [sales_rep_id]);
  return result.rows[0]?.pending_count || 0;
}

// New function to get pending orders for a representative
async function getPendingOrders(sales_rep_id) {
  const result = await pool.query(`
    SELECT o.id, o.shop_id, s.name as shop_name, o.created_at, o.total, o.notes,
      (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) as item_count
    FROM orders o
    LEFT JOIN shops s ON o.shop_id = s.id
    WHERE o.sales_rep_id = $1 AND o.status = 'pending'
    ORDER BY o.created_at DESC
  `, [sales_rep_id]);
  return result.rows;
}

// New function to get detailed order information
async function getOrderDetails(order_id) {
  // Get order details with items
  const orderRes = await pool.query(`
    SELECT o.id, o.shop_id, o.sales_rep_id, o.total, o.status, o.notes, o.created_at,
           COALESCE(o.request_fingerprint LIKE 'legacy:%', FALSE) AS is_legacy,
           CASE
             WHEN o.request_fingerprint LIKE 'legacy:%' THEN NULLIF(SUBSTRING(o.request_fingerprint FROM 8), '')
             ELSE NULL
           END AS invoice_number,
           s.name as shop_name, s.address as shop_address, s.phone as shop_phone,
           u.first_name as sales_rep_first_name, u.last_name as sales_rep_last_name, u.email as sales_rep_email
    FROM orders o
    LEFT JOIN shops s ON o.shop_id = s.id
    LEFT JOIN users u ON o.sales_rep_id = u.id
    WHERE o.id = $1
  `, [order_id]);
  
  if (orderRes.rows.length === 0) {
    throw new Error('Order not found');
  }
  
  const order = orderRes.rows[0];
  
  // Get order items with product details
  const itemsRes = await pool.query(`
    SELECT oi.id as order_item_id, oi.product_id, oi.quantity, oi.unit_price, oi.total as item_total,
           p.name as product_name
    FROM order_items oi
    LEFT JOIN products p ON oi.product_id = p.id
    WHERE oi.order_id = $1
  `, [order_id]);
  const isLegacyWithoutItems = Boolean(order.is_legacy) && itemsRes.rows.length === 0;

  const outOfDateQtyRes = isLegacyWithoutItems ? { rows: [] } : await pool.query(`
    SELECT odi.product_id, odi.unit_price, COALESCE(SUM(odi.qty), 0) as out_of_date_qty
    FROM out_of_date_items odi
    JOIN out_of_date od ON od.id = odi.out_of_date_id
    WHERE od.order_id = $1
    GROUP BY odi.product_id, odi.unit_price
  `, [order_id]);
  const outOfDateQtyMap = new Map(outOfDateQtyRes.rows.map(r => [`${r.product_id}:${Number(r.unit_price)}`, Number(r.out_of_date_qty)]));

  const returnedQtyRes = isLegacyWithoutItems ? { rows: [] } : await pool.query(`
    SELECT ri.order_item_id, COALESCE(SUM(ri.quantity), 0) AS returned_qty
    FROM return_items ri
    JOIN returns r ON r.id = ri.return_id
    WHERE r.order_id = $1 AND r.status = 'confirmed'
    GROUP BY ri.order_item_id
  `, [order_id]);
  const returnedQtyMap = new Map(returnedQtyRes.rows.map(r => [r.order_item_id, Number(r.returned_qty)]));

  const returnsRes = isLegacyWithoutItems ? await pool.query(`
    SELECT r.id, r.status, r.notes, r.total_credit, r.created_at,
      cn.id AS credit_note_id, cn.amount AS credit_note_amount,
      '[]'::json AS items
    FROM returns r
    LEFT JOIN credit_notes cn ON cn.return_id = r.id
    WHERE r.order_id = $1
    ORDER BY r.created_at DESC
  `, [order_id]) : await pool.query(`
    SELECT r.id, r.status, r.notes, r.total_credit, r.created_at,
      cn.id AS credit_note_id, cn.amount AS credit_note_amount,
      COALESCE(json_agg(json_build_object(
        'order_item_id', ri.order_item_id,
        'product_id', ri.product_id,
        'product_name', p.name,
        'quantity', ri.quantity,
        'unit_credit', ri.unit_credit,
        'line_credit', ri.line_credit
      ) ORDER BY p.name) FILTER (WHERE ri.id IS NOT NULL), '[]'::json) AS items
    FROM returns r
    LEFT JOIN return_items ri ON ri.return_id = r.id
    LEFT JOIN products p ON p.id = ri.product_id
    LEFT JOIN credit_notes cn ON cn.return_id = r.id
    WHERE r.order_id = $1
    GROUP BY r.id, cn.id, cn.amount
    ORDER BY r.created_at DESC
  `, [order_id]);

  const creditResolutionsRes = await pool.query(`
    SELECT ccr.id, ccr.resolution_type, ccr.amount, ccr.notes, ccr.created_at,
      u.first_name AS admin_first_name, u.last_name AS admin_last_name
    FROM customer_credit_resolutions ccr
    LEFT JOIN users u ON u.id = ccr.admin_id
    WHERE ccr.order_id = $1
    ORDER BY ccr.created_at DESC
  `, [order_id]);
  
  const outOfDateValueRes = isLegacyWithoutItems ? { rows: [{ out_of_date_value: 0 }] } : await pool.query(`
    SELECT COALESCE(SUM(odi.line_total::numeric), 0) as out_of_date_value
    FROM out_of_date_items odi
    JOIN out_of_date od ON od.id = odi.out_of_date_id
    WHERE od.order_id = $1
  `, [order_id]);

  const financials = await getOrderFinancials(order_id, pool);
  const collected = Number(financials?.collected || 0);
  const outOfDateValue = Number(outOfDateValueRes.rows[0]?.out_of_date_value || 0);
  const outOfDateCredit = Number(financials?.out_of_date_credit || 0);
  const returnCredit = Number(financials?.return_credit || 0);
  const netDue = Number(financials?.net_collectible || 0);
  const outstanding = Number(financials?.outstanding || 0);
  const refund_due = Number(financials?.customer_credit || 0);
  
  return {
    id: order.id,
    shop_id: order.shop_id,
    sales_rep_id: order.sales_rep_id,
    total: Number(order.total),
    status: order.status,
    notes: order.notes,
    invoice_number: order.invoice_number || null,
    created_at: order.created_at,
    collected: collected,
    out_of_date_value: outOfDateValue,
    out_of_date_credit: outOfDateCredit,
    return_credit: returnCredit,
    approved_credit: Number(financials?.approved_credit || 0),
    net_due: netDue,
    outstanding,
    refund_due,
    is_legacy: Boolean(order.is_legacy),
    resolved_customer_credit: Number(financials?.resolved_customer_credit || 0),
    shop: {
      name: order.shop_name,
      address: order.shop_address,
      phone: order.shop_phone
    },
    sales_rep: {
      first_name: order.sales_rep_first_name,
      last_name: order.sales_rep_last_name,
      email: order.sales_rep_email
    },
    returns: returnsRes.rows.map(returnDocument => ({
      ...returnDocument,
      total_credit: Number(returnDocument.total_credit || 0),
      credit_note_amount: Number(returnDocument.credit_note_amount || 0),
      items: (returnDocument.items || []).map(item => ({
        ...item,
        quantity: Number(item.quantity || 0),
        unit_credit: Number(item.unit_credit || 0),
        line_credit: Number(item.line_credit || 0),
      })),
    })),
    customer_credit_resolutions: creditResolutionsRes.rows.map(resolution => ({
      ...resolution,
      amount: Number(resolution.amount || 0),
    })),
    items: itemsRes.rows.map(item => {
      const outOfDateQty = outOfDateQtyMap.get(`${item.product_id}:${Number(item.unit_price)}`) || 0;
      const returnedQty = returnedQtyMap.get(item.order_item_id) || 0;
      return ({
      order_item_id: item.order_item_id,
      product_id: item.product_id,
      name: item.product_name,
      quantity: Number(item.quantity),
      unit_price: Number(item.unit_price),
      out_of_date_qty: outOfDateQty,
      returned_qty: returnedQty,
      remaining_qty: Math.max(0, Number(item.quantity) - outOfDateQty - returnedQty),
      total: Number(item.item_total)
    });})
  };
}

// Function to get a single order by ID for ownership verification
async function getOrderById(order_id) {
  const result = await pool.query(`
    SELECT id, sales_rep_id, shop_id, total, status, created_at
    FROM orders
    WHERE id = $1
  `, [order_id]);
  
  return result.rows.length > 0 ? result.rows[0] : null;
}

// Function to get order payments
async function getOrderPayments(order_id) {
  const result = await pool.query(`
    SELECT id, amount, notes, created_at
    FROM payments
    WHERE order_id = $1
    ORDER BY created_at DESC
  `, [order_id]);
  
  return result.rows.map(payment => ({
    id: payment.id,
    amount: Number(payment.amount),
    notes: payment.notes,
    created_at: payment.created_at
  }));
}

async function logSalesQuantityAction({ order_id, product_id, sales_rep_id, shop_id, quantity_sold, unit_price, total_amount, previous_stock_quantity, new_stock_quantity, log_details }) {
  await pool.query(
    `INSERT INTO sales_quantity_logs
     (order_id, product_id, sales_rep_id, shop_id, quantity_sold, unit_price, total_amount, previous_stock_quantity, new_stock_quantity, log_details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())`,
    [order_id, product_id, sales_rep_id, shop_id, quantity_sold, unit_price, total_amount, previous_stock_quantity, new_stock_quantity, log_details ? JSON.stringify(log_details) : null]
  );
}

async function updateProductInventory(product_id, quantity_to_reduce) {
  // Get current inventory quantity
  const currentRes = await pool.query('SELECT stock FROM products WHERE id = $1', [product_id]);
  if (currentRes.rows.length === 0) {
    throw new Error('Product not found');
  }
  
  const currentQuantity = currentRes.rows[0].stock;
  const newQuantity = currentQuantity - quantity_to_reduce;
  
  if (newQuantity < 0) {
    throw new Error(`Insufficient inventory. Available: ${currentQuantity}, Requested: ${quantity_to_reduce}`);
  }
  
  // Update inventory
  await pool.query(
    'UPDATE products SET stock = $1, updated_at = now() WHERE id = $2',
    [newQuantity, product_id]
  );
  
  return { previous_quantity: currentQuantity, new_quantity: newQuantity };
}

async function listSalesQuantityLogs() {
  const result = await pool.query(`
    SELECT 
      sql.*,
      p.name as product_name,
      p.description as product_description,
      s.name as shop_name,
      u.first_name as sales_rep_first_name,
      u.last_name as sales_rep_last_name,
      u.email as sales_rep_email,
      o.total as order_total,
      o.status as order_status
    FROM sales_quantity_logs sql
    LEFT JOIN products p ON sql.product_id = p.id
    LEFT JOIN shops s ON sql.shop_id = s.id
    LEFT JOIN users u ON sql.sales_rep_id = u.id
    LEFT JOIN orders o ON sql.order_id = o.id
    ORDER BY sql.created_at DESC
  `);
  return result.rows;
}

async function getInventoryStats() {
  const result = await pool.query(`
    SELECT 
      COUNT(*) as total_products,
      SUM(stock) as total_inventory,
      AVG(stock) as avg_inventory,
      COUNT(CASE WHEN stock = 0 THEN 1 END) as out_of_stock,
      COUNT(CASE WHEN stock <= 10 THEN 1 END) as low_stock
    FROM products
  `);
  return result.rows[0];
}

async function getPaymentDetails(payment_id) {
  // Get payment with order and shop details
  const paymentRes = await pool.query(`
    SELECT 
      p.*,
      o.id as order_id,
      o.total as order_total,
      o.created_at as order_created_at,
      o.status as order_status,
      s.id as shop_id,
      s.name as shop_name,
      s.address as shop_address,
      s.phone as shop_phone,
      u.id as sales_rep_id,
      u.first_name as sales_rep_first_name,
      u.last_name as sales_rep_last_name
    FROM payments p
    JOIN orders o ON p.order_id = o.id
    JOIN shops s ON o.shop_id = s.id
    JOIN users u ON p.sales_rep_id = u.id::text
    WHERE p.id = $1
  `, [payment_id]);

  if (paymentRes.rows.length === 0) {
    return null;
  }

  const paymentData = paymentRes.rows[0];

  // Get remaining bills count for this shop
  const remainingBillsRes = await pool.query(`
    WITH ${ORDER_FINANCIALS_CTES}
    SELECT COUNT(*) as remaining_bills
    FROM order_financials
    WHERE shop_id = $1 AND status = 'approved' AND outstanding > 0
  `, [paymentData.shop_id]);

  const remainingBillsCount = parseInt(remainingBillsRes.rows[0].remaining_bills);

  const financials = await getOrderFinancials(paymentData.order_id, pool);
  const collected = Number(financials?.collected || 0);

  return {
    payment: {
      id: paymentData.id,
      amount: paymentData.amount,
      notes: paymentData.notes,
      created_at: paymentData.created_at,
      collected,
      outstanding: Number(financials?.outstanding || 0),
    },
    order: {
      id: paymentData.order_id,
      total: paymentData.order_total,
      approved_credit: Number(financials?.approved_credit || 0),
      net_collectible: Number(financials?.net_collectible || paymentData.order_total),
      created_at: paymentData.order_created_at,
      status: paymentData.order_status
    },
    shop: {
      id: paymentData.shop_id,
      name: paymentData.shop_name,
      address: paymentData.shop_address,
      phone: paymentData.shop_phone
    },
    sales_rep: {
      id: paymentData.sales_rep_id,
      first_name: paymentData.sales_rep_first_name,
      last_name: paymentData.sales_rep_last_name
    },
    remainingBillsCount
  };
}

// Function to get collections made by a specific sales representative
async function getRepresentativeCollections(sales_rep_id) {
  const result = await pool.query(`
    WITH ${ORDER_FINANCIALS_CTES}
    SELECT 
      p.id as payment_id,
      p.amount,
      p.notes as payment_notes,
      p.created_at as payment_date,
      o.id as order_id,
      o.total as order_total,
      o.notes as order_notes,
      o.created_at as order_date,
      o.status as order_status,
      of.approved_credit,
      of.net_collectible,
      s.id as shop_id,
      s.name as shop_name,
      s.address as shop_address,
      s.phone as shop_phone,
      u.first_name as sales_rep_first_name,
      u.last_name as sales_rep_last_name,
      u.email as sales_rep_email,
      COALESCE(
        SUM(CAST(p.amount AS numeric)) OVER (
          PARTITION BY p.order_id
          ORDER BY p.created_at, p.id
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ),
        0
      ) as previous_collected
    FROM payments p
    JOIN orders o ON p.order_id = o.id
    JOIN order_financials of ON of.order_id = o.id
    JOIN shops s ON o.shop_id = s.id
    JOIN users u ON p.sales_rep_id = u.id
    WHERE p.sales_rep_id = $1::text
    ORDER BY p.created_at DESC
  `, [sales_rep_id]);

  // The window value replaces one extra database query per payment row.
  const collections = result.rows.map((row) => {
    const previousCollected = Number(row.previous_collected || 0);
    const netCollectible = Number(row.net_collectible || 0);
    const outstandingBeforePayment = Math.max(netCollectible - previousCollected, 0);
    const outstandingAfterPayment = Math.max(outstandingBeforePayment - Number(row.amount), 0);
    const customerCreditAfterPayment = Math.max(previousCollected + Number(row.amount) - netCollectible, 0);
    
    return {
      payment_id: row.payment_id,
      payment_amount: Number(row.amount),
      payment_notes: row.payment_notes,
      payment_date: row.payment_date,
      order_id: row.order_id,
      order_total: Number(row.order_total),
      approved_credit: Number(row.approved_credit || 0),
      net_collectible: netCollectible,
      order_notes: row.order_notes,
      order_date: row.order_date,
      order_status: row.order_status,
      shop: {
        id: row.shop_id,
        name: String(row.shop_name || ''),
        address: String(row.shop_address || ''),
        phone: String(row.shop_phone || '')
      },
      sales_rep: {
        first_name: row.sales_rep_first_name,
        last_name: row.sales_rep_last_name,
        email: row.sales_rep_email
      },
      outstanding_before_payment: outstandingBeforePayment,
      outstanding_after_payment: outstandingAfterPayment,
      customer_credit_after_payment: customerCreditAfterPayment,
      collection_percentage: (netCollectible > 0
        ? (Math.min(Number(row.amount), outstandingBeforePayment) / netCollectible) * 100
        : 0).toFixed(2)
    };
  });

  return collections;
}

// Function to get collection statistics for a sales representative
async function getRepresentativeCollectionStats(sales_rep_id) {
  const result = await pool.query(`
    SELECT 
      COUNT(*) as total_collections,
      COALESCE(SUM(CAST(p.amount AS numeric)), 0) as total_amount_collected,
      COUNT(DISTINCT o.shop_id) as unique_shops,
      COUNT(DISTINCT o.id) as unique_orders,
      AVG(CAST(p.amount AS numeric)) as average_collection_amount,
      MIN(p.created_at) as first_collection_date,
      MAX(p.created_at) as last_collection_date
    FROM payments p
    JOIN orders o ON p.order_id = o.id
    WHERE p.sales_rep_id = $1::text
  `, [sales_rep_id]);

  const stats = result.rows[0];
  
  // Get today's collections
  const todayResult = await pool.query(`
    SELECT 
      COUNT(*) as today_collections,
      COALESCE(SUM(CAST(amount AS numeric)), 0) as today_amount
    FROM payments 
    WHERE sales_rep_id = $1::text 
    AND DATE(created_at) = CURRENT_DATE
  `, [sales_rep_id]);

  const todayStats = todayResult.rows[0];

  // Get this month's collections
  const monthResult = await pool.query(`
    SELECT 
      COUNT(*) as month_collections,
      COALESCE(SUM(CAST(amount AS numeric)), 0) as month_amount
    FROM payments 
    WHERE sales_rep_id = $1::text 
    AND DATE_TRUNC('month', created_at::timestamp) = DATE_TRUNC('month', CURRENT_DATE)
  `, [sales_rep_id]);

  const monthStats = monthResult.rows[0];

  return {
    total_collections: Number(stats.total_collections),
    total_amount_collected: Number(stats.total_amount_collected),
    unique_shops: Number(stats.unique_shops),
    unique_orders: Number(stats.unique_orders),
    average_collection_amount: Number(stats.average_collection_amount || 0),
    first_collection_date: stats.first_collection_date,
    last_collection_date: stats.last_collection_date,
    today: {
      collections: Number(todayStats.today_collections),
      amount: Number(todayStats.today_amount)
    },
    this_month: {
      collections: Number(monthStats.month_collections),
      amount: Number(monthStats.month_amount)
    }
  };
}

// New function to get detailed shop information for admin
async function getShopDetails(shop_id) {
  // Get shop basic information
  const shopRes = await pool.query(`
    SELECT s.*, u.first_name as sales_rep_first_name, u.last_name as sales_rep_last_name
    FROM shops s
    LEFT JOIN users u ON s.sales_rep_id = u.id
    WHERE s.id = $1
  `, [shop_id]);
  
  if (shopRes.rows.length === 0) {
    throw new Error('Shop not found');
  }
  
  const shop = shopRes.rows[0];
  
  // Get outstanding amounts and active bills
  const creditSummary = await getShopCreditSummary(shop_id, pool);
  
  // Get pending orders
  const pendingOrdersRes = await pool.query(`
    SELECT o.id, o.created_at, o.total, o.notes,
      (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) as item_count,
      u.first_name as sales_rep_first_name, u.last_name as sales_rep_last_name, u.email as sales_rep_email
    FROM orders o
    LEFT JOIN users u ON o.sales_rep_id = u.id
    WHERE o.shop_id = $1 AND o.status = 'pending'
    ORDER BY o.created_at DESC
  `, [shop_id]);
  
  // Get active bills with payment details
  const activeBillsRes = await pool.query(`
    WITH ${ORDER_FINANCIALS_CTES}
    SELECT o.id, o.created_at, o.total, o.notes,
      of.collected, of.approved_credit, of.net_collectible, of.outstanding, of.customer_credit,
      (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) as item_count,
      u.first_name as sales_rep_first_name, u.last_name as sales_rep_last_name
    FROM orders o
    LEFT JOIN users u ON o.sales_rep_id = u.id
    JOIN order_financials of ON of.order_id = o.id
    WHERE o.shop_id = $1 
    AND o.status = 'approved'
    AND of.outstanding > 0
    ORDER BY o.created_at DESC
  `, [shop_id]);
  
  // Get recent payments
  const recentPaymentsRes = await pool.query(`
    SELECT p.id, p.amount, p.notes, p.created_at,
      o.id as order_id, o.total as order_total,
      u.first_name as sales_rep_first_name, u.last_name as sales_rep_last_name
    FROM payments p
    JOIN orders o ON p.order_id = o.id
    LEFT JOIN users u ON p.sales_rep_id = u.id
    WHERE o.shop_id = $1
    ORDER BY p.created_at DESC
    LIMIT 10
  `, [shop_id]);
  
  // Calculate available credit - ensure all values are numbers
  const currentOutstanding = Number(creditSummary?.collectible_outstanding || 0);
  const maxBillAmount = Number(shop.max_bill_amount);
  const availableCredit = Number(creditSummary?.available_credit || 0);
  
  return {
    ...shop,
    max_bill_amount: maxBillAmount, // Ensure this is a number
    max_active_bills: Number(shop.max_active_bills), // Ensure this is a number
    current_outstanding: currentOutstanding,
    collectible_outstanding: currentOutstanding,
    credit_outstanding: Number(creditSummary?.credit_outstanding || 0),
    legacy_outstanding: Number(creditSummary?.legacy_outstanding || 0),
    pending_order_value: Number(creditSummary?.pending_order_value || 0),
    credit_used: Number(creditSummary?.credit_used || 0),
    active_bills: Number(creditSummary?.active_bills || 0),
    available_credit: availableCredit,
    pending_orders: pendingOrdersRes.rows.map(order => ({
      ...order,
      total: Number(order.total),
      item_count: Number(order.item_count)
    })),
    active_bills_details: activeBillsRes.rows.map(bill => ({
      ...bill,
      total: Number(bill.total),
      collected: Number(bill.collected),
      approved_credit: Number(bill.approved_credit),
      net_collectible: Number(bill.net_collectible),
      outstanding: Number(bill.outstanding),
      customer_credit: Number(bill.customer_credit),
      item_count: Number(bill.item_count)
    })),
    recent_payments: recentPaymentsRes.rows.map(payment => ({
      ...payment,
      amount: Number(payment.amount),
      order_total: Number(payment.order_total)
    }))
  };
}

async function recordPurchase({ items, unit_cost, supplier, notes, user_id }) {
  // Aggregate quantities per product so the DB work is a fixed number of
  // queries regardless of how many product rows were submitted.
  const qtyByProduct = new Map();
  for (const { product_id, qty } of items) {
    qtyByProduct.set(product_id, (qtyByProduct.get(product_id) || 0) + qty);
  }
  const productIds = [...qtyByProduct.keys()];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Lock and fetch every affected product in a single round-trip.
    const productRes = await client.query(
      'SELECT id, name, stock FROM products WHERE id = ANY($1::text[]) FOR UPDATE',
      [productIds]
    );

    const productById = new Map(productRes.rows.map((row) => [row.id, row]));
    const missing = productIds.filter((id) => !productById.has(id));
    if (missing.length > 0) {
      throw new Error(`Product ${missing[0]} not found`);
    }

    // 2. Apply all stock increments in a single UPDATE.
    const updateValues = [];
    const updateParams = [];
    productIds.forEach((id, index) => {
      const previousStock = Number(productById.get(id).stock);
      const newStock = previousStock + qtyByProduct.get(id);
      updateValues.push(`($${index * 2 + 1}::text, $${index * 2 + 2}::numeric)`);
      updateParams.push(id, newStock);
    });
    await client.query(
      `UPDATE products AS p
         SET stock = v.new_stock, updated_at = NOW()
         FROM (VALUES ${updateValues.join(', ')}) AS v(id, new_stock)
        WHERE p.id = v.id`,
      updateParams
    );

    // 3. Insert every purchase log in a single INSERT.
    const logValues = [];
    const logParams = [];
    productIds.forEach((id, index) => {
      const qty = qtyByProduct.get(id);
      const previousStock = Number(productById.get(id).stock);
      const newStock = previousStock + qty;
      const totalCost = unit_cost != null ? unit_cost * qty : null;
      const base = index * 5;
      logValues.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, NOW())`
      );
      logParams.push(
        randomUUID(),
        id,
        user_id,
        'purchase',
        JSON.stringify({
          purchase_quantity: qty,
          previous_stock: previousStock,
          new_stock: newStock,
          unit_cost: unit_cost ?? null,
          total_cost: totalCost,
          supplier: supplier || null,
          notes: notes || null,
        })
      );
    });
    await client.query(
      `INSERT INTO product_logs (id, product_id, user_id, action, details, created_at)
       VALUES ${logValues.join(', ')}`,
      logParams
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function listPurchaseLogs() {
  const result = await pool.query(`
    SELECT l.id, l.product_id, l.created_at, l.details, p.name as product_name
    FROM product_logs l
    LEFT JOIN products p ON l.product_id = p.id
    WHERE l.action = 'purchase'
    ORDER BY l.created_at DESC
    LIMIT 30
  `);
  return result.rows;
}

async function recordExpiry({ items, reason, batch_number, notes, user_id }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const item of items) {
      const { product_id, qty } = item;

      const productRes = await client.query(
        'SELECT id, name, stock, reserved_stock FROM products WHERE id = $1 FOR UPDATE',
        [product_id]
      );
      if (productRes.rows.length === 0) throw new Error(`Product ${product_id} not found`);

      const product = productRes.rows[0];
      const available = Number(product.stock) - Number(product.reserved_stock);

      if (qty > available) {
        throw new Error(
          `"${product.name}": cannot expire ${qty} units — only ${available} available (${product.reserved_stock} reserved).`
        );
      }

      const newStock = Number(product.stock) - qty;

      await client.query(
        'UPDATE products SET stock = $1, updated_at = NOW() WHERE id = $2',
        [newStock, product_id]
      );

      const logId = randomUUID();
      await client.query(
        'INSERT INTO product_logs (id, product_id, user_id, action, details, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
        [
          logId,
          product_id,
          user_id,
          'expiry',
          JSON.stringify({
            expired_quantity: qty,
            previous_stock: Number(product.stock),
            new_stock: newStock,
            reason: reason || null,
            batch_number: batch_number || null,
            notes: notes || null,
          }),
        ]
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function listExpiryLogs() {
  const result = await pool.query(`
    SELECT l.id, l.product_id, l.created_at, l.details, p.name as product_name
    FROM product_logs l
    LEFT JOIN products p ON l.product_id = p.id
    WHERE l.action = 'expiry'
    ORDER BY l.created_at DESC
    LIMIT 30
  `);
  return result.rows;
}

module.exports = {
  listProducts,
  addProduct,
  editProduct,
  deleteProduct,
  listProductLogs,
  listShops,
  addShop,
  editShop,
  deleteShop,
  logOrderAction,
  logPaymentAction,
  listOrderLogs,
  listPaymentLogs,
  getPaymentDetails,
  rejectOrder,
};
module.exports.listShopLogs = listShopLogs; 
module.exports.listAssignedShops = listAssignedShops;
module.exports.listOrderProducts = listOrderProducts;
module.exports.createOrder = createOrder;
module.exports.getAdminOrderEntryOptions = getAdminOrderEntryOptions;
module.exports.listOrders = listOrders; 
module.exports.billsForRepresentative = billsForRepresentative; 
module.exports.recordPayment = recordPayment; 
module.exports.recordReturn = recordReturn;
module.exports.resolveCustomerCredit = resolveCustomerCredit;
module.exports.getSalesRepresentativesWithStats = getSalesRepresentativesWithStats; 
module.exports.listAllOrders = listAllOrders;
module.exports.listFilteredOrders = listFilteredOrders;
module.exports.approveOrder = approveOrder; 
module.exports.rejectOrder = rejectOrder;
module.exports.updatePendingOrderForSalesRep = updatePendingOrderForSalesRep;
module.exports.updateOrderAsAdmin = updateOrderAsAdmin;
module.exports.deleteOrderAsAdmin = deleteOrderAsAdmin;
module.exports.getPendingOrdersCount = getPendingOrdersCount;
module.exports.getPendingOrders = getPendingOrders; 
module.exports.getOrderDetails = getOrderDetails; 
module.exports.LEGACY_AMOUNT_RETURN_ITEM_PREFIX = LEGACY_AMOUNT_RETURN_ITEM_PREFIX;
module.exports.getOrderById = getOrderById;
module.exports.getOrderPayments = getOrderPayments;
module.exports.logSalesQuantityAction = logSalesQuantityAction;
module.exports.updateProductInventory = updateProductInventory;
module.exports.listSalesQuantityLogs = listSalesQuantityLogs;
module.exports.getInventoryStats = getInventoryStats; 
async function getAdminCollections({ start_date, end_date, sales_rep_id, shop_id } = {}) {
  const params = [];
  const conditions = [];

  if (start_date) {
    params.push(start_date);
    conditions.push(`DATE(p.created_at) >= $${params.length}`);
  }
  if (end_date) {
    params.push(end_date);
    conditions.push(`DATE(p.created_at) <= $${params.length}`);
  }
  if (sales_rep_id) {
    params.push(sales_rep_id);
    conditions.push(`p.sales_rep_id = $${params.length}::text`);
  }
  if (shop_id) {
    params.push(shop_id);
    conditions.push(`s.id = $${params.length}::text`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const result = await pool.query(`
    SELECT
      p.id            AS payment_id,
      p.amount,
      p.notes         AS payment_notes,
      p.created_at    AS payment_date,
      p.reviewed_at,
      p.reviewed_by,
      o.id            AS order_id,
      CASE
        WHEN o.request_fingerprint LIKE 'legacy:%'
          THEN NULLIF(SUBSTRING(o.request_fingerprint FROM 8), '')
        ELSE NULL
      END             AS invoice_number,
      o.total         AS order_total,
      s.id            AS shop_id,
      s.name          AS shop_name,
      s.address       AS shop_address,
      u.id            AS sales_rep_id,
      u.first_name    AS sales_rep_first_name,
      u.last_name     AS sales_rep_last_name,
      u.email         AS sales_rep_email,
      reviewer.first_name AS reviewer_first_name,
      reviewer.last_name  AS reviewer_last_name,
      reviewer.email      AS reviewer_email
    FROM payments p
    JOIN orders  o ON p.order_id    = o.id
    JOIN shops   s ON o.shop_id     = s.id
    JOIN users   u ON p.sales_rep_id = u.id
    LEFT JOIN users reviewer ON p.reviewed_by = reviewer.id
    ${where}
    ORDER BY p.created_at DESC
    LIMIT 500
  `, params);

  return result.rows.map(row => ({
    payment_id:    row.payment_id,
    payment_amount: Number(row.amount),
    payment_notes:  row.payment_notes,
    payment_date:   row.payment_date,
    reviewed_at:    row.reviewed_at,
    reviewed_by:    row.reviewed_by,
    reviewed_by_admin: row.reviewed_by ? {
      id: row.reviewed_by,
      first_name: row.reviewer_first_name,
      last_name: row.reviewer_last_name,
      email: row.reviewer_email,
    } : null,
    order_id:       row.order_id,
    invoice_number: row.invoice_number || null,
    order_total:    Number(row.order_total),
    shop: {
      id:      row.shop_id,
      name:    row.shop_name,
      address: row.shop_address,
    },
    sales_rep: {
      id:         row.sales_rep_id,
      first_name: row.sales_rep_first_name,
      last_name:  row.sales_rep_last_name,
      email:      row.sales_rep_email,
    },
  }));
}

async function setCollectionReviewed({ payment_id, admin_id, reviewed }) {
  if (!payment_id) throw new Error('Collection ID is required');
  if (!admin_id) throw new Error('Admin not found');
  if (typeof reviewed !== 'boolean') throw new Error('Reviewed must be true or false');

  const result = await pool.query(`
    WITH updated AS (
      UPDATE payments
      SET reviewed_at = CASE WHEN $2::boolean THEN NOW() ELSE NULL END,
          reviewed_by = CASE WHEN $2::boolean THEN $3::text ELSE NULL END
      WHERE id = $1
      RETURNING id, reviewed_at, reviewed_by
    )
    SELECT updated.*,
      reviewer.first_name AS reviewer_first_name,
      reviewer.last_name AS reviewer_last_name,
      reviewer.email AS reviewer_email
    FROM updated
    LEFT JOIN users reviewer ON reviewer.id = updated.reviewed_by
  `, [payment_id, reviewed, admin_id]);

  if (result.rows.length === 0) {
    const error = new Error('Collection not found');
    error.statusCode = 404;
    throw error;
  }

  const row = result.rows[0];
  return {
    payment_id: row.id,
    reviewed_at: row.reviewed_at,
    reviewed_by: row.reviewed_by,
    reviewed_by_admin: row.reviewed_by ? {
      id: row.reviewed_by,
      first_name: row.reviewer_first_name,
      last_name: row.reviewer_last_name,
      email: row.reviewer_email,
    } : null,
  };
}

async function updateCollectionAsAdmin({ payment_id, admin_id, amount, notes, payment_date }) {
  if (!payment_id) throw new Error('Collection ID is required');
  if (!admin_id) throw new Error('Admin not found');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const paymentRes = await client.query(`
      SELECT p.id, p.order_id, p.sales_rep_id, p.amount, p.notes, p.created_at,
             p.reviewed_at, p.reviewed_by
      FROM payments p
      JOIN orders o ON o.id = p.order_id
      WHERE p.id = $1
      FOR UPDATE OF p, o
    `, [payment_id]);

    if (paymentRes.rows.length === 0) {
      const error = new Error('Collection not found');
      error.statusCode = 404;
      throw error;
    }

    const payment = paymentRes.rows[0];
    const parsedAmount = amount === undefined ? Number(payment.amount) : Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new Error('Collection amount must be greater than zero');
    }
    const normalizedAmount = Math.round(parsedAmount * 100) / 100;

    let normalizedNotes = payment.notes;
    if (notes !== undefined) {
      if (notes !== null && typeof notes !== 'string') throw new Error('Collection notes must be text');
      normalizedNotes = typeof notes === 'string' && notes.trim() ? notes.trim() : null;
      if (normalizedNotes && normalizedNotes.length > 1000) {
        throw new Error('Collection notes cannot exceed 1000 characters');
      }
    }

    let normalizedDate = payment.created_at;
    if (payment_date !== undefined) {
      const parsedDate = new Date(payment_date);
      if (Number.isNaN(parsedDate.getTime())) throw new Error('Invalid collection date');
      normalizedDate = parsedDate;
    }

    const financials = await getOrderFinancials(payment.order_id, client);
    const outstanding = Number(financials?.outstanding || 0);
    const maximumAmount = Number(payment.amount) + outstanding;
    if (normalizedAmount > maximumAmount + 0.005) {
      throw new Error(`Collection amount cannot exceed ${maximumAmount.toFixed(2)} LKR`);
    }

    const updatedRes = await client.query(`
      UPDATE payments
      SET amount = $2, notes = $3, created_at = $4
      WHERE id = $1
      RETURNING id, order_id, sales_rep_id, amount, notes, created_at,
                reviewed_at, reviewed_by
    `, [payment_id, normalizedAmount, normalizedNotes, normalizedDate]);
    const updated = updatedRes.rows[0];

    await logPaymentAction({
      payment_id,
      order_id: payment.order_id,
      sales_rep_id: payment.sales_rep_id,
      action: 'admin_edit',
      client,
      details: {
        admin_id,
        before: {
          amount: Number(payment.amount),
          notes: payment.notes,
          payment_date: payment.created_at,
        },
        after: {
          amount: Number(updated.amount),
          notes: updated.notes,
          payment_date: updated.created_at,
        },
      },
    });

    await client.query('COMMIT');
    return {
      payment_id: updated.id,
      payment_amount: Number(updated.amount),
      payment_notes: updated.notes,
      payment_date: updated.created_at,
      reviewed_at: updated.reviewed_at,
      reviewed_by: updated.reviewed_by,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function deleteCollectionAsAdmin({ payment_id, admin_id }) {
  if (!payment_id) throw new Error('Collection ID is required');
  if (!admin_id) throw new Error('Admin not found');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const paymentRes = await client.query(`
      SELECT p.id, p.order_id, p.sales_rep_id, p.amount, p.notes, p.created_at,
             o.total AS order_total
      FROM payments p
      JOIN orders o ON o.id = p.order_id
      WHERE p.id = $1
      FOR UPDATE OF p, o
    `, [payment_id]);

    if (paymentRes.rows.length === 0) {
      const error = new Error('Collection not found');
      error.statusCode = 404;
      throw error;
    }

    const payment = paymentRes.rows[0];

    await client.query('DELETE FROM payment_logs WHERE payment_id = $1', [payment_id]);
    const deletedRes = await client.query('DELETE FROM payments WHERE id = $1 RETURNING id', [payment_id]);

    await client.query('COMMIT');
    return {
      payment_id: deletedRes.rows[0].id,
      order_id: payment.order_id,
      sales_rep_id: payment.sales_rep_id,
      amount: Number(payment.amount),
      notes: payment.notes,
      payment_date: payment.created_at,
      order_total: Number(payment.order_total),
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports.getRepresentativeCollections = getRepresentativeCollections;
module.exports.getRepresentativeCollectionStats = getRepresentativeCollectionStats;
module.exports.getShopDetails = getShopDetails;
module.exports.recordExpiry = recordExpiry;
module.exports.listExpiryLogs = listExpiryLogs;
module.exports.recordPurchase = recordPurchase;
module.exports.listPurchaseLogs = listPurchaseLogs;
module.exports.getAdminCollections = getAdminCollections;
module.exports.setCollectionReviewed = setCollectionReviewed;
module.exports.updateCollectionAsAdmin = updateCollectionAsAdmin;
module.exports.deleteCollectionAsAdmin = deleteCollectionAsAdmin;
module.exports.recordPaymentAsAdmin = recordPaymentAsAdmin;
module.exports.createOutOfDate = createOutOfDate;
module.exports.getOrderOutOfDateHistory = getOrderOutOfDateHistory;
