const express = require('express');
const router = express.Router();
const db = require('../db');
const { verifyToken, requireOwner, requireUser } = require('../middleware/auth');
const { getTodayString, roundCurrency, parsePositiveInt } = require('../utils/helpers');

// GET /api/customers/my/balance (Customer views their own balance & breakdown)
router.get('/my/balance', verifyToken, requireUser, async (req, res, next) => {
  try {
    const userId = req.user.id;

    // Calculate net credit balance from credit_ledger
    const balanceRow = await db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'credit_added' THEN amount WHEN type = 'credit_settled' THEN -amount ELSE 0 END), 0) as balance
      FROM credit_ledger WHERE user_id = ?
    `).get(userId);

    const balance = balanceRow ? Math.max(0, roundCurrency(balanceRow.balance)) : 0;

    // Contributing unpaid orders (exclude cancelled orders)
    const unpaidOrders = await db.prepare(`
      SELECT id, order_date, delivery_date, trays, price_per_tray, total_amount, payment_mode, payment_status, order_status
      FROM orders
      WHERE user_id = ? AND payment_mode = 'credit' AND payment_status = 'pending' AND order_status != 'cancelled'
      ORDER BY id ASC
    `).all(userId);

    // Recent ledger entries
    const recentLedger = await db.prepare(`
      SELECT id, amount, type, notes, date, created_at
      FROM credit_ledger
      WHERE user_id = ?
      ORDER BY id DESC LIMIT 10
    `).all(userId);

    return res.json({
      outstandingBalance: balance,
      unpaidOrdersCount: unpaidOrders.length,
      unpaidOrders,
      recentLedger
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/customers (Owner views customer list with search & balances)
router.get('/', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const { search } = req.query;

    let query = `
      SELECT 
        u.id, u.name, u.phone, u.email, u.address, u.created_at,
        COUNT(DISTINCT CASE WHEN o.order_status != 'cancelled' THEN o.id END) as total_orders,
        COALESCE(SUM(CASE WHEN o.order_status != 'cancelled' THEN o.trays ELSE 0 END), 0) as total_trays,
        ROUND(COALESCE(SUM(CASE WHEN o.order_status != 'cancelled' THEN o.total_amount ELSE 0 END), 0), 2) as total_spent,
        ROUND(COALESCE(
          (SELECT SUM(CASE WHEN cl.type = 'credit_added' THEN cl.amount WHEN cl.type = 'credit_settled' THEN -cl.amount ELSE 0 END)
           FROM credit_ledger cl WHERE cl.user_id = u.id),
          0
        ), 2) as credit_balance,
        (SELECT COUNT(*) FROM orders WHERE user_id = u.id AND order_status IN ('pending', 'confirmed', 'out_for_delivery')) as active_orders_count
      FROM users u
      LEFT JOIN orders o ON u.id = o.user_id
      WHERE u.role = 'user'
    `;

    const params = [];
    if (search && search.trim()) {
      query += ` AND (u.name LIKE ? OR u.phone LIKE ? OR u.address LIKE ?)`;
      const pattern = `%${search.trim()}%`;
      params.push(pattern, pattern, pattern);
    }

    query += ` GROUP BY u.id ORDER BY credit_balance DESC, u.name ASC`;

    const customers = await db.prepare(query).all(...params);

    return res.json({ customers });
  } catch (err) {
    next(err);
  }
});

// GET /api/customers/:id (Owner views specific customer's full record)
router.get('/:id', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      return res.status(400).json({ error: 'Invalid customer ID' });
    }

    const user = await db.prepare(`
      SELECT id, name, phone, email, address, created_at
      FROM users WHERE id = ? AND role = 'user'
    `).get(id);

    if (!user) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    // Calculate balance
    const balanceRow = await db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'credit_added' THEN amount WHEN type = 'credit_settled' THEN -amount ELSE 0 END), 0) as balance
      FROM credit_ledger WHERE user_id = ?
    `).get(id);
    const creditBalance = balanceRow ? roundCurrency(balanceRow.balance) : 0;

    // Active/pending orders
    const activeOrders = await db.prepare(`
      SELECT * FROM orders
      WHERE user_id = ? AND order_status IN ('pending', 'confirmed', 'out_for_delivery')
      ORDER BY id DESC
    `).all(id);

    // Unpaid credit orders (exclude cancelled orders)
    const unpaidCreditOrders = await db.prepare(`
      SELECT * FROM orders
      WHERE user_id = ? AND payment_mode = 'credit' AND payment_status = 'pending' AND order_status != 'cancelled'
      ORDER BY id ASC
    `).all(id);

    // All past orders
    const orderHistory = await db.prepare(`
      SELECT * FROM orders
      WHERE user_id = ?
      ORDER BY id DESC
    `).all(id);

    // Credit ledger transactions
    const ledgerHistory = await db.prepare(`
      SELECT * FROM credit_ledger
      WHERE user_id = ?
      ORDER BY id DESC
    `).all(id);

    return res.json({
      customer: user,
      creditBalance,
      activeOrders,
      unpaidCreditOrders,
      orderHistory,
      ledgerHistory
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/customers/:id/settle-credit (Owner records payment towards credit balance)
router.post('/:id/settle-credit', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      return res.status(400).json({ error: 'Invalid customer ID' });
    }
    const { amount, notes = '' } = req.body || {};

    const rawAmount = parseFloat(amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      return res.status(400).json({ error: 'Please enter a valid positive payment amount' });
    }
    const numAmount = roundCurrency(rawAmount);

    const user = await db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'user'").get(id);
    if (!user) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const currentBalanceRow = await db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'credit_added' THEN amount WHEN type = 'credit_settled' THEN -amount ELSE 0 END), 0) as balance
      FROM credit_ledger WHERE user_id = ?
    `).get(id);
    const currentBalance = currentBalanceRow ? roundCurrency(currentBalanceRow.balance) : 0;

    if (currentBalance <= 0) {
      return res.status(400).json({ error: `${user.name} has no outstanding credit balance to settle` });
    }

    if (numAmount > currentBalance + 0.01) {
      return res.status(400).json({
        error: `Payment amount (₹${numAmount.toFixed(2)}) exceeds outstanding credit balance (₹${currentBalance.toFixed(2)})`
      });
    }

    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
    const today = getTodayString();

    // 1. Add credit_settled entry in ledger (order_id is NULL for real cash/UPI settlements)
    const ledgerStmt = db.prepare(`
      INSERT INTO credit_ledger (user_id, amount, type, notes, date)
      VALUES (?, ?, 'credit_settled', ?, ?)
    `);
    await ledgerStmt.run(
      id,
      numAmount,
      cleanNotes || `Payment received from ${user.name} towards credit balance`,
      today
    );

    // 2. Mark oldest non-cancelled pending credit orders as paid using integer paise math
    let remainingPaise = Math.round(numAmount * 100);
    const pendingOrders = await db.prepare(`
      SELECT id, total_amount FROM orders
      WHERE user_id = ? AND payment_mode = 'credit' AND payment_status = 'pending' AND order_status != 'cancelled'
      ORDER BY id ASC
    `).all(id);

    for (const order of pendingOrders) {
      const orderPaise = Math.round(Number(order.total_amount) * 100);
      if (remainingPaise >= orderPaise) {
        await db.prepare("UPDATE orders SET payment_status = 'paid' WHERE id = ?").run(order.id);
        remainingPaise -= orderPaise;
      } else {
        break;
      }
    }

    const balanceRow = await db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'credit_added' THEN amount WHEN type = 'credit_settled' THEN -amount ELSE 0 END), 0) as balance
      FROM credit_ledger WHERE user_id = ?
    `).get(id);

    return res.json({
      message: `Successfully received ₹${numAmount.toFixed(2)} from ${user.name}`,
      updatedBalance: balanceRow ? roundCurrency(balanceRow.balance) : 0
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
