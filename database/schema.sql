CREATE DATABASE IF NOT EXISTS smart_milk_diary CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE smart_milk_diary;

-- 1. Users (Admin, Employee, Customer Login)
CREATE TABLE users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  mobile VARCHAR(15) NOT NULL UNIQUE,
  email VARCHAR(150) NULL,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('ADMIN', 'EMPLOYEE', 'CUSTOMER') NOT NULL DEFAULT 'CUSTOMER',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 2. Customers
CREATE TABLE customers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  customer_code VARCHAR(20) NOT NULL UNIQUE,
  user_id INT NULL,
  name VARCHAR(120) NOT NULL,
  mobile VARCHAR(15) NOT NULL,
  village_address VARCHAR(255) NOT NULL,
  registration_date DATE NOT NULL,
  milk_type ENUM('COW', 'BUFFALO', 'MIXED') NOT NULL DEFAULT 'BUFFALO',
  default_daily_qty DECIMAL(6,2) NOT NULL DEFAULT 1.00,
  delivery_shift ENUM('MORNING', 'EVENING', 'BOTH') NOT NULL DEFAULT 'BOTH',
  custom_milk_rate DECIMAL(8,2) NOT NULL DEFAULT 0.00,
  status ENUM('ACTIVE', 'INACTIVE') NOT NULL DEFAULT 'ACTIVE',
  notes TEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  INDEX idx_customer_status (status),
  INDEX idx_customer_mobile (mobile)
);

-- 3. Employees
CREATE TABLE employees (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL UNIQUE,
  employee_code VARCHAR(20) NOT NULL UNIQUE,
  assigned_villages VARCHAR(255) NULL,
  can_edit_past_entries BOOLEAN NOT NULL DEFAULT FALSE,
  joined_date DATE NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 4. Admin-Configurable Fat-Based Rate Chart
CREATE TABLE fat_rate_chart (
  id INT AUTO_INCREMENT PRIMARY KEY,
  milk_type ENUM('COW', 'BUFFALO', 'MIXED') NOT NULL DEFAULT 'BUFFALO',
  min_fat DECIMAL(4,2) NOT NULL,
  max_fat DECIMAL(4,2) NOT NULL,
  rate_per_litre DECIMAL(8,2) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by INT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT chk_fat_range CHECK (min_fat >= 1.00 AND max_fat <= 12.00 AND min_fat <= max_fat),
  CONSTRAINT chk_fat_rate CHECK (rate_per_litre > 0),
  INDEX idx_fat_lookup (milk_type, is_active, min_fat, max_fat)
);

-- 5. Legacy / Custom Milk Rates
CREATE TABLE milk_rates (
  id INT AUTO_INCREMENT PRIMARY KEY,
  customer_id INT NULL,
  milk_type ENUM('COW', 'BUFFALO', 'MIXED') NOT NULL,
  rate_per_litre DECIMAL(8,2) NOT NULL,
  effective_from DATE NOT NULL,
  created_by INT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id)
);

-- 6. Daily Milk Entries (Separate Morning/Evening Fat % + Locked Historical Rates)
CREATE TABLE milk_entries (
  id INT AUTO_INCREMENT PRIMARY KEY,
  entry_date DATE NOT NULL,
  customer_id INT NOT NULL,
  morning_qty DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  morning_fat DECIMAL(4,2) NULL,
  morning_rate DECIMAL(8,2) NOT NULL DEFAULT 0.00,
  morning_amount DECIMAL(10,2) GENERATED ALWAYS AS (ROUND(morning_qty * morning_rate, 2)) STORED,
  evening_qty DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  evening_fat DECIMAL(4,2) NULL,
  evening_rate DECIMAL(8,2) NOT NULL DEFAULT 0.00,
  evening_amount DECIMAL(10,2) GENERATED ALWAYS AS (ROUND(evening_qty * evening_rate, 2)) STORED,
  total_qty DECIMAL(6,2) GENERATED ALWAYS AS (morning_qty + evening_qty) STORED,
  applied_rate DECIMAL(8,2) NOT NULL DEFAULT 0.00,
  total_amount DECIMAL(10,2) GENERATED ALWAYS AS (ROUND((morning_qty * morning_rate) + (evening_qty * evening_rate), 2)) STORED,
  is_holiday_zero BOOLEAN NOT NULL DEFAULT FALSE,
  remarks VARCHAR(255) NULL,
  weekly_settlement_id INT NULL,
  monthly_bill_id INT NULL,
  recorded_by INT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_customer_date (customer_id, entry_date),
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (recorded_by) REFERENCES users(id),
  INDEX idx_entry_date (entry_date),
  CONSTRAINT chk_morn_fat CHECK (morning_qty = 0 OR (morning_fat IS NOT NULL AND morning_rate > 0)),
  CONSTRAINT chk_eve_fat CHECK (evening_qty = 0 OR (evening_fat IS NOT NULL AND evening_rate > 0))
);

