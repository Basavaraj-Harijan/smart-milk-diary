require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const { generateWeeklySettlement, approveWeeklySettlement } = require('./services/settlementService');

const app = express();
app.use(cors());
app.use(express.json());

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'smart_milk_diary',
  waitForConnections: true,
  connectionLimit: 10
});

// Quick Search Customers by ID, Name, Mobile, or Village
app.get('/api/customers/search', async (req, res) => {
  try {
    const q = `%${(req.query.q || '').trim()}%`;
    const [rows] = await pool.query(
      `SELECT c.*, COALESCE(l.outstanding_balance, 0) AS loan_balance, COALESCE(l.scheduled_deduction_amount, 0) AS weekly_deduction
       FROM customers c
       LEFT JOIN loan_accounts l ON c.id = l.customer_id
       WHERE c.customer_code LIKE ? OR c.name LIKE ? OR c.mobile LIKE ? OR c.village_address LIKE ?
       ORDER BY c.name ASC LIMIT 25`,
      [q, q, q, q]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Complete Customer 360 Profile (Strictly Scoped by Unique Customer ID)
app.get('/api/customers/:id/profile', async (req, res) => {
  try {
    const customerId = Number(req.params.id);
    const { from, to } = req.query;

    const [custRows] = await pool.query(`SELECT * FROM customers WHERE id = ?`, [customerId]);
    if (!custRows.length) return res.status(404).json({ error: 'Customer not found' });

    let milkQuery = `SELECT * FROM milk_entries WHERE customer_id = ?`;
    const params = [customerId];
    if (from && to) {
      milkQuery += ` AND entry_date BETWEEN ? AND ?`;
      params.push(from, to);
    }
    milkQuery += ` ORDER BY entry_date DESC`;

    const [milkEntries] = await pool.query(milkQuery, params);
    const [loanAccount] = await pool.query(`SELECT * FROM loan_accounts WHERE customer_id = ?`, [customerId]);
    const [loanTransactions] = await pool.query(`SELECT * FROM loan_transactions WHERE customer_id = ? ORDER BY txn_date DESC, id DESC`, [customerId]);
    const [settlements] = await pool.query(`SELECT * FROM weekly_settlements WHERE customer_id = ? ORDER BY week_end_date DESC`, [customerId]);
    const [payments] = await pool.query(`SELECT * FROM payments WHERE customer_id = ? ORDER BY payment_date DESC`, [customerId]);

    res.json({
      customer: custRows[0],
      milkEntries,
      loanAccount: loanAccount[0] || null,
      loanTransactions,
      settlements,
      payments
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Record Daily Milk Entry
app.post('/api/milk-entries', async (req, res) => {
  try {
    const { entry_date, customer_id, morning_qty, evening_qty, applied_rate, remarks, recorded_by } = req.body;
    const [result] = await pool.query(
      `INSERT INTO milk_entries (entry_date, customer_id, morning_qty, evening_qty, applied_rate, remarks, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [entry_date, customer_id, morning_qty || 0, evening_qty || 0, applied_rate, remarks || null, recorded_by || 1]
    );
    res.status(201).json({ id: result.insertId, message: 'Daily milk entry saved' });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Milk entry already exists for this customer on this date.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Generate Weekly Settlement
app.post('/api/settlements/generate', async (req, res) => {
  try {
    const data = await generateWeeklySettlement(pool, req.body);
    res.status(201).json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Approve Weekly Settlement
app.post('/api/settlements/:id/approve', async (req, res) => {
  try {
    const data = await approveWeeklySettlement(pool, {
      settlementId: Number(req.params.id),
      adminUserId: req.body.adminUserId || 1
    });
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Smart Milk Diary API running on port ${PORT}`));
