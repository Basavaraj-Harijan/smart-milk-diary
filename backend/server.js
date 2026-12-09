require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');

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

// Helper: Resolve approved rate from Admin Fat Rate Chart & validate Fat %
async function resolveApprovedFatRate(conn, milkType, fatPercent) {
  if (fatPercent === null || fatPercent === undefined || fatPercent === '' || Number.isNaN(Number(fatPercent))) {
    throw new Error(`Missing Fat % for ${milkType} milk.`);
  }
  const fat = Number(fatPercent);
  if (fat < 1.0 || fat > 12.0) {
    throw new Error(`Invalid Fat % (${fat}%). Allowed range is 1.0% to 12.0%.`);
  }
  const [rows] = await conn.query(
    `SELECT id, rate_per_litre FROM fat_rate_chart
     WHERE milk_type = ? AND is_active = TRUE AND ? BETWEEN min_fat AND max_fat
     ORDER BY min_fat DESC LIMIT 1`,
    [milkType, fat]
  );
  if (!rows.length) {
    throw new Error(`Unapproved Fat % (${fat}%) for ${milkType}. No matching slab in Fat Rate Chart.`);
  }
  return Number(rows[0].rate_per_litre);
}

// Health check
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'smart_milk_diary' });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

// ==========================================
// 1. ADMIN FAT RATE CHART ENDPOINTS
// ==========================================
app.get('/api/fat-rates', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT id, milk_type, min_fat, max_fat, rate_per_litre, updated_at
       FROM fat_rate_chart WHERE is_active = TRUE
       ORDER BY milk_type ASC, min_fat ASC`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/fat-rates', async (req, res) => {
  try {
    const { milk_type, min_fat, max_fat, rate_per_litre, updated_by } = req.body;
    const minF = Number(min_fat);
    const maxF = Number(max_fat);
    const rate = Number(rate_per_litre);

    if (!milk_type || Number.isNaN(minF) || Number.isNaN(maxF) || Number.isNaN(rate) || minF < 1 || maxF > 12 || minF > maxF || rate <= 0) {
      return res.status(400).json({ error: 'Invalid milk type, Fat % range (1.0–12.0%), or rate.' });
    }

    const [overlap] = await pool.query(
      `SELECT id FROM fat_rate_chart
       WHERE milk_type = ? AND is_active = TRUE AND NOT (? < min_fat OR ? > max_fat)`,
      [milk_type, maxF, minF]
    );
    if (overlap.length > 0) {
      return res.status(409).json({ error: `Fat range ${minF}%–${maxF}% overlaps an existing ${milk_type} slab.` });
    }

    const [result] = await pool.query(
      `INSERT INTO fat_rate_chart (milk_type, min_fat, max_fat, rate_per_litre, updated_by)
       VALUES (?, ?, ?, ?, ?)`,
      [milk_type, minF, maxF, rate, updated_by || null]
    );
    res.status(201).json({ id: result.insertId, message: 'Fat rate slab added.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/fat-rates/:id', async (req, res) => {
  try {
    const slabId = Number(req.params.id);
    const { milk_type, min_fat, max_fat, rate_per_litre, updated_by } = req.body;
    const minF = Number(min_fat);
    const maxF = Number(max_fat);
    const rate = Number(rate_per_litre);

    if (Number.isNaN(minF) || Number.isNaN(maxF) || Number.isNaN(rate) || minF < 1 || maxF > 12 || minF > maxF || rate <= 0) {
      return res.status(400).json({ error: 'Invalid Fat % range or rate.' });
    }

    const [overlap] = await pool.query(
      `SELECT id FROM fat_rate_chart
       WHERE milk_type = ? AND is_active = TRUE AND id <> ? AND NOT (? < min_fat OR ? > max_fat)`,
      [milk_type, slabId, maxF, minF]
    );
    if (overlap.length > 0) {
      return res.status(409).json({ error: `Fat range ${minF}%–${maxF}% overlaps an existing ${milk_type} slab.` });
    }

    await pool.query(
      `UPDATE fat_rate_chart
       SET milk_type = ?, min_fat = ?, max_fat = ?, rate_per_litre = ?, updated_by = ?
       WHERE id = ?`,
      [milk_type, minF, maxF, rate, updated_by || null, slabId]
    );
    res.json({ message: 'Fat rate updated. Historical milk entries retain their original locked rates.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/fat-rates/:id', async (req, res) => {
  try {
    await pool.query(`UPDATE fat_rate_chart SET is_active = FALSE WHERE id = ?`, [req.params.id]);
    res.json({ message: 'Fat rate slab removed.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 2. CUSTOMERS & 360° FAT / RATE / LOAN HISTORY
// ==========================================
app.get('/api/customers', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT c.*, COALESCE(l.outstanding_balance, 0) AS outstanding_balance,
              COALESCE(l.scheduled_deduction_amount, 0) AS weekly_deduction,
              COALESCE(l.loan_status, 'NO_LOAN') AS loan_status
       FROM customers c
       LEFT JOIN loan_accounts l ON l.customer_id = c.id
       ORDER BY c.id ASC`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/customers', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { name, mobile, village_address, milk_type, default_daily_qty, delivery_shift } = req.body;
    if (!name || !mobile || !village_address) {
      return res.status(400).json({ error: 'Name, mobile, and village address are required.' });
    }
    const [[{ cnt }]] = await conn.query(`SELECT COUNT(*) AS cnt FROM customers`);
    const customerCode = `CUST-${String(cnt + 1).padStart(3, '0')}`;

    const [result] = await conn.query(
      `INSERT INTO customers (customer_code, name, mobile, village_address, registration_date, milk_type, default_daily_qty, delivery_shift, custom_milk_rate)
       VALUES (?, ?, ?, ?, CURDATE(), ?, ?, ?, 0.00)`,
      [customerCode, name, mobile, village_address, milk_type || 'BUFFALO', default_daily_qty || 1.0, delivery_shift || 'BOTH']
    );

    await conn.query(`INSERT INTO loan_accounts (customer_id) VALUES (?)`, [result.insertId]);
    await conn.commit();
    res.status(201).json({ id: result.insertId, customer_code: customerCode });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

app.get('/api/customers/:id/history', async (req, res) => {
  try {
    const customerId = req.params.id;
    const [[customer]] = await pool.query(`SELECT * FROM customers WHERE id = ?`, [customerId]);
    if (!customer) return res.status(404).json({ error: 'Customer not found.' });

    const [milkEntries] = await pool.query(
      `SELECT id, entry_date, morning_qty, morning_fat, morning_rate, morning_amount,
              evening_qty, evening_fat, evening_rate, evening_amount, total_qty, total_amount
       FROM milk_entries WHERE customer_id = ? ORDER BY entry_date DESC`,
      [customerId]
    );
    const [[loanAccount]] = await pool.query(`SELECT * FROM loan_accounts WHERE customer_id = ?`, [customerId]);
    const [loanTransactions] = await pool.query(
      `SELECT * FROM loan_transactions WHERE customer_id = ? ORDER BY txn_date DESC, id DESC`,
      [customerId]
    );
    const [settlements] = await pool.query(
      `SELECT * FROM weekly_settlements WHERE customer_id = ? ORDER BY week_start_date DESC`,
      [customerId]
    );
    const [payments] = await pool.query(
      `SELECT * FROM payments WHERE customer_id = ? ORDER BY payment_date DESC`,
      [customerId]
    );

    res.json({ customer, milkEntries, loanAccount, loanTransactions, settlements, payments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 3. DAILY MILK ENTRY (AUTOMATIC FAT-BASED RATE & VALIDATION)
// ==========================================
app.get('/api/milk-entries', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT m.*, c.customer_code, c.name AS customer_name, c.milk_type
       FROM milk_entries m
       JOIN customers c ON c.id = m.customer_id
       ORDER BY m.entry_date DESC, m.id DESC`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/milk-entries', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { entry_date, customer_id, morning_qty, morning_fat, evening_qty, evening_fat, remarks, recorded_by } = req.body;
    const mQty = Number(morning_qty || 0);
    const eQty = Number(evening_qty || 0);

    if (!entry_date || !customer_id) {
      return res.status(400).json({ error: 'Entry date and customer are required.' });
    }
    if (mQty < 0 || eQty < 0 || (mQty === 0 && eQty === 0)) {
      return res.status(400).json({ error: 'Enter Morning or Evening quantity greater than 0 L.' });
    }

    const [[customer]] = await conn.query(`SELECT milk_type FROM customers WHERE id = ?`, [customer_id]);
    if (!customer) return res.status(404).json({ error: 'Customer not found.' });

    const mRate = mQty > 0 ? await resolveApprovedFatRate(conn, customer.milk_type, morning_fat) : 0;
    const eRate = eQty > 0 ? await resolveApprovedFatRate(conn, customer.milk_type, evening_fat) : 0;
    const totalAmount = Number((mQty * mRate + eQty * eRate).toFixed(2));
    const avgRate = Number((totalAmount / (mQty + eQty)).toFixed(2));

    const [result] = await conn.query(
      `INSERT INTO milk_entries
       (entry_date, customer_id, morning_qty, morning_fat, morning_rate, evening_qty, evening_fat, evening_rate, applied_rate, remarks, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry_date,
        customer_id,
        mQty,
        mQty > 0 ? Number(morning_fat) : null,
        mRate,
        eQty,
        eQty > 0 ? Number(evening_fat) : null,
        eRate,
        avgRate,
        remarks || null,
        recorded_by || 1
      ]
    );

    res.status(201).json({ id: result.insertId, morning_rate: mRate, evening_rate: eRate, total_amount: totalAmount });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Milk entry already exists for this customer on this date.' });
    }
    res.status(400).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// ==========================================
// 4. ADVANCES & LOAN PASSBOOK
// ==========================================
app.post('/api/advances', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { customer_id, advance_date, amount, reason, weekly_deduction_amount, recorded_by } = req.body;
    const amt = Number(amount);
    const wkDed = Number(weekly_deduction_amount || 0);
    if (amt <= 0) return res.status(400).json({ error: 'Advance amount must be greater than 0.' });

    const advCode = `ADV-${Date.now()}`;
    await conn.query(
      `INSERT INTO advances (advance_code, customer_id, advance_date, amount, reason, repayment_type, weekly_deduction_amount, recorded_by)
       VALUES (?, ?, ?, ?, ?, 'WEEKLY_FIXED', ?, ?)`,
      [advCode, customer_id, advance_date, amt, reason || 'Advance', wkDed, recorded_by || 1]
    );

    await conn.query(
      `UPDATE loan_accounts
       SET total_advance_given = total_advance_given + ?,
           outstanding_balance = outstanding_balance + ?,
           scheduled_deduction_amount = ?,
           loan_status = 'ACTIVE'
       WHERE customer_id = ?`,
      [amt, amt, wkDed, customer_id]
    );

    const [[acc]] = await conn.query(`SELECT outstanding_balance FROM loan_accounts WHERE customer_id = ?`, [customer_id]);
    await conn.query(
      `INSERT INTO loan_transactions (customer_id, txn_date, txn_type, description, debit_amount, credit_amount, balance_after, reference_id, created_by)
       VALUES (?, ?, 'ADVANCE_GIVEN', ?, ?, 0, ?, ?, ?)`,
      [customer_id, advance_date, `Advance Given (${reason || 'Advance'})`, amt, acc.outstanding_balance, advCode, recorded_by || 1]
    );

    await conn.commit();
    res.status(201).json({ advance_code: advCode, outstanding_balance: acc.outstanding_balance });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// ==========================================
// 5. WEEKLY SETTLEMENTS & AUTO LOAN DEDUCTION
// ==========================================
app.post('/api/settlements/calculate', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { week_start_date, week_end_date } = req.body;
    const [customers] = await conn.query(`SELECT id FROM customers WHERE status = 'ACTIVE'`);
    const created = [];

    for (const c of customers) {
      const [entries] = await conn.query(
        `SELECT * FROM milk_entries
         WHERE customer_id = ? AND entry_date BETWEEN ? AND ? AND weekly_settlement_id IS NULL`,
        [c.id, week_start_date, week_end_date]
      );
      if (!entries.length) continue;

      let totalQty = 0;
      let totalMilkAmount = 0;
      let weightedFat = 0;
      for (const e of entries) {
        const mQ = Number(e.morning_qty);
        const eQ = Number(e.evening_qty);
        totalQty += mQ + eQ;
        totalMilkAmount += Number(e.total_amount);
        if (mQ > 0 && e.morning_fat) weightedFat += mQ * Number(e.morning_fat);
        if (eQ > 0 && e.evening_fat) weightedFat += eQ * Number(e.evening_fat);
      }
      const avgFat = totalQty > 0 ? Number((weightedFat / totalQty).toFixed(2)) : 0;

      const [[loan]] = await conn.query(`SELECT * FROM loan_accounts WHERE customer_id = ?`, [c.id]);
      const prevLoan = loan ? Number(loan.outstanding_balance) : 0;
      const schedDed = loan && loan.loan_status === 'ACTIVE' ? Number(loan.scheduled_deduction_amount) : 0;
      const actualDed = Math.min(schedDed, prevLoan, totalMilkAmount);
      const netPayable = Number((totalMilkAmount - actualDed).toFixed(2));
      const remLoan = Number((prevLoan - actualDed).toFixed(2));
      const code = `SET-${Date.now()}-${c.id}`;

      const [resSettle] = await conn.query(
        `INSERT INTO weekly_settlements
         (settlement_code, customer_id, week_start_date, week_end_date, total_milk_qty, avg_fat, total_milk_amount,
          previous_loan_balance, scheduled_loan_deduction, actual_loan_deduction, net_payable, remaining_loan_balance, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
        [code, c.id, week_start_date, week_end_date, totalQty, avgFat, totalMilkAmount, prevLoan, schedDed, actualDed, netPayable, remLoan]
      );

      await conn.query(
        `UPDATE milk_entries SET weekly_settlement_id = ?
         WHERE customer_id = ? AND entry_date BETWEEN ? AND ? AND weekly_settlement_id IS NULL`,
        [resSettle.insertId, c.id, week_start_date, week_end_date]
      );
      created.push(resSettle.insertId);
    }

    await conn.commit();
    res.json({ created_count: created.length, settlement_ids: created });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Smart Milk Diary API running on port ${PORT}`);
});