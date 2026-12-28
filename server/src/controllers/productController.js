const productService = require('../services/productService');
const messagingService = require('../services/messagingService');

exports.listProducts = async (req, res) => {
  try {
    const products = await productService.listProducts();
    res.json({ products });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.addProduct = async (req, res) => {
  try {
    const { name, description, unit_price, stock, units_per_case } = req.body;
    const user_id = req.user && req.user.id;
    const product = await productService.addProduct({ name, description, unit_price, stock, units_per_case, user_id });
    res.status(201).json({ product });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.editProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, unit_price, stock, units_per_case } = req.body;
    const user_id = req.user && req.user.id;
    const product = await productService.editProduct({ id, name, description, unit_price, stock, units_per_case, user_id });
    res.json({ product });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.deleteProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const user_id = req.user && req.user.id;
    await productService.deleteProduct(id, user_id);
    res.json({ message: 'Product deleted successfully' });
  } catch (error) {
    console.error('deleteProduct error:', error);
    res.status(400).json({ error: error.message });
  }
};

exports.listProductLogs = async (req, res) => {
  try {
    const logs = await productService.listProductLogs();
    res.json({ logs });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

const shopService = require('../services/productService');
const salesWorkbookImportService = require('../services/salesWorkbookImportService');

exports.listShops = async (req, res) => {
  try {
    const shops = await shopService.listShops();
    res.json({ shops });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.addShop = async (req, res) => {
  try {
    const { name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills } = req.body;
    const user_id = req.user && req.user.id;
    const shop = await shopService.addShop({ name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills, user_id });
    res.status(201).json({ shop });
  } catch (error) {
    console.error('addShop failed:', error.message);
    res.status(400).json({ error: error.message });
  }
};

exports.editShop = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills } = req.body;
    const user_id = req.user && req.user.id;
    const shop = await shopService.editShop({ id, name, address, owner_nic, email, phone, sales_rep_id, max_bill_amount, max_active_bills, user_id });
    res.json({ shop });
  } catch (error) {
    console.error('editShop failed:', error.message);
    res.status(400).json({ error: error.message });
  }
};

exports.deleteShop = async (req, res) => {
  try {
    const { id } = req.params;
    const user_id = req.user && req.user.id;
    await shopService.deleteShop(id, user_id);
    res.json({ message: 'Shop deleted successfully' });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.listShopLogs = async (req, res) => {
  try {
    const logs = await shopService.listShopLogs();
    res.json({ logs });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.listAssignedShops = async (req, res) => {
  try {
    const sales_rep_id = req.user && req.user.id;
    const shops = await shopService.listAssignedShops(sales_rep_id);
    res.json({ shops });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.listOrderProducts = async (req, res) => {
  try {
    const products = await shopService.listOrderProducts();
    res.json({ products });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.createOrder = async (req, res) => {
  try {
    const sales_rep_id = req.user && req.user.id;
    const { shop_id, notes, items } = req.body;
    const order = await shopService.createOrder({ shop_id, sales_rep_id, notes, items });
    res.status(201).json({ order });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.getAdminOrderEntryOptions = async (req, res) => {
  try {
    const options = await shopService.getAdminOrderEntryOptions();
    res.json(options);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.createOrderAsAdmin = async (req, res) => {
  try {
    const created_by_admin_id = req.user && req.user.id;
    const { shop_id, sales_rep_id, notes, items, auto_approve } = req.body || {};
    const order = await shopService.createOrder({
      shop_id,
      sales_rep_id,
      notes,
      items,
      created_by_admin_id,
    });
    let approval = null;
    if (auto_approve) {
      approval = await shopService.approveOrder(order.id, created_by_admin_id);
      order.status = 'approved';
    }
    res.status(201).json({ order, approval });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.previewSalesWorkbookImport = async (req, res) => {
  try {
    const { fileBase64, includeYellow } = req.body || {};
    const result = await salesWorkbookImportService.analyzeSalesWorkbook({ fileBase64, includeYellow: Boolean(includeYellow) });
    res.json(result);
  } catch (error) {
    console.error('previewSalesWorkbookImport failed:', error.message);
    res.status(400).json({ error: error.message });
  }
};

exports.listOrders = async (req, res) => {
  try {
    const sales_rep_id = req.user && req.user.id;
    const orders = await shopService.listOrders(sales_rep_id);
    res.json({ orders });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// New controller for admin to list all orders
exports.listAllOrders = async (req, res) => {
  try {
    const { page, search, status, from, until, exportAll } = req.query;
    if (page !== undefined || exportAll === '1') {
      const pageNumber = Number(page ?? 1);
      const pageSize = 10;
      if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || !Number.isSafeInteger((pageNumber - 1) * pageSize)) {
        return res.status(400).json({ error: 'Invalid order page.' });
      }
      if ([search, status, from, until].some(value => value !== undefined && typeof value !== 'string')
        || [from, until].some(value => value && !Number.isFinite(Date.parse(value)))) {
        return res.status(400).json({ error: 'Invalid order filters.' });
      }
      const result = await shopService.listFilteredOrders({
        search, status, from, until, page: pageNumber, pageSize, exportAll: exportAll === '1'
      });
      return res.json(result);
    }
    const orders = await shopService.listAllOrders();
    res.json({ orders });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// New controller for admin to approve orders
exports.approveOrder = async (req, res) => {
  try {
    const { order_id } = req.params;
    const admin_id = req.user && req.user.id;
    const result = await shopService.approveOrder(order_id, admin_id);
    
    // Return approval result with SMS status
    res.json({
      message: result.message,
      inventory_updated: result.inventory_updated,
      items_processed: result.items_processed,
      sms_sent: result.sms_sent || false,
      sms_error: result.sms_error || null
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// New controller for admin to reject orders
exports.rejectOrder = async (req, res) => {
  try {
    const { order_id } = req.params;
    const { rejection_reason } = req.body;
    const admin_id = req.user && req.user.id;
    
    // Validate rejection reason
    if (!rejection_reason || rejection_reason.trim().length === 0) {
      return res.status(400).json({ error: 'Rejection reason is required' });
    }
    
    const result = await shopService.rejectOrder(order_id, admin_id, rejection_reason.trim());
    
    // Return rejection result with SMS status
    res.json({
      message: result.message,
      rejection_reason: result.rejection_reason,
      items_count: result.items_count,
      sms_sent: result.sms_sent || false,
      sms_error: result.sms_error || null
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.billsRepresentative = async (req, res) => {
  try {
    const sales_rep_id = req.user && req.user.id;
    const bills = await shopService.billsForRepresentative(sales_rep_id);
    res.json({ bills });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.recordPayment = async (req, res) => {
  try {
    const order_id = req.params.id;
    const sales_rep_id = req.user && req.user.id;
    const { amount, notes } = req.body;
    const result = await shopService.recordPayment({ order_id, sales_rep_id, amount, notes });
    
    // Return payment ID and SMS status
    res.json({ 
      message: 'Payment recorded successfully',
      payment_id: result.id,
      sms_sent: result.sms_sent || false,
      sms_error: result.sms_error || null,
      sms_skipped: result.sms_skipped || false
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.recordPaymentAsAdmin = async (req, res) => {
  try {
    const order_id = req.params.id;
    const admin_id = req.user && req.user.id;
    const { amount, notes } = req.body;
    const result = await shopService.recordPaymentAsAdmin({ order_id, admin_id, amount, notes });

    res.json({
      message: 'Collection recorded successfully',
      payment_id: result.id,
      sms_sent: result.sms_sent || false,
      sms_error: result.sms_error || null,
      sms_skipped: result.sms_skipped || false
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.recordReturn = async (req, res) => {
  try {
    const order_id = req.params.id;
    const sales_rep_id = req.user && req.user.id;
    const { items, amount, notes, idempotency_key, return_mode } = req.body;
    const result = await shopService.recordReturn({
      order_id,
      sales_rep_id,
      items,
      amount,
      notes,
      idempotency_key,
      return_mode,
    });
    
    res.json({ 
      message: 'Return recorded successfully',
      return: result
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.resolveCustomerCredit = async (req, res) => {
  try {
    const order_id = req.params.id;
    const admin_id = req.user && req.user.id;
    const { resolution_type, amount, notes } = req.body;
    const resolution = await shopService.resolveCustomerCredit({
      order_id,
      admin_id,
      resolution_type,
      amount,
      notes,
    });
    res.json({ message: 'Customer credit resolved successfully', resolution });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.createOutOfDate = async (req, res) => {
  try {
    const { order_id } = req.params;
    const admin_id = req.user && req.user.id;
    const { items, notes, credit_amount } = req.body;

    const result = await shopService.createOutOfDate({ order_id, admin_id, notes, items, credit_amount });
    res.json({ out_of_date: result });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.getOrderOutOfDateHistory = async (req, res) => {
  try {
    const { order_id } = req.params;
    const history = await shopService.getOrderOutOfDateHistory(order_id);
    res.json({ history });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.listOrderLogs = async (req, res) => {
  try {
    const logs = await shopService.listOrderLogs();
    res.json({ logs });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.listPaymentLogs = async (req, res) => {
  try {
    const logs = await shopService.listPaymentLogs();
    res.json({ logs });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.getSalesRepresentativesWithStats = async (req, res) => {
  try {
    const representatives = await shopService.getSalesRepresentativesWithStats();
    res.json({ representatives });
  } catch (error) {
    console.error('getSalesRepresentativesWithStats error:', error);
    // In production keep the original behavior; during development always return 500 and include stack
    const status = (process.env.NODE_ENV === 'production')
      ? (error && (error.code || error.sqlState) ? 500 : 400)
      : 500;
    const payload = { error: error.message };
    if (process.env.NODE_ENV !== 'production' && error && error.stack) payload.stack = error.stack;
    res.status(status).json(payload);
  }
};

// New controller for getting pending orders count
exports.getPendingOrdersCount = async (req, res) => {
  try {
    const sales_rep_id = req.user && req.user.id;
    const count = await shopService.getPendingOrdersCount(sales_rep_id);
    res.json({ pending_count: count });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// New controller for getting pending orders
exports.getPendingOrders = async (req, res) => {
  try {
    const sales_rep_id = req.user && req.user.id;
    const orders = await shopService.getPendingOrders(sales_rep_id);
    res.json({ orders });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// New controller for getting order details
exports.getOrderDetails = async (req, res) => {
  try {
    const { order_id } = req.params;
    const orderDetails = await shopService.getOrderDetails(order_id);
    res.json({ order: orderDetails });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// New controller for getting order payments
exports.getOrderPayments = async (req, res) => {
  try {
    const { order_id } = req.params;
    const payments = await shopService.getOrderPayments(order_id);
    res.json({ payments });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.deleteOrderAsAdmin = async (req, res) => {
  try {
    const { order_id } = req.params;
    const admin_id = req.user && req.user.id;
    const deletion = await shopService.deleteOrderAsAdmin({ order_id, admin_id });
    res.json({
      message: 'Order and all related records deleted successfully',
      deletion,
    });
  } catch (error) {
    res.status(error.statusCode || 400).json({ error: error.message });
  }
};

// New controller for sales representatives to get their order details
exports.getOrderDetailsForSalesRep = async (req, res) => {
  try {
    const { order_id } = req.params;
    const sales_rep_id = req.user && req.user.id;
    
    // Get order details and verify it belongs to this sales representative
    const orderDetails = await shopService.getOrderDetails(order_id);
    
    if (!orderDetails) {
      return res.status(404).json({ error: 'Order not found' });
    }
    
    // Check if the order belongs to this sales representative
    const order = await shopService.getOrderById(order_id);
    if (!order || order.sales_rep_id !== sales_rep_id) {
      return res.status(403).json({ error: 'Access denied - Order does not belong to you' });
    }

    if (orderDetails.is_legacy && orderDetails.items.length === 0 && orderDetails.outstanding >= 1) {
      const wholeAmount = Math.floor(orderDetails.outstanding);
      orderDetails.items = [{
        order_item_id: `${shopService.LEGACY_AMOUNT_RETURN_ITEM_PREFIX}${order_id}`,
        product_id: 'legacy-return-amount',
        name: 'Return Amount (LKR)',
        product_name: 'Return Amount (LKR)',
        quantity: wholeAmount,
        remaining_qty: wholeAmount,
        unit_price: 1,
        total: wholeAmount,
      }];
    }
    
    res.json({ order: orderDetails });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// Sales representative can edit their pending orders
exports.updatePendingOrderForSalesRep = async (req, res) => {
  try {
    const { order_id } = req.params;
    const sales_rep_id = req.user && req.user.id;
    const { notes, items } = req.body;

    const updatedOrder = await shopService.updatePendingOrderForSalesRep({
      order_id,
      sales_rep_id,
      notes,
      items
    });

    res.json({ order: updatedOrder });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// Admin can edit orders (including approved)
exports.updateOrderAsAdmin = async (req, res) => {
  try {
    const { order_id } = req.params;
    const admin_id = req.user && req.user.id;
    const { notes, items, invoice_number } = req.body;

    const updatedOrder = await shopService.updateOrderAsAdmin({
      order_id,
      admin_id,
      notes,
      items,
      invoice_number
    });

    res.json({ order: updatedOrder });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.listSalesQuantityLogs = async (req, res) => {
  try {
    const logs = await productService.listSalesQuantityLogs();
    res.json({ logs });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.getInventoryStats = async (req, res) => {
  try {
    const stats = await productService.getInventoryStats();
    res.json({ stats });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// New controller for getting detailed shop information
exports.getShopDetails = async (req, res) => {
  try {
    const { shop_id } = req.params;
    
    if (!shop_id) {
      return res.status(400).json({ error: 'Shop ID is required' });
    }
    
    console.log('Getting shop details for shop_id:', shop_id);
    const shopDetails = await shopService.getShopDetails(shop_id);
    console.log('Shop details retrieved successfully');
    
    res.json({ shop: shopDetails });
  } catch (error) {
    console.error('Error in getShopDetails:', error);
    res.status(400).json({ error: error.message });
  }
};

// New controller for sending order notification via SMS
exports.sendOrderSMS = async (req, res) => {
  try {
    const { order_id } = req.params;
    const sales_rep_id = req.user && req.user.id;
    console.log('sendOrderSMS hit', { order_id, sales_rep_id });
    
    // Get order details with shop and items
    const orderDetails = await shopService.getOrderDetails(order_id);
    if (!orderDetails) {
      console.log('sendOrderSMS order not found', { order_id });
      return res.status(404).json({ error: 'Order not found' });
    }
    console.log('sendOrderSMS order loaded', {
      order_id,
      orderSalesRepId: orderDetails.sales_rep_id,
      shopPhone: orderDetails.shop?.phone || null,
    });
    
    // Verify the order belongs to this sales rep
    if (req.user.role === 'representative' && orderDetails.sales_rep_id !== sales_rep_id) {
      console.log('sendOrderSMS access denied', {
        order_id,
        orderSalesRepId: orderDetails.sales_rep_id,
        sales_rep_id,
      });
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Check if shop has phone number
    if (!orderDetails.shop.phone) {
      console.log('sendOrderSMS missing shop phone', { order_id });
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const result = await messagingService.sendSMS(
      orderDetails.shop.phone,
      messagingService.formatOrderMessage(orderDetails, orderDetails.shop, orderDetails.items, 'sms')
    );
    
    res.json(result);
  } catch (error) {
    console.error('SMS sending error:', error);
    res.status(400).json({ error: error.message });
  }
};

// New controller for sending order notification via WhatsApp
exports.sendOrderWhatsApp = async (req, res) => {
  try {
    const { order_id } = req.params;
    const sales_rep_id = req.user && req.user.id;
    
    // Get order details with shop and items
    const orderDetails = await shopService.getOrderDetails(order_id);
    if (!orderDetails) {
      return res.status(404).json({ error: 'Order not found' });
    }
    
    // Verify the order belongs to this sales rep
    if (req.user.role === 'representative' && orderDetails.sales_rep_id !== sales_rep_id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Check if shop has phone number
    if (!orderDetails.shop.phone) {
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const result = await messagingService.sendWhatsApp(
      orderDetails.shop.phone,
      messagingService.formatOrderMessage(orderDetails, orderDetails.shop, orderDetails.items, 'whatsapp')
    );
    
    res.json(result);
  } catch (error) {
    console.error('WhatsApp sending error:', error);
    res.status(400).json({ error: error.message });
  }
};

// New controller for sending order notification via both channels
exports.sendOrderNotification = async (req, res) => {
  try {
    const { order_id } = req.params;
    const { channels = ['sms', 'whatsapp'] } = req.body;
    const sales_rep_id = req.user && req.user.id;
    
    // Get order details with shop and items
    const orderDetails = await shopService.getOrderDetails(order_id);
    if (!orderDetails) {
      return res.status(404).json({ error: 'Order not found' });
    }
    
    // Verify the order belongs to this sales rep
    if (req.user.role === 'representative' && orderDetails.sales_rep_id !== sales_rep_id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Check if shop has phone number
    if (!orderDetails.shop.phone) {
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const results = await messagingService.sendOrderNotification(
      orderDetails,
      orderDetails.shop,
      orderDetails.items,
      channels
    );
    
    res.json(results);
  } catch (error) {
    console.error('Notification sending error:', error);
    res.status(400).json({ error: error.message });
  }
}; 

// New controller for sending payment notification via SMS
exports.sendPaymentSMS = async (req, res) => {
  try {
    const { payment_id } = req.params;
    const sales_rep_id = req.user && req.user.id;
    console.log('sendPaymentSMS hit', { payment_id, sales_rep_id });
    
    // Get payment details with order and shop
    const paymentDetails = await shopService.getPaymentDetails(payment_id);
    if (!paymentDetails) {
      console.log('sendPaymentSMS payment not found', { payment_id });
      return res.status(404).json({ error: 'Payment not found' });
    }
    console.log('sendPaymentSMS payment loaded', {
      payment_id,
      paymentSalesRepId: paymentDetails.sales_rep?.id || paymentDetails.sales_rep_id || null,
      shopPhone: paymentDetails.shop?.phone || null,
    });
    
    // Verify the payment belongs to this sales rep
    if (paymentDetails.sales_rep_id !== sales_rep_id) {
      console.log('sendPaymentSMS access denied', {
        payment_id,
        paymentSalesRepId: paymentDetails.sales_rep_id,
        sales_rep_id,
      });
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Check if shop has phone number
    if (!paymentDetails.shop.phone) {
      console.log('sendPaymentSMS missing shop phone', { payment_id });
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const result = await messagingService.sendSMS(
      paymentDetails.shop.phone,
      messagingService.formatPaymentMessage(
        paymentDetails.payment, 
        paymentDetails.order, 
        paymentDetails.shop, 
        paymentDetails.remainingBillsCount, 
        'sms'
      )
    );
    
    res.json(result);
  } catch (error) {
    console.error('Payment SMS sending error:', error);
    res.status(400).json({ error: error.message });
  }
};

// New controller for sending payment notification via WhatsApp
exports.sendPaymentWhatsApp = async (req, res) => {
  try {
    const { payment_id } = req.params;
    const sales_rep_id = req.user && req.user.id;
    
    // Get payment details with order and shop
    const paymentDetails = await shopService.getPaymentDetails(payment_id);
    if (!paymentDetails) {
      return res.status(404).json({ error: 'Payment not found' });
    }
    
    // Verify the payment belongs to this sales rep
    if (paymentDetails.sales_rep_id !== sales_rep_id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Check if shop has phone number
    if (!paymentDetails.shop.phone) {
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const result = await messagingService.sendWhatsApp(
      paymentDetails.shop.phone,
      messagingService.formatPaymentMessage(
        paymentDetails.payment, 
        paymentDetails.order, 
        paymentDetails.shop, 
        paymentDetails.remainingBillsCount, 
        'whatsapp'
      )
    );
    
    res.json(result);
  } catch (error) {
    console.error('Payment WhatsApp sending error:', error);
    res.status(400).json({ error: error.message });
  }
};

// New controller for sending payment notification via both channels
exports.sendPaymentNotification = async (req, res) => {
  try {
    const { payment_id } = req.params;
    const { channels = ['sms', 'whatsapp'] } = req.body;
    const sales_rep_id = req.user && req.user.id;
    
    // Get payment details with order and shop
    const paymentDetails = await shopService.getPaymentDetails(payment_id);
    if (!paymentDetails) {
      return res.status(404).json({ error: 'Payment not found' });
    }
    
    // Verify the payment belongs to this sales rep
    if (paymentDetails.sales_rep_id !== sales_rep_id) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Check if shop has phone number
    if (!paymentDetails.shop.phone) {
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const result = await messagingService.sendPaymentNotification(
      paymentDetails.payment,
      paymentDetails.order,
      paymentDetails.shop,
      paymentDetails.remainingBillsCount,
      channels
    );
    
    res.json(result);
  } catch (error) {
    console.error('Payment notification sending error:', error);
    res.status(400).json({ error: error.message });
  }
}; 

// New controller for sending order approval notification via SMS
exports.sendOrderApprovalSMS = async (req, res) => {
  try {
    const { order_id } = req.params;
    const admin_id = req.user && req.user.id;
    
    // Get order details with shop and items
    const orderDetails = await shopService.getOrderDetails(order_id);
    if (!orderDetails) {
      return res.status(404).json({ error: 'Order not found' });
    }
    
    // Check if shop has phone number
    if (!orderDetails.shop.phone) {
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const result = await messagingService.sendSMS(
      orderDetails.shop.phone,
      messagingService.formatOrderApprovalMessage(orderDetails, orderDetails.shop, orderDetails.items, 'sms')
    );
    
    res.json(result);
  } catch (error) {
    console.error('Order approval SMS sending error:', error);
    res.status(400).json({ error: error.message });
  }
};

// New controller for sending order approval notification via WhatsApp
exports.sendOrderApprovalWhatsApp = async (req, res) => {
  try {
    const { order_id } = req.params;
    const admin_id = req.user && req.user.id;
    
    // Get order details with shop and items
    const orderDetails = await shopService.getOrderDetails(order_id);
    if (!orderDetails) {
      return res.status(404).json({ error: 'Order not found' });
    }
    
    // Check if shop has phone number
    if (!orderDetails.shop.phone) {
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const result = await messagingService.sendWhatsApp(
      orderDetails.shop.phone,
      messagingService.formatOrderApprovalMessage(orderDetails, orderDetails.shop, orderDetails.items, 'whatsapp')
    );
    
    res.json(result);
  } catch (error) {
    console.error('Order approval WhatsApp sending error:', error);
    res.status(400).json({ error: error.message });
  }
};

// New controller for sending order approval notification via both channels
exports.sendOrderApprovalNotification = async (req, res) => {
  try {
    const { order_id } = req.params;
    const { channels = ['sms', 'whatsapp'] } = req.body;
    const admin_id = req.user && req.user.id;
    
    // Get order details with shop and items
    const orderDetails = await shopService.getOrderDetails(order_id);
    if (!orderDetails) {
      return res.status(404).json({ error: 'Order not found' });
    }
    
    // Check if shop has phone number
    if (!orderDetails.shop.phone) {
      return res.status(400).json({ 
        error: 'Shop phone number not available. Please update shop details with a valid phone number.' 
      });
    }
    
    const result = await messagingService.sendOrderApprovalNotification(
      orderDetails,
      orderDetails.shop,
      orderDetails.items,
      channels
    );
    
    res.json(result);
  } catch (error) {
    console.error('Order approval notification sending error:', error);
    res.status(400).json({ error: error.message });
  }
}; 

// New controller for getting representative collections
exports.getRepresentativeCollections = async (req, res) => {
  try {
    const sales_rep_id = req.user && req.user.id;
    const collections = await shopService.getRepresentativeCollections(sales_rep_id);
    res.json({ collections });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// New controller for getting representative collection statistics
exports.getRepresentativeCollectionStats = async (req, res) => {
  try {
    const sales_rep_id = req.user && req.user.id;
    const stats = await shopService.getRepresentativeCollectionStats(sales_rep_id);
    res.json({ stats });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.recordPurchase = async (req, res) => {
  try {
    const { items, unit_cost, supplier, notes } = req.body;
    const user_id = req.user && req.user.id;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items array is required' });
    }

    for (const item of items) {
      if (!item.product_id || !Number.isInteger(item.qty) || item.qty <= 0) {
        return res.status(400).json({ error: 'Each item must have product_id and a positive integer qty' });
      }
    }

    await productService.recordPurchase({ items, unit_cost, supplier, notes, user_id });
    res.json({ message: 'Purchase recorded successfully' });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.listPurchaseLogs = async (req, res) => {
  try {
    const logs = await productService.listPurchaseLogs();
    res.json({ logs });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.recordExpiry = async (req, res) => {
  try {
    const { items, reason, batch_number, notes } = req.body;
    const user_id = req.user && req.user.id;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items array is required' });
    }

    for (const item of items) {
      if (!item.product_id || !Number.isInteger(item.qty) || item.qty <= 0) {
        return res.status(400).json({ error: 'Each item must have product_id and a positive integer qty' });
      }
    }

    await productService.recordExpiry({ items, reason, batch_number, notes, user_id });
    res.json({ message: 'Expiry recorded successfully' });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.listExpiryLogs = async (req, res) => {
  try {
    const logs = await productService.listExpiryLogs();
    res.json({ logs });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};


exports.getAdminCollections = async (req, res) => {
  try {
    const { start_date, end_date, sales_rep_id, shop_id } = req.query;
    const collections = await productService.getAdminCollections({
      start_date: start_date || null,
      end_date: end_date || null,
      sales_rep_id: sales_rep_id || null,
      shop_id: shop_id || null,
    });
    res.json({ collections });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

exports.setCollectionReviewed = async (req, res) => {
  try {
    const { payment_id } = req.params;
    const admin_id = req.user && req.user.id;
    const reviewed = req.body && req.body.reviewed;
    const collection = await productService.setCollectionReviewed({ payment_id, admin_id, reviewed });
    res.json({
      message: reviewed ? 'Collection marked as reviewed' : 'Collection marked as unreviewed',
      collection,
    });
  } catch (error) {
    res.status(error.statusCode || 400).json({ error: error.message });
  }
};

exports.updateCollectionAsAdmin = async (req, res) => {
  try {
    const { payment_id } = req.params;
    const admin_id = req.user && req.user.id;
    const { amount, notes, payment_date } = req.body || {};
    const collection = await productService.updateCollectionAsAdmin({
      payment_id,
      admin_id,
      amount,
      notes,
      payment_date,
    });
    res.json({ message: 'Collection updated successfully', collection });
  } catch (error) {
    res.status(error.statusCode || 400).json({ error: error.message });
  }
};

exports.deleteCollectionAsAdmin = async (req, res) => {
  try {
    const { payment_id } = req.params;
    const admin_id = req.user && req.user.id;
    const deleted = await productService.deleteCollectionAsAdmin({ payment_id, admin_id });
    res.json({ message: 'Collection deleted successfully', deleted });
  } catch (error) {
    res.status(error.statusCode || 400).json({ error: error.message });
  }
};
