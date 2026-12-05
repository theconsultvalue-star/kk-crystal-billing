# Payroll & HR (multi-company, multi-user)

A web app for payroll, Indian statutory compliance (EPF/EPS/EDLI, ESI, Professional Tax, LWF, TDS) and an HR desk, across any number of companies. Everyone signs in with their own login.

This app is **separate from KK Billing**:
- its own web address
- its own database
- its own logins

It only lives in the same GitHub repository, in the `payroll/` folder.

## Logins and roles

| Role | Who | Can do |
|---|---|---|
| **Master** | You | Everything: create/delete companies, create and disable logins, reset passwords, reopen a finalized payroll, download/restore backups, see the audit log. |
| **Staff** | Your 1–2 internal people | Employees, payroll runs, PF/ESI/PT/TDS files, payslips, leave approval, helpdesk, notices, loans, letters, company settings. Works on all companies or only the ones you assign. Cannot manage logins or backups. |
| **Client** | Your client | Sees **only their own company**. Can view and download payroll, payslips and reports, record leave requests, and raise or reply to helpdesk tickets, and approve or reject expense claims. Cannot change anything else. |
| **Employee** | An employee who claims expenses | Sees **only their own reimbursement claims**: uploads a bill or UPI screenshot, checks the details filled in from it, submits, and tracks status. One login per employee, linked to their employee record. |

How logins work:
- You create every login from **Users & Logins** and give each person a temporary password. They must set their own password at first sign-in.
- Disabling a login, changing its access, or resetting its password signs that person out everywhere immediately.

## Security

- Passwords are stored only as salted scrypt hashes, never in plain text.
- Sessions use signed, HttpOnly, SameSite cookies (Secure over HTTPS) and expire after 12 hours (`SESSION_HOURS`).
- After 5 wrong passwords, that login is blocked for 15 minutes from that IP.
- Every change is recorded in the **Audit Log** (who, what, when, IP), along with failed logins.
- Changes must come from the app itself (CSRF guard). Strict security headers are set (CSP, no framing).
- Data is kept in Postgres (Supabase), which has its own daily backups. The master can also download a full backup file at any time.

## Deploy online (same pattern as KK Billing)

### 1. Create a new Supabase project for payroll

Don't reuse the billing project, so the two sets of data stay apart.

- In Supabase, create a **New project** (for example `payroll-hr`, in the Mumbai region). Save the database password.
- Go to **Project Settings → Database → Connection string → URI** and copy the **Session pooler** string. It looks like `postgresql://postgres.xxxx:PASSWORD@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`.

The app creates its own table (`payroll_kv`) on first start.

### 2. Create the website on Render (free, no card)

- Sign up at render.com with your GitHub account.
- Click **New → Blueprint**, pick the `kk-crystal-billing` repository and the branch holding this app. Render reads `render.yaml` and sets up a free service called `payroll-hr` from the `payroll/` folder.

### 3. Fill in the settings Render asks for

| Setting | Value |
|---|---|
| `DATABASE_URL` | The Supabase connection string from step 1 |
| `MASTER_USERNAME` | Your login name, e.g. `kkadmin` |
| `MASTER_PASSWORD` | A strong password (8+ characters, letters and numbers) |
| `MASTER_NAME` | Your display name |

`SESSION_SECRET` is generated automatically. Click **Apply** and wait 2–3 minutes for the first deploy.

Free-plan behaviour:
- **Render:** after 15 minutes with no visitors the site sleeps, so the first visit afterwards takes about a minute to load.
- **Supabase:** pauses the database only after a week with no use. It emails you first, and you can resume it with one click.

### 4. Open the service's URL and set up

- Sign in with the master login.
- Add your client's company.
- In **Users & Logins**, create logins for your staff and your client.

To add your own domain (e.g. `payroll.yourfirm.in`), use the host's custom-domain setting. It provides HTTPS automatically.

## Run on your computer

```bash
cd payroll
npm install
npm start            # http://localhost:4322
npm test             # calculation + login/permission tests
```

Without `DATABASE_URL`, data is stored as JSON files in `payroll/data/`. The first start creates the master login `admin` / `changeme1`, and you'll be asked to change it.

## Features

- **Companies:** unlimited. Each company has its own PF and ESI codes, PAN/TAN, PT state, LWF rates, leave policy, weekly offs, letter templates and signatory.
- **Employees:** personal, job, bank and statutory details, plus salary structure. Bulk import from CSV.
- **Payroll runs:**
  - Unpaid leave becomes LOP automatically, and loan EMIs are deducted automatically. Joiners and leavers are prorated.
  - Variable pay, and a per-month TDS override.
  - Finalize locks the month. Only the master can reopen it.
  - Payslip PDFs, salary register, bank sheet.
- **Compliance:**
  - PF: challan split (A/c 1/2/10/21/22) and the ECR 2.0 file. Handles the ₹15,000 ceiling and EPS stopping at 58.
  - ESI: monthly upload file with reason codes, and the ₹176/day exemption.
  - PT: slabs for MH, KA, WB, GJ, TS, AP, AS, plus custom slabs.
  - LWF.
  - TDS: estimate under the new or old regime.
  - Due-date calendar and data-issue checks.
- **HR desk:**
  - Leave (requests, approval, balances)
  - Helpdesk tickets
  - Announcements and holidays
  - Loans and advances
  - Letters: offer, appointment, salary certificate, experience, relieving. Templates are editable.
  - Full & Final settlement (gratuity, leave encashment, recoveries)

- **Reimbursements:**
  - Turn on **Can claim reimbursements** for each employee who may claim, with an optional monthly limit. Over-limit claims are flagged, not blocked.
  - The employee (or staff on their behalf) uploads a screenshot. The text is read **in the browser**, so the image goes to no outside service. Amount, date, vendor, GSTIN, UPI ref and expense type are filled in.
  - **Learning:** each approval remembers the vendor, the type of expense and the purpose (per employee). A later bill from the same vendor, or a screenshot that looks like an approved one, is pre-filled the same way. Corrections at approval time win.
  - Duplicate checks: the same screenshot or UPI reference twice is refused. Same vendor, amount and date, bills over 90 days old, and over-limit claims are flagged.
  - Approved claims are added automatically to that month's payroll under *Reimbursement* (whole rupees) and are marked paid when the payroll is finalized. A claim can also be marked paid outside payroll.
  - **Accountant sheet** (CSV, opens in Excel): claim no, date, employee, vendor, GSTIN, nature, expense ledger, purpose, amount and payment, with totals by ledger. **Receipts PDF**: every bill image with a summary page.
  - Receipt images are stored in the database (`payroll_files`). They are **not** included in the JSON backup.

Statutory rates and PT slabs change. Check them against current notifications. The TDS figure is a straight-line estimate, so review it before you deposit tax.
