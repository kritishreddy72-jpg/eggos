const express = require('express');
const router = express.Router();
const db = require('../db');
const { verifyToken, requireOwner } = require('../middleware/auth');
const { getTodayString, isValidDateString, roundCurrency } = require('../utils/helpers');

// GET /api/prices/today (Public / authenticated users can check today's price)
router.get('/today', async (req, res, next) => {
  try {
    const today = getTodayString();
    const priceRecord = await db.prepare('SELECT * FROM daily_prices WHERE date = ?').get(today);
    
    if (!priceRecord) {
      // If not set for today, check the most recent price as fallback reference
      const latestRecord = await db.prepare('SELECT * FROM daily_prices ORDER BY date DESC LIMIT 1').get();
      return res.json({
        date: today,
        isSetForToday: false,
        price: latestRecord ? latestRecord.price_per_tray : null,
        message: 'Price has not been set yet for today'
      });
    }

    return res.json({
      date: today,
      isSetForToday: true,
      price: priceRecord.price_per_tray,
      updatedAt: priceRecord.updated_at
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/prices/by-date/:date
router.get('/by-date/:date', async (req, res, next) => {
  try {
    const date = typeof req.params.date === 'string' ? req.params.date.trim() : '';
    if (!isValidDateString(date)) {
      return res.status(400).json({ error: 'Invalid date format. Expected YYYY-MM-DD' });
    }
    const priceRecord = await db.prepare('SELECT * FROM daily_prices WHERE date = ?').get(date);
    if (!priceRecord) {
      // Fallback to latest prior price
      const latestPrior = await db.prepare('SELECT * FROM daily_prices WHERE date <= ? ORDER BY date DESC LIMIT 1').get(date);
      return res.json({
        date,
        found: false,
        price: latestPrior ? latestPrior.price_per_tray : 200.0,
        fallback: true
      });
    }
    return res.json({
      date,
      found: true,
      price: priceRecord.price_per_tray
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/prices/history
router.get('/history', verifyToken, async (req, res, next) => {
  try {
    const history = await db.prepare('SELECT * FROM daily_prices ORDER BY date DESC LIMIT 60').all();
    return res.json({ history });
  } catch (err) {
    next(err);
  }
});

// POST /api/prices/today (Owner only)
router.post('/today', verifyToken, requireOwner, async (req, res, next) => {
  try {
    const { price, date } = req.body || {};
    let targetDate = getTodayString();
    if (date !== undefined && date !== null && date !== '') {
      if (typeof date !== 'string' || !isValidDateString(date)) {
        return res.status(400).json({ error: 'Invalid date format. Expected YYYY-MM-DD' });
      }
      targetDate = date.trim();
    }

    const numPrice = parseFloat(price);
    if (!Number.isFinite(numPrice) || numPrice <= 0) {
      return res.status(400).json({ error: 'Valid positive price per tray is required (e.g., 200.00)' });
    }
    const roundedPrice = roundCurrency(numPrice);

    const upsertStmt = db.prepare(`
      INSERT INTO daily_prices (date, price_per_tray, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(date) DO UPDATE SET
        price_per_tray = excluded.price_per_tray,
        updated_at = CURRENT_TIMESTAMP
    `);
    await upsertStmt.run(targetDate, roundedPrice);

    return res.json({
      message: `Egg tray price for ${targetDate} updated to ₹${roundedPrice.toFixed(2)}`,
      date: targetDate,
      price_per_tray: roundedPrice
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
