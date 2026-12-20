const express = require('express');
const router = express.Router();
const db = require('../db');
const { verifyToken, requireOwner } = require('../middleware/auth');
const {
  getTodayString,
  getDateOffset,
  isValidDateString,
  formatDisplayDate,
  roundCurrency
} = require('../utils/helpers');

// GET /api/analytics/daily-summary?date=YYYY-MM-DD
router.get('/daily-summary', verifyToken, requireOwner, async (req, res, next) => {
  try {
    let targetDate = getTodayString();
    if (req.query.date !== undefined && req.query.date !== '') {
      if (typeof req.query.date !== 'string' || !isValidDateString(req.query.date)) {
        return res.status(400).json({ error: 'Invalid date format. Expected YYYY-MM-DD' });
      }
      targetDate = req.query.date.trim();
    }

    // 1. Total trays sold on that date (non-cancelled)
    const traysRow = await db.prepare(`
      SELECT COALESCE(SUM(trays), 0) as total_trays,
             COUNT(*) as total_orders
      FROM orders
      WHERE order_date = ? AND order_status != 'cancelled'
    `).get(targetDate);

    // 2. Total Cash received on that date (from PAID cash orders + real credit settlements)
    const cashOrdersRow = await db.prepare(`
      SELECT COALESCE(SUM(total_amount), 0) as cash_from_orders
      FROM orders
      WHERE order_date = ? AND payment_mode = 'cash' AND payment_status = 'paid' AND order_status != 'cancelled'
    `).get(targetDate);

    // Cash received from direct credit settlements on that date (order_id IS NULL excludes cancellations/mode switches)
    const settlementsRow = await db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as cash_from_settlements
      FROM credit_ledger
      WHERE date = ? AND type = 'credit_settled' AND order_id IS NULL
    `).get(targetDate);

    const cashFromOrders = cashOrdersRow ? Number(cashOrdersRow.cash_from_orders) : 0;
    const cashFromSettlements = settlementsRow ? Number(settlementsRow.cash_from_settlements) : 0;
    const totalCashReceived = cashFromOrders + cashFromSettlements;

    // 3. Total new credit balance added on that date
    const creditAddedRow = await db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total_credit_added
      FROM credit_ledger
      WHERE date = ? AND type = 'credit_added'
    `).get(targetDate);

    // 4. Running total of all-time outstanding credit balance across all users
    const allTimeOutstandingRow = await db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'credit_added' THEN amount WHEN type = 'credit_settled' THEN -amount ELSE 0 END), 0) as total_outstanding
      FROM credit_ledger
    `).get();

    // 5. User breakdown for that date
    const userBreakdown = await db.prepare(`
      SELECT 
        u.id as user_id,
        u.name as user_name,
        u.phone as user_phone,
        u.address as user_address,
        COALESCE(SUM(CASE WHEN o.order_date = ? AND o.order_status != 'cancelled' THEN o.trays ELSE 0 END), 0) as trays_today,
        ROUND(COALESCE(SUM(CASE WHEN o.order_date = ? AND o.payment_mode = 'cash' AND o.payment_status = 'paid' AND o.order_status != 'cancelled' THEN o.total_amount ELSE 0 END), 0), 2) as cash_today,
        ROUND(COALESCE(SUM(CASE WHEN o.order_date = ? AND o.payment_mode = 'credit' AND o.order_status != 'cancelled' THEN o.total_amount ELSE 0 END), 0), 2) as credit_added_today,
        ROUND(COALESCE(
          (SELECT SUM(CASE WHEN cl.type = 'credit_added' THEN cl.amount WHEN cl.type = 'credit_settled' THEN -cl.amount ELSE 0 END)
           FROM credit_ledger cl WHERE cl.user_id = u.id),
          0
        ), 2) as running_credit_balance
      FROM users u
      LEFT JOIN orders o ON u.id = o.user_id
      WHERE u.role = 'user'
      GROUP BY u.id
      ORDER BY trays_today DESC, running_credit_balance DESC
    `).all(targetDate, targetDate, targetDate);

    // Price for that date
    const priceRecord = await db.prepare('SELECT price_per_tray FROM daily_prices WHERE date = ?').get(targetDate);

    return res.json({
      date: targetDate,
      pricePerTray: priceRecord ? priceRecord.price_per_tray : null,
      totalTraysSold: traysRow ? traysRow.total_trays : 0,
      totalOrdersCount: traysRow ? traysRow.total_orders : 0,
      totalCashReceived: roundCurrency(totalCashReceived),
      totalCashFromOrders: roundCurrency(cashFromOrders),
      totalCashFromSettlements: roundCurrency(cashFromSettlements),
      totalCreditAdded: roundCurrency(creditAddedRow ? creditAddedRow.total_credit_added : 0),
      allTimeOutstandingCredit: roundCurrency(allTimeOutstandingRow ? allTimeOutstandingRow.total_outstanding : 0),
      userBreakdown
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/analytics/trends?days=7
// Provides multi-day trend for charts (daily trays, cash vs credit)
router.get('/trends', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const parsedDays = parseInt(req.query.days, 10);
    const numDays = Number.isFinite(parsedDays) ? Math.max(1, Math.min(90, parsedDays)) : 7;

    // Generate date list
    const trends = [];
    for (let i = numDays - 1; i >= 0; i--) {
      const dateStr = getDateOffset(-i);

      const stats = await db.prepare(`
        SELECT 
          COALESCE(SUM(CASE WHEN order_status != 'cancelled' THEN trays ELSE 0 END), 0) as trays,
          COALESCE(SUM(CASE WHEN payment_mode = 'cash' AND order_status != 'cancelled' THEN total_amount ELSE 0 END), 0) as cash,
          COALESCE(SUM(CASE WHEN payment_mode = 'credit' AND order_status != 'cancelled' THEN total_amount ELSE 0 END), 0) as credit
        FROM orders
        WHERE order_date = ?
      `).get(dateStr);

      const priceRow = await db.prepare('SELECT price_per_tray FROM daily_prices WHERE date = ?').get(dateStr);

      const cash = stats ? roundCurrency(stats.cash) : 0;
      const credit = stats ? roundCurrency(stats.credit) : 0;

      trends.push({
        date: dateStr,
        displayDate: formatDisplayDate(dateStr),
        trays: stats ? stats.trays : 0,
        cash,
        credit,
        totalSales: roundCurrency(cash + credit),
        price: priceRow ? priceRow.price_per_tray : null
      });
    }

    return res.json({ trends });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
