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
  allowPublicKeyRetrieval: true,
  waitForConnections: true,
  connectionLimit: 10
});

function round2(val) {
  return Number(Number(val || 0).toFixed(2));
}

// Sync master loan_accounts summary from individual customer_loans rows
async function syncMasterLoanAccount(conn, customerId) {
  const [[agg]] = await conn.query(
    `SELECT
       COALESCE(SUM(principal_amount), 0) AS total_principal,
       COALESCE(SUM(repaid_amount), 0) AS total_repaid,
       COALESCE(SUM(remaining_balance), 0) AS total_balance,
       COALESCE(SUM(CASE WHEN status = 'ACTIVE' AND deduction_mode <> 'PERCENTAGE' THEN deduction_value ELSE 0 END), 0) AS active_fixed_sum,
       SUM(CASE WHEN status = 'ACTIVE' AND remaining_balance > 0 THEN 1 ELSE 0 END) AS active_count,
       COUNT(*) AS total_loans
     FROM customer_loans
     WHERE customer_id = ?`,
    [customerId]
  );

  const totalPrincipal = round2(agg.total_principal);
  const totalRepaid = round2(agg.total_repaid);
  const totalBalance = round2(agg.total_balance);
  const schedDed = round2(agg.active_fixed_sum);
  const loanStatus = Number(agg.total_loans) === 0 ? 'NO_LOAN' : (totalBalance > 0 ? 'ACTIVE' : 'CLOSED');

  await conn.query(
    `INSERT INTO loan_accounts
     (customer_id, total_advance_given, total_repaid, outstanding_balance, scheduled_deduction_amount, loan_status)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       total_advance_given = VALUES(total_advance_given),
       total_repaid = VALUES(total_repaid),
       outstanding_balance = VALUES(outstanding_balance),
       scheduled_deduction_amount = VALUES(scheduled_deduction_amount),
       loan_status = VALUES(loan_status)`,
    [customerId, totalPrincipal, totalRepaid, totalBalance, schedDed, loanStatus]
  );

  return totalBalance;
}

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
    `SELECT rate_per_litre FROM fat_rate_chart
     WHERE milk_type = ? AND is_active = TRUE AND ? BETWEEN min_fat AND max_fat
     ORDER BY min_fat DESC LIMIT 1`,
    [milkType, fat]
  );
  if (!rows.length) {
    throw new Error(`Unapproved Fat % (${fat}%) for ${milkType}. No matching slab in Fat Rate Chart.`);
  }
  return Number(rows[0].rate_per_litre);
}

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'smart_milk_diary' });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

