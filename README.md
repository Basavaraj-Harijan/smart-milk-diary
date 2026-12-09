# Smart Milk Diary – Complete Dairy Management System
**Traditional Dairy Business, Digital Future**

## Folder Structure
- `database/schema.sql` – Full 18-table MySQL 8.0+ relational database schema (strictly separates Milk Receivables/Payables from Customer Advance/Loan Accounts).
- `backend/server.js` – Express.js REST API endpoints (Customer Quick Search, Customer 360° Profile, Daily Milk Entry, Weekly Settlements).
- `backend/services/settlementService.js` – Transactional Weekly Loan Deduction & Auto-Closure engine.
- `frontend/index.html` – Responsive Web Application featuring the Mother Cow & Calf Homepage, Instant Customer Quick Search, 360° Customer Profile (Morning/Evening Litre & Patti), Daily Milk Entry, Advance/Loan Passbook, and Weekly Settlements.

## Quick Start
1. **Database:** Import `database/schema.sql` into MySQL Workbench or CLI (`mysql -u root -p < database/schema.sql`).
2. **Backend:**
   ```bash
   cd backend
   cp .env.example .env
   npm install
   npm start
   ```
3. **Frontend:** Open `frontend/index.html` directly in Chrome/Edge or serve via VS Code Live Server.
