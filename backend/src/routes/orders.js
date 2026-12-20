const express = require('express');
const router = express.Router();
const db = require('../db');
const { verifyToken, requireOwner, requireUser } = require('../middleware/auth');
const { getTodayString, isValidDateString, roundCurrency, parsePositiveInt } = require('../utils/helpers');

async function getPriceForDate(dateStr) {
  const priceRecord = await db.prepare('SELECT price_per_tray FROM daily_prices WHERE date = ?').get(dateStr);
  if (priceRecord) {
    return priceRecord.price_per_tray;
  }
  // Fallback to most recent price
  const latest = await db.prepare('SELECT price_per_tray FROM daily_prices ORDER BY date DESC LIMIT 1').get();
  return latest ? latest.price_per_tray : 200.0;
}

// POST /api/orders (Customer creates order)
router.post('/', verifyToken, async (req, res, next) => {
  try {
    const body = req.body || {};
    let userId = req.user.id;
    if (req.user.role === 'owner' && body.user_id !== undefined && body.user_id !== null && body.user_id !== '') {
      const parsedUserId = parsePositiveInt(body.user_id);
      if (!parsedUserId) {
        return res.status(400).json({ error: 'Invalid customer ID' });
      }
      const targetUser = await db.prepare("SELECT id FROM users WHERE id = ? AND role = 'user'").get(parsedUserId);
      if (!targetUser) {
        return res.status(404).json({ error: 'Customer not found' });
      }
      userId = parsedUserId;
    }

    const { trays, delivery_date, payment_mode = 'cash', notes = '' } = body;

    const numTrays = parsePositiveInt(trays);
    if (!numTrays) {
      return res.status(400).json({ error: 'Please enter a valid number of trays (minimum 1)' });
    }

    if (!['cash', 'credit'].includes(payment_mode)) {
      return res.status(400).json({ error: 'Invalid payment mode. Allowed: cash, credit' });
    }

    const today = getTodayString();
    let targetDeliveryDate = today;
    if (delivery_date !== undefined && delivery_date !== null && delivery_date !== '') {
      if (typeof delivery_date !== 'string' || !isValidDateString(delivery_date)) {
        return res.status(400).json({ error: 'Invalid delivery date format. Expected YYYY-MM-DD' });
      }
      targetDeliveryDate = delivery_date.trim();
    }

    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
    const pricePerTray = await getPriceForDate(today);
    const totalAmount = roundCurrency(numTrays * pricePerTray);

    const chosenPaymentMode = payment_mode;
    const paymentStatus = 'pending';
    const orderStatus = 'pending';
    const createdBy = req.user.role === 'owner' ? 'owner' : 'user';

    const orderStmt = db.prepare(`
      INSERT INTO orders (
        user_id, order_date, delivery_date, trays, price_per_tray,
        total_amount, payment_mode, payment_status, order_status, notes, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = await orderStmt.run(
      userId,
      today,
      targetDeliveryDate,
      numTrays,
      pricePerTray,
      totalAmount,
      chosenPaymentMode,
      paymentStatus,
      orderStatus,
      cleanNotes,
      createdBy
    );

    const orderId = result.lastInsertRowid;

    // If payment_mode is credit, add to credit_ledger
    if (chosenPaymentMode === 'credit') {
      await db.prepare(`
        INSERT INTO credit_ledger (user_id, order_id, amount, type, notes, date)
        VALUES (?, ?, ?, 'credit_added', ?, ?)
      `).run(userId, orderId, totalAmount, `Credit for Order #${orderId} (${numTrays} trays)`, today);
    }

    const createdOrder = await db.prepare(`
      SELECT o.*, u.name as customer_name, u.phone as customer_phone
      FROM orders o
      JOIN users u ON o.user_id = u.id
      WHERE o.id = ?
    `).get(orderId);

    return res.status(201).json({
      message: 'Order placed successfully!',
      order: createdOrder
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/orders/fast-entry (Owner rapid order & payment flow)
router.post('/fast-entry', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const { user_id, trays, payment_mode, notes = '', delivery_date } = req.body || {};

    const numUserId = parsePositiveInt(user_id);
    if (!numUserId) {
      return res.status(400).json({ error: 'Customer is required' });
    }

    const customer = await db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'user'").get(numUserId);
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const numTrays = parsePositiveInt(trays);
    if (!numTrays) {
      return res.status(400).json({ error: 'Please enter a valid number of trays' });
    }

    if (!payment_mode || !['cash', 'credit'].includes(payment_mode)) {
      return res.status(400).json({ error: 'Please select payment mode: Cash on Delivery or Credit' });
    }

    const today = getTodayString();
    let targetDeliveryDate = today;
    if (delivery_date !== undefined && delivery_date !== null && delivery_date !== '') {
      if (typeof delivery_date !== 'string' || !isValidDateString(delivery_date)) {
        return res.status(400).json({ error: 'Invalid delivery date format. Expected YYYY-MM-DD' });
      }
      targetDeliveryDate = delivery_date.trim();
    }

    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
    const pricePerTray = await getPriceForDate(today);
    const totalAmount = roundCurrency(numTrays * pricePerTray);

    const isCash = payment_mode === 'cash';
    const paymentStatus = isCash ? 'paid' : 'pending';
    const orderStatus = 'delivered'; // Owner counter order is considered fulfilled immediately or confirmed

    const orderStmt = db.prepare(`
      INSERT INTO orders (
        user_id, order_date, delivery_date, trays, price_per_tray,
        total_amount, payment_mode, payment_status, order_status, notes, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = await orderStmt.run(
      numUserId,
      today,
      targetDeliveryDate,
      numTrays,
      pricePerTray,
      totalAmount,
      payment_mode,
      paymentStatus,
      orderStatus,
      cleanNotes || (isCash ? 'Counter sale - Cash received' : 'Counter sale - Added to credit'),
      'owner'
    );

    const orderId = result.lastInsertRowid;

    if (!isCash) {
      // Credit selected: automatically add to user's outstanding credit balance
      await db.prepare(`
        INSERT INTO credit_ledger (user_id, order_id, amount, type, notes, date)
        VALUES (?, ?, ?, 'credit_added', ?, ?)
      `).run(numUserId, orderId, totalAmount, `Credit Order #${orderId} (${numTrays} trays @ ₹${pricePerTray})`, today);
    }

    const order = await db.prepare(`
      SELECT o.*, u.name as customer_name, u.phone as customer_phone
      FROM orders o
      JOIN users u ON o.user_id = u.id
      WHERE o.id = ?
    `).get(orderId);

    // Calculate updated credit balance for this customer
    const balanceRow = await db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'credit_added' THEN amount WHEN type = 'credit_settled' THEN -amount ELSE 0 END), 0) as balance
      FROM credit_ledger WHERE user_id = ?
    `).get(numUserId);

    return res.status(201).json({
      message: isCash
        ? `Order #${orderId} recorded: ₹${totalAmount.toFixed(2)} Cash Received`
        : `Order #${orderId} recorded: ₹${totalAmount.toFixed(2)} Added to ${order.customer_name}'s Credit`,
      order,
      customerBalance: balanceRow ? roundCurrency(balanceRow.balance) : 0
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/today (Owner only)
router.get('/today', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const today = getTodayString();

    const orders = await db.prepare(`
      SELECT o.*, u.name as customer_name, u.phone as customer_phone, u.address as customer_address
      FROM orders o
      JOIN users u ON o.user_id = u.id
      WHERE o.order_date = ?
      ORDER BY o.id DESC
    `).all(today);

    const totalTraysToday = orders.reduce((sum, o) => sum + (o.order_status !== 'cancelled' ? o.trays : 0), 0);
    const totalAmountToday = roundCurrency(
      orders.reduce((sum, o) => sum + (o.order_status !== 'cancelled' ? Number(o.total_amount) : 0), 0)
    );

    return res.json({
      date: today,
      totalTraysToday,
      totalAmountToday,
      totalOrdersToday: orders.length,
      orders
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/my-orders (Customer orders)
router.get('/my-orders', verifyToken, requireUser, async (req, res, next) => {
  try {
    const userId = req.user.id;

    const orders = await db.prepare(`
      SELECT * FROM orders
      WHERE user_id = ?
      ORDER BY id DESC
    `).all(userId);

    return res.json({ orders });
  } catch (err) {
    next(err);
  }
});

// GET /api/orders/active (Customer active order)
router.get('/active', verifyToken, requireUser, async (req, res, next) => {
  try {
    const userId = req.user.id;

    // Active is any order with status pending, confirmed, or out_for_delivery
    const activeOrder = await db.prepare(`
      SELECT * FROM orders
      WHERE user_id = ? AND order_status IN ('pending', 'confirmed', 'out_for_delivery')
      ORDER BY id DESC LIMIT 1
    `).get(userId);

    // If no pending order, fetch latest delivered order for quick reference
    const latestOrder = activeOrder || await db.prepare(`
      SELECT * FROM orders
      WHERE user_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(userId);

    return res.json({
      activeOrder: activeOrder || null,
      latestOrder: latestOrder || null
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/orders/:id/status (Owner updates order status)
router.patch('/:id/status', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      return res.status(400).json({ error: 'Invalid order ID' });
    }
    const { status } = req.body || {};

    const validStatuses = ['pending', 'confirmed', 'out_for_delivery', 'delivered', 'cancelled'];
    if (typeof status !== 'string' || !validStatuses.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed: ${validStatuses.join(', ')}` });
    }

    const existing = await db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!existing) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // No-op if status hasn't changed
    if (existing.order_status === status) {
      const current = await db.prepare(`
        SELECT o.*, u.name as customer_name, u.phone as customer_phone
        FROM orders o
        JOIN users u ON o.user_id = u.id
        WHERE o.id = ?
      `).get(orderId);
      return res.json({
        message: `Order #${orderId} is already ${status}`,
        order: current
      });
    }

    let updatePaymentStatus = existing.payment_status;
    const today = getTodayString();

    // If order is cancelled and was unpaid credit, reverse credit in ledger
    if (status === 'cancelled' && existing.order_status !== 'cancelled') {
      if (existing.payment_mode === 'credit' && existing.payment_status === 'pending') {
        await db.prepare(`
          INSERT INTO credit_ledger (user_id, order_id, amount, type, notes, date)
          VALUES (?, ?, ?, 'credit_settled', ?, ?)
        `).run(
          existing.user_id,
          existing.id,
          existing.total_amount,
          `Order #${existing.id} Cancelled - Credit Reversed`,
          today
        );
      }
      if (existing.payment_mode === 'cash' && existing.payment_status === 'paid') {
        updatePaymentStatus = 'pending';
      }
    }

    // If a previously cancelled unpaid credit order is reopened, re-apply credit in ledger
    if (existing.order_status === 'cancelled' && status !== 'cancelled') {
      if (existing.payment_mode === 'credit' && existing.payment_status === 'pending') {
        await db.prepare(`
          INSERT INTO credit_ledger (user_id, order_id, amount, type, notes, date)
          VALUES (?, ?, ?, 'credit_added', ?, ?)
        `).run(
          existing.user_id,
          existing.id,
          existing.total_amount,
          `Order #${existing.id} Reopened - Credit Re-applied`,
          today
        );
      }
    }

    // If order was cash on delivery and is now delivered, mark it paid
    if (status === 'delivered' && existing.payment_mode === 'cash' && updatePaymentStatus === 'pending') {
      updatePaymentStatus = 'paid';
    }

    await db.prepare(`
      UPDATE orders
      SET order_status = ?, payment_status = ?
      WHERE id = ?
    `).run(status, updatePaymentStatus, orderId);

    const updated = await db.prepare(`
      SELECT o.*, u.name as customer_name, u.phone as customer_phone
      FROM orders o
      JOIN users u ON o.user_id = u.id
      WHERE o.id = ?
    `).get(orderId);

    return res.json({
      message: `Order #${orderId} status changed to ${status}`,
      order: updated
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/orders/:id/payment (Owner changes payment mode or records cash collection)
router.patch('/:id/payment', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      return res.status(400).json({ error: 'Invalid order ID' });
    }
    const { payment_mode, payment_status } = req.body || {};

    if (payment_mode !== undefined && !['cash', 'credit'].includes(payment_mode)) {
      return res.status(400).json({ error: 'Invalid payment_mode. Allowed: cash, credit' });
    }
    if (payment_status !== undefined && !['paid', 'pending'].includes(payment_status)) {
      return res.status(400).json({ error: 'Invalid payment_status. Allowed: paid, pending' });
    }

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.order_status === 'cancelled') {
      return res.status(400).json({ error: 'Cannot update payment for a cancelled order' });
    }

    const today = getTodayString();
    const newMode = payment_mode || order.payment_mode;
    let newStatus = payment_status || order.payment_status;

    // If transitioning from credit to cash:
    if (order.payment_mode === 'credit' && newMode === 'cash') {
      if (order.payment_status === 'pending') {
        // Reverse pending credit from ledger (order_id set so analytics excludes it from cash settlements)
        await db.prepare(`
          INSERT INTO credit_ledger (user_id, order_id, amount, type, notes, date)
          VALUES (?, ?, ?, 'credit_settled', ?, ?)
        `).run(order.user_id, order.id, order.total_amount, `Order #${order.id} Switched to Cash on Delivery`, today);
      }
      if (payment_status === undefined && order.order_status === 'delivered') {
        newStatus = 'paid';
      }
    } else if (order.payment_mode === 'cash' && newMode === 'credit') {
      // Add to credit ledger and keep payment_status pending until settled
      await db.prepare(`
        INSERT INTO credit_ledger (user_id, order_id, amount, type, notes, date)
        VALUES (?, ?, ?, 'credit_added', ?, ?)
      `).run(order.user_id, order.id, order.total_amount, `Order #${order.id} Switched to Credit Account`, today);
      newStatus = 'pending';
    }

    await db.prepare(`
      UPDATE orders
      SET payment_mode = ?, payment_status = ?
      WHERE id = ?
    `).run(newMode, newStatus, orderId);

    const updated = await db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    return res.json({ message: 'Order payment updated successfully', order: updated });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