// ==========================================
// 1. FAT RATE CHART CRUD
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
      [milk_type, minF, maxF, rate, updated_by || 1]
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
      [milk_type, minF, maxF, rate, updated_by || 1, slabId]
    );
    res.json({ message: 'Fat rate updated. Historical milk entries keep locked rates.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/fat-rates/:id', async (req, res) => {
  try {
    await pool.query(`UPDATE fat_rate_chart SET is_active = FALSE WHERE id = ?`, [req.params.id]);
    res.json({ message: 'Fat rate slab deactivated.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 2. CUSTOMERS & DAILY MILK ENTRIES
// ==========================================
app.get('/api/customers', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT c.*,
              COALESCE(SUM(l.principal_amount), 0) AS total_loan_principal,
              COALESCE(SUM(l.repaid_amount), 0) AS total_loan_repaid,
              COALESCE(SUM(l.remaining_balance), 0) AS outstanding_balance
       FROM customers c
       LEFT JOIN customer_loans l ON l.customer_id = c.id
       GROUP BY c.id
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
    const code = `CUST-${String(cnt + 1).padStart(3, '0')}`;

    const [result] = await conn.query(
      `INSERT INTO customers (customer_code, name, mobile, village_address, registration_date, milk_type, default_daily_qty, delivery_shift)
       VALUES (?, ?, ?, ?, CURDATE(), ?, ?, ?)`,
      [code, name, mobile, village_address, milk_type || 'BUFFALO', default_daily_qty || 1.0, delivery_shift || 'BOTH']
    );
    await conn.query(`INSERT INTO loan_accounts (customer_id) VALUES (?)`, [result.insertId]);
    await conn.commit();
    res.status(201).json({ id: result.insertId, customer_code: code });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

app.post('/api/milk-entries', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { entry_date, customer_id, morning_qty, morning_fat, evening_qty, evening_fat, remarks, recorded_by } = req.body;
    const mQty = Number(morning_qty || 0);
    const eQty = Number(evening_qty || 0);

    if (!entry_date || !customer_id) return res.status(400).json({ error: 'Entry date and customer are required.' });
    if (mQty < 0 || eQty < 0 || (mQty === 0 && eQty === 0)) {
      return res.status(400).json({ error: 'Enter Morning or Evening quantity greater than 0 L.' });
    }

    const [[customer]] = await conn.query(`SELECT milk_type FROM customers WHERE id = ?`, [customer_id]);
    if (!customer) return res.status(404).json({ error: 'Customer not found.' });

    const mRate = mQty > 0 ? await resolveApprovedFatRate(conn, customer.milk_type, morning_fat) : 0;
    const eRate = eQty > 0 ? await resolveApprovedFatRate(conn, customer.milk_type, evening_fat) : 0;
    const totalAmount = round2(mQty * mRate + eQty * eRate);
    const avgRate = round2(totalAmount / (mQty + eQty));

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
// 3. MULTI-LOAN REGISTRATION, STATUS CONTROL & REPAYMENT
// ==========================================
app.get('/api/loans', async (req, res) => {
  try {
    const { customer_id } = req.query;
    const sql = customer_id
      ? `SELECT l.*, c.name AS customer_name, c.customer_code
         FROM customer_loans l JOIN customers c ON c.id = l.customer_id
         WHERE l.customer_id = ? ORDER BY l.id DESC`
      : `SELECT l.*, c.name AS customer_name, c.customer_code
         FROM customer_loans l JOIN customers c ON c.id = l.customer_id
         ORDER BY l.id DESC`;
    const [rows] = await pool.query(sql, customer_id ? [customer_id] : []);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/loans', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { customer_id, loan_date, principal_amount, deduction_mode, deduction_value, reason, notes, recorded_by } = req.body;
    const principal = round2(principal_amount);
    const dedVal = round2(deduction_value || 0);
    const mode = ['FIXED', 'PERCENTAGE', 'CUSTOM'].includes(deduction_mode) ? deduction_mode : 'FIXED';

    if (!customer_id || !loan_date || principal <= 0) {
      return res.status(400).json({ error: 'Customer, loan date, and positive loan amount are required.' });
    }
    if (mode === 'PERCENTAGE' && (dedVal < 0 || dedVal > 100)) {
      return res.status(400).json({ error: 'Percentage deduction must be between 0% and 100%.' });
    }

    const loanCode = `LN-${Date.now().toString().slice(-6)}`;
    const [insLoan] = await conn.query(
      `INSERT INTO customer_loans
       (loan_code, customer_id, loan_date, principal_amount, repaid_amount, remaining_balance, deduction_mode, deduction_value, status, reason, notes, recorded_by)
       VALUES (?, ?, ?, ?, 0.00, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
      [loanCode, customer_id, loan_date, principal, principal, mode, dedVal, reason || 'Customer Loan', notes || null, recorded_by || 1]
    );

    const totalBal = await syncMasterLoanAccount(conn, customer_id);
    const ruleLabel = mode === 'PERCENTAGE' ? `${dedVal}% of milk` : `${mode} ₹${dedVal}/wk`;

    await conn.query(
      `INSERT INTO loan_transactions
       (customer_id, loan_id, txn_date, txn_type, description, debit_amount, credit_amount, balance_after, reference_id, created_by)
       VALUES (?, ?, ?, 'ADVANCE_GIVEN', ?, ?, 0.00, ?, ?, ?)`,
      [customer_id, insLoan.insertId, loan_date, `Loan Registered (${reason || 'Loan'} • ${ruleLabel})`, principal, totalBal, loanCode, recorded_by || 1]
    );

    await conn.commit();
    res.status(201).json({ id: insLoan.insertId, loan_code: loanCode, remaining_balance: principal, total_customer_balance: totalBal });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// Pause, Resume, Close or Update Deduction Rule on an Individual Loan
app.patch('/api/loans/:id', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const loanId = Number(req.params.id);
    const { status, deduction_mode, deduction_value } = req.body;

    const [[loan]] = await conn.query(`SELECT * FROM customer_loans WHERE id = ?`, [loanId]);
    if (!loan) return res.status(404).json({ error: 'Loan not found.' });

    const nextStatus = status && ['ACTIVE', 'PAUSED', 'CLOSED'].includes(status) ? status : loan.status;
    const nextMode = deduction_mode && ['FIXED', 'PERCENTAGE', 'CUSTOM'].includes(deduction_mode) ? deduction_mode : loan.deduction_mode;
    const nextVal = deduction_value !== undefined ? round2(deduction_value) : Number(loan.deduction_value);

    if (nextMode === 'PERCENTAGE' && (nextVal < 0 || nextVal > 100)) {
      return res.status(400).json({ error: 'Percentage deduction must be between 0% and 100%.' });
    }

    await conn.query(
      `UPDATE customer_loans
       SET status = ?, deduction_mode = ?, deduction_value = ?
       WHERE id = ?`,
      [nextStatus, nextMode, nextVal, loanId]
    );

    const totalBal = await syncMasterLoanAccount(conn, loan.customer_id);
    await conn.commit();
    res.json({ message: 'Loan updated.', loan_id: loanId, status: nextStatus, total_customer_balance: totalBal });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// Direct / Manual Loan Repayment
app.post('/api/loans/:id/repay', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const loanId = Number(req.params.id);
    const { amount, txn_date, remarks, created_by } = req.body;
    const reqAmt = round2(amount);

    const [[loan]] = await conn.query(`SELECT * FROM customer_loans WHERE id = ? FOR UPDATE`, [loanId]);
    if (!loan) return res.status(404).json({ error: 'Loan not found.' });
    if (reqAmt <= 0) return res.status(400).json({ error: 'Repayment amount must be greater than 0.' });
    if (Number(loan.remaining_balance) <= 0) return res.status(400).json({ error: 'Loan has zero remaining balance.' });

    const actualDed = round2(Math.min(reqAmt, Number(loan.remaining_balance)));
    const newRepaid = round2(Number(loan.repaid_amount) + actualDed);
    const newRem = round2(Number(loan.remaining_balance) - actualDed);
    const newStatus = newRem === 0 ? 'CLOSED' : loan.status;

    await conn.query(
      `UPDATE customer_loans SET repaid_amount = ?, remaining_balance = ?, status = ? WHERE id = ?`,
      [newRepaid, newRem, newStatus, loanId]
    );

    const totalBal = await syncMasterLoanAccount(conn, loan.customer_id);
    await conn.query(
      `INSERT INTO loan_transactions
       (customer_id, loan_id, txn_date, txn_type, description, debit_amount, credit_amount, balance_after, reference_id, created_by)
       VALUES (?, ?, ?, 'MANUAL_REPAYMENT', ?, 0.00, ?, ?, ?, ?)`,
      [loan.customer_id, loanId, txn_date || new Date().toISOString().slice(0, 10), remarks || `Direct Repayment [${loan.loan_code}]`, actualDed, totalBal, loan.loan_code, created_by || 1]
    );

    await conn.commit();
    res.json({ loan_id: loanId, deducted: actualDed, remaining_loan_balance: newRem, total_customer_balance: totalBal });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// ==========================================
// 4. WEEKLY SETTLEMENTS & AUTO LOAN RECOVERY (ANTI-DUPLICATE)
// ==========================================
app.post('/api/settlements/calculate', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { week_start_date, week_end_date } = req.body;
    const [customers] = await conn.query(`SELECT id FROM customers WHERE status = 'ACTIVE'`);
    const created = [];

    for (const c of customers) {
      // Prevent duplicate settlement for the same customer & week
      const [existing] = await conn.query(
        `SELECT id FROM weekly_settlements WHERE customer_id = ? AND week_start_date = ? AND week_end_date = ?`,
        [c.id, week_start_date, week_end_date]
      );
      if (existing.length > 0) continue;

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
        totalMilkAmount = round2(totalMilkAmount + Number(e.total_amount));
        if (mQ > 0 && e.morning_fat) weightedFat += mQ * Number(e.morning_fat);
        if (eQ > 0 && e.evening_fat) weightedFat += eQ * Number(e.evening_fat);
      }
      totalQty = round2(totalQty);
      const avgFat = totalQty > 0 ? round2(weightedFat / totalQty) : 0;

      // Only ACTIVE loans with balance > 0 are recovered
      const [activeLoans] = await conn.query(
        `SELECT * FROM customer_loans
         WHERE customer_id = ? AND status = 'ACTIVE' AND remaining_balance > 0
         ORDER BY id ASC`,
        [c.id]
      );

      const prevLoan = round2(activeLoans.reduce((sum, l) => sum + Number(l.remaining_balance), 0));
      let availableMilkPool = totalMilkAmount;
      let totalScheduled = 0;
      let totalActualDed = 0;
      const allocations = [];

      for (const ln of activeLoans) {
        const lnBal = Number(ln.remaining_balance);
        const lnVal = Number(ln.deduction_value);
        let desired = 0;
        if (ln.deduction_mode === 'FIXED' || ln.deduction_mode === 'CUSTOM') {
          desired = lnVal;
        } else if (ln.deduction_mode === 'PERCENTAGE') {
          desired = round2((totalMilkAmount * lnVal) / 100);
        }
        totalScheduled = round2(totalScheduled + desired);

        // Never deduct more than remaining loan or available milk payment
        const actual = round2(Math.min(desired, lnBal, availableMilkPool));
        availableMilkPool = round2(availableMilkPool - actual);
        totalActualDed = round2(totalActualDed + actual);
        if (actual > 0) allocations.push({ loan_id: ln.id, amount: actual });
      }

      const netPayable = round2(totalMilkAmount - totalActualDed);
      const remLoan = round2(prevLoan - totalActualDed);
      const code = `SET-${Date.now()}-${c.id}`;

      const [resSettle] = await conn.query(
        `INSERT INTO weekly_settlements
         (settlement_code, customer_id, week_start_date, week_end_date, total_milk_qty, avg_fat, total_milk_amount,
          previous_loan_balance, scheduled_loan_deduction, actual_loan_deduction, net_payable, remaining_loan_balance, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
        [code, c.id, week_start_date, week_end_date, totalQty, avgFat, totalMilkAmount, prevLoan, totalScheduled, totalActualDed, netPayable, remLoan]
      );

      for (const al of allocations) {
        await conn.query(
          `INSERT INTO settlement_loan_allocations (settlement_id, loan_id, deducted_amount)
           VALUES (?, ?, ?)`,
          [resSettle.insertId, al.loan_id, al.amount]
        );
      }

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

// Approve Weekly Settlement & Apply Loan Recovery Once (Idempotent)
app.post('/api/settlements/:id/approve', async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const settlementId = Number(req.params.id);

    const [[st]] = await conn.query(`SELECT * FROM weekly_settlements WHERE id = ? FOR UPDATE`, [settlementId]);
    if (!st) return res.status(404).json({ error: 'Settlement not found.' });
    if (st.status !== 'PENDING') {
      return res.status(409).json({ error: `Settlement ${st.settlement_code} is already ${st.status}. Duplicate deduction blocked.` });
    }

    const [allocs] = await conn.query(`SELECT * FROM settlement_loan_allocations WHERE settlement_id = ?`, [settlementId]);

    for (const al of allocs) {
      const [[ln]] = await conn.query(`SELECT * FROM customer_loans WHERE id = ? FOR UPDATE`, [al.loan_id]);
      if (!ln) continue;

      const ded = round2(Math.min(Number(al.deducted_amount), Number(ln.remaining_balance)));
      if (ded <= 0) continue;

      const newRepaid = round2(Number(ln.repaid_amount) + ded);
      const newRem = round2(Number(ln.remaining_balance) - ded);
      const nextLoanStatus = newRem === 0 ? 'CLOSED' : ln.status;

      await conn.query(
        `UPDATE customer_loans SET repaid_amount = ?, remaining_balance = ?, status = ? WHERE id = ?`,
        [newRepaid, newRem, nextLoanStatus, ln.id]
      );

      const totalCustomerBal = await syncMasterLoanAccount(conn, st.customer_id);

      await conn.query(
        `INSERT IGNORE INTO loan_deductions
         (customer_id, loan_id, weekly_settlement_id, deduction_date, scheduled_amount, deducted_amount, balance_before, balance_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [st.customer_id, ln.id, settlementId, st.week_end_date, al.deducted_amount, ded, Number(ln.remaining_balance), newRem]
      );

      await conn.query(
        `INSERT INTO loan_transactions
         (customer_id, loan_id, txn_date, txn_type, description, debit_amount, credit_amount, balance_after, reference_id, created_by)
         VALUES (?, ?, ?, 'WEEKLY_DEDUCTION', ?, 0.00, ?, ?, ?, ?)`,
        [
          st.customer_id,
          ln.id,
          st.week_end_date,
          `Weekly Recovery [${ln.loan_code}] (${st.week_start_date} to ${st.week_end_date})`,
          ded,
          totalCustomerBal,
          st.settlement_code,
          req.body.approved_by || 1
        ]
      );
    }

    // Separate record in customer payments for net milk payout
    if (Number(st.net_payable) > 0) {
      const payCode = `PAY-${Date.now()}-${st.customer_id}`;
      await conn.query(
        `INSERT INTO payments
         (payment_code, customer_id, payment_date, amount, payment_type, payment_method, weekly_settlement_id, remarks, recorded_by)
         VALUES (?, ?, ?, ?, 'WEEKLY_MILK_PAYMENT', ?, ?, ?, ?)`,
        [
          payCode,
          st.customer_id,
          st.week_end_date,
          st.net_payable,
          req.body.payment_method || 'UPI',
          settlementId,
          `Net weekly settlement (${st.week_start_date} to ${st.week_end_date})`,
          req.body.approved_by || 1
        ]
      );
    }

    await conn.query(
      `UPDATE weekly_settlements SET status = 'APPROVED', approved_by = ?, approved_at = NOW() WHERE id = ?`,
      [req.body.approved_by || 1, settlementId]
    );

    await conn.commit();
    res.json({ message: 'Weekly settlement approved and loan balances updated.', settlement_id: settlementId });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// ==========================================
// 5. WEEKLY & MONTHLY LOAN RECOVERY REPORTS
// ==========================================
app.get('/api/reports/loan-recovery', async (req, res) => {
  try {
    const [weeklyReport] = await pool.query(
      `SELECT week_start_date, week_end_date,
              COUNT(*) AS settlements_count,
              SUM(total_milk_amount) AS total_milk_paid,
              SUM(actual_loan_deduction) AS total_loan_recovered,
              SUM(net_payable) AS total_net_payable
       FROM weekly_settlements
       GROUP BY week_start_date, week_end_date
       ORDER BY week_start_date DESC`
    );

    const [monthlyReport] = await pool.query(
      `SELECT DATE_FORMAT(txn_date, '%Y-%m') AS month,
              SUM(debit_amount) AS loans_disbursed,
              SUM(credit_amount) AS loans_recovered
       FROM loan_transactions
       GROUP BY DATE_FORMAT(txn_date, '%Y-%m')
       ORDER BY month DESC`
    );

    const [customerBalances] = await pool.query(
      `SELECT c.id, c.customer_code, c.name,
              COALESCE(SUM(l.principal_amount), 0) AS original_loan,
              COALESCE(SUM(l.repaid_amount), 0) AS total_repaid,
              COALESCE(SUM(l.remaining_balance), 0) AS remaining_balance
       FROM customers c
       LEFT JOIN customer_loans l ON l.customer_id = c.id
       GROUP BY c.id, c.customer_code, c.name
       ORDER BY c.id ASC`
    );

    res.json({ weeklyReport, monthlyReport, customerBalances });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Smart Milk Diary Loan Recovery API running on port ${PORT}`);
});