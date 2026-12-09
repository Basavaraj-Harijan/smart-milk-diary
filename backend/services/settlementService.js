const mysql = require('mysql2/promise');

async function generateWeeklySettlement(pool, { customerId, weekStart, weekEnd, customDeduction = null, skipDeduction = false, adjustments = 0, userId }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [existing] = await conn.query(
      `SELECT id FROM weekly_settlements WHERE customer_id = ? AND week_start_date = ? AND week_end_date = ?`,
      [customerId, weekStart, weekEnd]
    );
    if (existing.length > 0) {
      throw new Error(`Weekly settlement already exists for ${weekStart} to ${weekEnd}.`);
    }

    const [milkRows] = await conn.query(
      `SELECT COALESCE(SUM(total_qty), 0) AS totalQty, COALESCE(SUM(total_amount), 0) AS totalAmount
       FROM milk_entries
       WHERE customer_id = ? AND entry_date BETWEEN ? AND ? AND weekly_settlement_id IS NULL`,
      [customerId, weekStart, weekEnd]
    );
    const totalMilkQty = Number(milkRows[0].totalQty);
    const totalMilkAmount = Number(milkRows[0].totalAmount);

    const [loanRows] = await conn.query(
      `SELECT * FROM loan_accounts WHERE customer_id = ? FOR UPDATE`,
      [customerId]
    );
    const loan = loanRows[0] || {
      outstanding_balance: 0,
      scheduled_deduction_amount: 0,
      repayment_mode: 'NO_LOAN',
      loan_status: 'NO_LOAN'
    };

    const prevLoanBalance = Number(loan.outstanding_balance);
    let scheduledDeduction = 0;

    if (!skipDeduction && loan.loan_status === 'ACTIVE' && prevLoanBalance > 0) {
      scheduledDeduction = customDeduction !== null
        ? Number(customDeduction)
        : Number(loan.scheduled_deduction_amount);
    }

    const maxDeductible = Math.max(0, totalMilkAmount + Number(adjustments));
    const actualLoanDeduction = Math.min(scheduledDeduction, prevLoanBalance, maxDeductible);

    const netPayable = Number((totalMilkAmount - actualLoanDeduction + Number(adjustments)).toFixed(2));
    const remainingLoanBalance = Number((prevLoanBalance - actualLoanDeduction).toFixed(2));
    const settlementCode = `SET-${Date.now()}`;

    const [res] = await conn.query(
      `INSERT INTO weekly_settlements
       (settlement_code, customer_id, week_start_date, week_end_date, total_milk_qty, total_milk_amount,
        previous_loan_balance, scheduled_loan_deduction, actual_loan_deduction, approved_adjustments,
        net_payable, remaining_loan_balance, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
      [
        settlementCode, customerId, weekStart, weekEnd, totalMilkQty, totalMilkAmount,
        prevLoanBalance, scheduledDeduction, actualLoanDeduction, adjustments,
        netPayable, remainingLoanBalance
      ]
    );

    const settlementId = res.insertId;

    await conn.query(
      `UPDATE milk_entries SET weekly_settlement_id = ?
       WHERE customer_id = ? AND entry_date BETWEEN ? AND ? AND weekly_settlement_id IS NULL`,
      [settlementId, customerId, weekStart, weekEnd]
    );

    await conn.commit();
    return { settlementId, settlementCode, totalMilkQty, totalMilkAmount, prevLoanBalance, actualLoanDeduction, netPayable, remainingLoanBalance };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function approveWeeklySettlement(pool, { settlementId, adminUserId }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(`SELECT * FROM weekly_settlements WHERE id = ? FOR UPDATE`, [settlementId]);
    if (!rows.length) throw new Error('Settlement not found.');
    const st = rows[0];
    if (st.status !== 'PENDING') throw new Error(`Settlement is already ${st.status}.`);

    if (Number(st.actual_loan_deduction) > 0) {
      const newStatus = Number(st.remaining_loan_balance) === 0 ? 'CLOSED' : 'ACTIVE';

      await conn.query(
        `UPDATE loan_accounts
         SET total_repaid = total_repaid + ?,
             outstanding_balance = ?,
             loan_status = ?
         WHERE customer_id = ?`,
        [st.actual_loan_deduction, st.remaining_loan_balance, newStatus, st.customer_id]
      );

      await conn.query(
        `INSERT INTO loan_deductions
         (customer_id, weekly_settlement_id, deduction_date, scheduled_amount, deducted_amount, balance_before, balance_after)
         VALUES (?, ?, CURDATE(), ?, ?, ?, ?)`,
        [st.customer_id, settlementId, st.scheduled_loan_deduction, st.actual_loan_deduction, st.previous_loan_balance, st.remaining_loan_balance]
      );

      await conn.query(
        `INSERT INTO loan_transactions
         (customer_id, txn_date, txn_type, description, debit_amount, credit_amount, balance_after, reference_id, created_by)
         VALUES (?, CURDATE(), 'WEEKLY_DEDUCTION', ?, 0.00, ?, ?, ?, ?)`,
        [
          st.customer_id,
          `Weekly Settlement Deduction (${st.week_start_date} to ${st.week_end_date})`,
          st.actual_loan_deduction,
          st.remaining_loan_balance,
          st.settlement_code,
          adminUserId
        ]
      );

      if (newStatus === 'CLOSED') {
        await conn.query(
          `INSERT INTO loan_transactions
           (customer_id, txn_date, txn_type, description, debit_amount, credit_amount, balance_after, reference_id, created_by)
           VALUES (?, CURDATE(), 'LOAN_CLOSED', 'Full loan repaid and closed automatically', 0.00, 0.00, 0.00, ?, ?)`,
          [st.customer_id, st.settlement_code, adminUserId]
        );
      }
    }

    await conn.query(
      `UPDATE weekly_settlements SET status = 'APPROVED', approved_by = ?, approved_at = NOW() WHERE id = ?`,
      [adminUserId, settlementId]
    );

    await conn.query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, new_values)
       VALUES (?, 'APPROVE_SETTLEMENT', 'weekly_settlements', ?, ?)`,
      [adminUserId, String(settlementId), JSON.stringify({ actual_loan_deduction: st.actual_loan_deduction, net_payable: st.net_payable })]
    );

    await conn.commit();
    return { success: true, settlementCode: st.settlement_code };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { generateWeeklySettlement, approveWeeklySettlement };