-- 7. Customer Loan Master Account
CREATE TABLE loan_accounts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  customer_id INT NOT NULL UNIQUE,
  total_advance_given DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  total_repaid DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  outstanding_balance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  repayment_mode ENUM('WEEKLY_FIXED', 'MONTHLY_FIXED', 'CUSTOM', 'MANUAL', 'PAUSED') NOT NULL DEFAULT 'WEEKLY_FIXED',
  scheduled_deduction_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  loan_status ENUM('ACTIVE', 'CLOSED', 'NO_LOAN') NOT NULL DEFAULT 'NO_LOAN',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (customer_id) REFERENCES customers(id)
);

-- 8. Advances
CREATE TABLE advances (
  id INT AUTO_INCREMENT PRIMARY KEY,
  advance_code VARCHAR(25) NOT NULL UNIQUE,
  customer_id INT NOT NULL,
  advance_date DATE NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  reason VARCHAR(255) NOT NULL,
  repayment_type ENUM('WEEKLY_FIXED', 'MONTHLY_FIXED', 'MANUAL', 'ONE_TIME') NOT NULL,
  weekly_deduction_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  notes TEXT NULL,
  recorded_by INT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (recorded_by) REFERENCES users(id)
);

-- 9. Loan Transactions
CREATE TABLE loan_transactions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  customer_id INT NOT NULL,
  txn_date DATE NOT NULL,
  txn_type ENUM('ADVANCE_GIVEN', 'WEEKLY_DEDUCTION', 'MANUAL_REPAYMENT', 'ADJUSTMENT', 'LOAN_CLOSED') NOT NULL,
  description VARCHAR(255) NOT NULL,
  debit_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  credit_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  balance_after DECIMAL(12,2) NOT NULL,
  reference_id VARCHAR(50) NULL,
  created_by INT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (created_by) REFERENCES users(id),
  INDEX idx_loan_txn_customer (customer_id, txn_date)
);

-- 10. Weekly Settlements
CREATE TABLE weekly_settlements (
  id INT AUTO_INCREMENT PRIMARY KEY,
  settlement_code VARCHAR(25) NOT NULL UNIQUE,
  customer_id INT NOT NULL,
  week_start_date DATE NOT NULL,
  week_end_date DATE NOT NULL,
  total_milk_qty DECIMAL(8,2) NOT NULL,
  avg_fat DECIMAL(4,2) NOT NULL DEFAULT 0.00,
  total_milk_amount DECIMAL(10,2) NOT NULL,
  previous_loan_balance DECIMAL(12,2) NOT NULL,
  scheduled_loan_deduction DECIMAL(10,2) NOT NULL,
  actual_loan_deduction DECIMAL(10,2) NOT NULL,
  approved_adjustments DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  net_payable DECIMAL(10,2) NOT NULL,
  amount_paid DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  remaining_loan_balance DECIMAL(12,2) NOT NULL,
  status ENUM('PENDING', 'APPROVED', 'PARTIALLY_PAID', 'PAID') NOT NULL DEFAULT 'PENDING',
  approved_by INT NULL,
  approved_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_customer_week (customer_id, week_start_date, week_end_date),
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (approved_by) REFERENCES users(id)
);

-- 11. Loan Deductions
CREATE TABLE loan_deductions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  customer_id INT NOT NULL,
  weekly_settlement_id INT NOT NULL UNIQUE,
  deduction_date DATE NOT NULL,
  scheduled_amount DECIMAL(10,2) NOT NULL,
  deducted_amount DECIMAL(10,2) NOT NULL,
  balance_before DECIMAL(12,2) NOT NULL,
  balance_after DECIMAL(12,2) NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (weekly_settlement_id) REFERENCES weekly_settlements(id)
);

-- 12. Monthly Bills
CREATE TABLE monthly_bills (
  id INT AUTO_INCREMENT PRIMARY KEY,
  bill_number VARCHAR(30) NOT NULL UNIQUE,
  customer_id INT NOT NULL,
  billing_month VARCHAR(7) NOT NULL,
  total_morning_qty DECIMAL(8,2) NOT NULL,
  total_evening_qty DECIMAL(8,2) NOT NULL,
  total_milk_qty DECIMAL(8,2) NOT NULL,
  avg_fat DECIMAL(4,2) NOT NULL DEFAULT 0.00,
  milk_amount DECIMAL(12,2) NOT NULL,
  previous_milk_balance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  weekly_settled_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  payments_received DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  loan_deductions_in_month DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  remaining_loan_balance DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  final_balance_payable DECIMAL(12,2) NOT NULL,
  status ENUM('UNPAID', 'PARTIAL', 'SETTLED') NOT NULL DEFAULT 'UNPAID',
  generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_customer_month (customer_id, billing_month),
  FOREIGN KEY (customer_id) REFERENCES customers(id)
);

-- 13. Bill Items (Preserves Daily Morning/Evening Fat % and Locked Rates)
CREATE TABLE bill_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  monthly_bill_id INT NOT NULL,
  entry_date DATE NOT NULL,
  morning_qty DECIMAL(6,2) NOT NULL,
  morning_fat DECIMAL(4,2) NULL,
  morning_rate DECIMAL(8,2) NOT NULL DEFAULT 0.00,
  evening_qty DECIMAL(6,2) NOT NULL,
  evening_fat DECIMAL(4,2) NULL,
  evening_rate DECIMAL(8,2) NOT NULL DEFAULT 0.00,
  rate DECIMAL(8,2) NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  FOREIGN KEY (monthly_bill_id) REFERENCES monthly_bills(id) ON DELETE CASCADE
);

-- 14. Payments
CREATE TABLE payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  payment_code VARCHAR(25) NOT NULL UNIQUE,
  customer_id INT NOT NULL,
  payment_date DATE NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  payment_type ENUM('WEEKLY_MILK_PAYMENT', 'MONTHLY_BILL_PAYMENT', 'MANUAL_LOAN_REPAYMENT', 'OTHER_ADJUSTMENT') NOT NULL,
  payment_method ENUM('CASH', 'UPI', 'BANK_TRANSFER') NOT NULL,
  transaction_ref VARCHAR(100) NULL,
  weekly_settlement_id INT NULL,
  monthly_bill_id INT NULL,
  remarks VARCHAR(255) NULL,
  recorded_by INT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (weekly_settlement_id) REFERENCES weekly_settlements(id),
  FOREIGN KEY (monthly_bill_id) REFERENCES monthly_bills(id),
  FOREIGN KEY (recorded_by) REFERENCES users(id)
);

-- 15. Payment Receipts
CREATE TABLE payment_receipts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  receipt_number VARCHAR(30) NOT NULL UNIQUE,
  payment_id INT NOT NULL UNIQUE,
  issued_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  pdf_path VARCHAR(255) NULL,
  FOREIGN KEY (payment_id) REFERENCES payments(id)
);

-- 16. Delivery Schedules & Holidays
CREATE TABLE delivery_schedules (
  id INT AUTO_INCREMENT PRIMARY KEY,
  customer_id INT NULL,
  schedule_date DATE NOT NULL,
  shift ENUM('MORNING', 'EVENING', 'BOTH') NOT NULL DEFAULT 'BOTH',
  status ENUM('SCHEDULED', 'HOLIDAY', 'SKIPPED_BY_CUSTOMER') NOT NULL DEFAULT 'SCHEDULED',
  note VARCHAR(255) NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);

-- 17. Notifications
CREATE TABLE notifications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  customer_id INT NOT NULL,
  channel ENUM('WHATSAPP', 'IN_APP', 'SMS') NOT NULL DEFAULT 'WHATSAPP',
  category ENUM('MONTHLY_BILL', 'WEEKLY_SETTLEMENT', 'ADVANCE_GIVEN', 'LOAN_DEDUCTION', 'LOAN_REMINDER', 'PAYMENT_RECEIPT') NOT NULL,
  message_text TEXT NOT NULL,
  status ENUM('DRAFT', 'SENT') NOT NULL DEFAULT 'DRAFT',
  sent_at TIMESTAMP NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id)
);

-- 18. Audit Logs
CREATE TABLE audit_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  action VARCHAR(80) NOT NULL,
  entity_type VARCHAR(50) NOT NULL,
  entity_id VARCHAR(50) NOT NULL,
  old_values JSON NULL,
  new_values JSON NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- 19. Business Settings
CREATE TABLE business_settings (
  id INT PRIMARY KEY DEFAULT 1,
  dairy_name VARCHAR(150) NOT NULL DEFAULT 'Shree Basaveshwar Dairy Farm',
  owner_name VARCHAR(120) NOT NULL DEFAULT 'Dairy Owner',
  phone VARCHAR(15) NOT NULL,
  address VARCHAR(255) NOT NULL,
  default_cow_rate DECIMAL(8,2) NOT NULL DEFAULT 38.00,
  default_buffalo_rate DECIMAL(8,2) NOT NULL DEFAULT 48.00,
  settlement_day ENUM('SUNDAY', 'MONDAY', 'SATURDAY') NOT NULL DEFAULT 'SUNDAY'
);

-- Seed Default Fat Rate Slabs
INSERT INTO fat_rate_chart (milk_type, min_fat, max_fat, rate_per_litre) VALUES
('COW', 3.00, 3.90, 35.00),
('COW', 4.00, 4.90, 38.00),
('COW', 5.00, 6.50, 42.00),
('BUFFALO', 5.00, 5.90, 44.00),
('BUFFALO', 6.00, 6.90, 48.00),
('BUFFALO', 7.00, 10.00, 52.00),
('MIXED', 4.00, 5.40, 40.00),
('MIXED', 5.50, 7.50, 45.00);