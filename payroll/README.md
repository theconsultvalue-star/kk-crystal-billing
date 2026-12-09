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
| **Staff** | Your 1–2 internal people | Employees, payroll runs, PF/ESI/PT/TDS files, payslips, leave approval, helpdesk, notices, loans, letters, company settings. Works on all companies or only the ones you assign. Cannot manage logins or backups. Sets and revises salaries **only if** you tick *Can set and revise salaries* on their login (e.g. your HR person); otherwise salaries are view-only for them. |
| **Client** | Your client | Sees **only their own company**. Can view and download payroll, payslips and reports, record leave requests, and raise or reply to helpdesk tickets. Can **view** expense claims but not approve them. Cannot change anything else. |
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

### Optional: send documents by email

Render's free plan blocks normal email (SMTP), so the app sends email through Brevo's web API (free: 300 emails a day, no card).

1. Sign up at brevo.com. Under **Senders, Domains & Dedicated IPs → Senders**, add and verify the email address the documents should come from.
2. Under **SMTP & API → API Keys**, create an API key.
3. In Render, open the payroll service → **Environment**, add `BREVO_API_KEY` (the key), `MAIL_FROM` (the verified sender address) and optionally `MAIL_FROM_NAME` (e.g. "HR — Your Company"), and save. The service restarts.

Without these settings, **Send documents** opens your own email app with To, CC, subject and a secure download link filled in.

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
- **Employees:** personal details (current and permanent address), job, bank and statutory details. Bulk import from CSV.
- **Documents on file:** for each employee, upload Aadhaar, PAN, photo, certificates, signed letters, the resignation, the clearance form and so on, as a PDF or a phone photo (up to 10 MB). They are grouped under Joining, Exit and Other, and can be viewed or downloaded one by one, or all together as a ZIP. Files are stored in the database and are **not** part of the JSON backup.
- **Email any documents:** under *Send documents → Choose documents*, pick any mix of the salary structure, letters, F&F and documents on file, and send them to the employee or anyone else, with CC.
- **Email payslips to everyone (one click):**
  - On a **finalized** payroll, *Email payslips to employees* first checks every employee: email present and valid, no email shared by two people, net pay above zero, and not already sent.
  - Anyone who fails a check is listed with the reason and skipped.
  - Each person gets only their own payslip, optionally password-protected (PAN or date of birth).
  - Progress and results are saved on the payroll.
  - This needs email set up (Brevo, below). The free plan allows 300 emails a day.
- **Two types of people (Employees → open a person → Type):**
  - **Employee — salary, TDS u/s 392 (old 192):** salary structure, PF / ESI / PT / LWF, payslip, TDS in Form 138 (old 24Q).
  - **Consultant — professional fees, TDS u/s 393(1) (old 194J):** a monthly fee (set only by logins with salary rights; changes are kept in a history), no PF / ESI / PT. TDS is 10% for professional services, 2% for technical services, 20% without a valid PAN (Sec 397(2), old 206AA), or a lower rate from a Sec 395(1) certificate in Form 128 (old Sec 197 / Form 13). No TDS while the tax year's fees stay within ₹50,000. Once crossed (or if the monthly fee × 12 is above it), earlier months are caught up. Optional GST (5/12/18%) with GSTIN. Extra fee for a month is typed in the run (Incentive / Bonus). The monthly document is a **Fee Statement**, not a payslip: company header, period, consultant / bank details, month days and days billed, engagement type (Retainer / Project / Assignment / Hourly) and billing basis, Fees (professional / retainer fees, additional fees, reimbursement of expenses, GST) beside Deductions (TDS u/s 393(1) [earlier 194J], recovery of advance, other deductions), net amount in words, and a Payment Information box. Use **🏦 Payment date & UTR** on the payroll run (also after finalizing) to fill the payment date and each person's bank UTR / reference.
  - The Employees list shows the type and can filter by it. A payroll run shows salary TDS (392) and fees TDS (393(1)) separately. Exports: *Consultancy register*, and the *TDS report* lists both sections, with the earlier 1961 Act section beside each, and the return (Form 138 / Form 140, old 24Q / 26Q). The salary register, PF ECR, ESIC and PT files leave consultants out.
  - Company Settings has an option to deduct fees TDS on consultants' reimbursements as well (off by default).
  - **Income-tax Act, 2025:** from April 2026 (tax year 2026-27) every tax reference — payslips, fee statements, TDS report, compliance page, letters — uses the new Act: Sec 392 (salary), 393(1) (fees), 397(2) (no PAN), 395(1) (lower deduction), 202 (new regime, old 115BAC), 156 (rebate, old 87A); Forms 138 / 140 (returns), 130 / 131 (certificates, old Form 16 / 16A), 168 (annual statement, old 26AS). Months before April 2026 keep the 1961 Act references. The mapping is in `TAX_LAW` in `engine.js`.
- **Approved reimbursements are always paid:** every approved claim dated up to the month end is paid with that month's salary or consultancy fee and marked paid when the payroll is finalized. Someone who has already left still gets a row for their approved claims only ("claims only"), with no salary or loan recovery.
- **Download and send payslips:**
  - In a payroll run, ⬇ next to a name downloads that person's payslip and ✉ emails it to them.
  - *All payslips (one PDF)* opens everyone in one file. *Separate payslips (ZIP)* gives one PDF per employee, named with code and name.
  - In the email window you can tick any set of people (select all / none) and send, or download only the ticked payslips.
  - Employees with a login see **My Payslips** and can view or download their own payslips from finalized months.
- **Payslip layout:** father's name, date of birth, PAN, Aadhaar (masked to the last 4 digits), UAN, bank, IFSC, mobile, email, both addresses, and attendance (days in month, weekly offs, holidays, working days, LOP, paid days). Employer PF is split into **Pension (EPS)** and **PF (EPF)**, followed by the **monthly CTC** (gross + employer PF / ESI).
- **Fixed monthly deductions:** on the employee, add items such as *Health insurance ₹396*. They are deducted every month and shown by name on the payslip.
- **Fixed TDS:** an employee can carry a fixed monthly TDS (e.g. from your tax working). It replaces the estimate, and a figure typed in the payroll run still overrides it.
- **Salary setup:**
  - Each company has **salary formulas**, e.g. Basic = `GROSS * 50%`, HRA = `BASIC * 40%`, LTA = `BASIC * 15.625%`, Special = `BALANCE`.
  - The structure shows employer PF/ESI as part of CTC, and employee PF/ESI as deductions, down to take-home pay. Offer and appointment letters use the same layout.
  - Payslips list reimbursements in their own section after net salary, then a **grand total** (net salary + reimbursements). Formulas can use `MIN()`, `MAX()` and `ROUND()`. They can be changed per employee.
  - Enter a monthly gross or an annual CTC and the components are worked out. CTC includes employer PF and ESI, and gratuity if the company chooses.
  - Formulas can use the CTC: Basic = `CTC * 50%` (or `50% of CTC`). Components are monthly, so `CTC` means the monthly CTC (annual ÷ 12); `ACTC` is the annual figure. It works whether the salary is entered as annual CTC or as monthly gross. With monthly gross, the CTC is worked out as gross + employer contributions.
  - **Rounding:** in Company Settings, and again for each salary, choose how Basic, HRA etc. are rounded (nearest rupee / always up / always down) and how the **Special Allowance** (BALANCE) is rounded (exact, or nearest / up / down to ₹10 or ₹100). Rounding the balance moves the gross / CTC by that small amount. Formulas can also use `ROUNDUP(x, d)` / `ROUNDDOWN(x, d)`, where d = 0 is the rupee, -1 is ₹10 and -2 is ₹100.
  - **Gratuity Allowance (paid & recovered):** e.g. `BASIC * 4.81%`. It is paid in gross and deducted again as *Gratuity (monthly, recovered)*, so CTC = gross + employer PF. It is not counted as PF / ESI / PT wages. Use this **or** "CTC includes gratuity", not both.
  - *Load a ready-made template* includes a **CTC-based** one: Basic 50% of monthly CTC, HRA 50% of Basic, LTA 15.625%, gratuity 4.81%, Special = balance. On CTC ₹23,00,000 it gives Basic 95,833, HRA 47,917, LTA 14,974, Special 25,333, Gratuity 4,610, gross 1,88,667 and monthly CTC 1,91,667.
  - From Oct 2026 the EPF ceiling is ₹25,000, while pension (EPS) stays on ₹15,000 (EPS ₹1,250 + EPF ₹1,750 = ₹3,000). For a structure set before Oct 2026, employer PF rises from ₹1,800 to ₹3,000. To keep the same CTC, add a revision from 01-10-2026 with the same CTC.
  - Every change is a **revision with an effective date**, and the history is kept. A revision that starts mid-month is pro-rated by days.
  - A **back-dated** revision adds arrears to the next payroll for months already paid: Basic/DA arrears count for PF, allowance arrears do not.
  - Only the master and staff given **salary rights** can set salaries. Everyone else sees them view-only.
- **Statutory limits:** PF/EPS/EDLI ceilings, ESI limits and rates are kept in a dated table (Setup → Statutory Limits) that the master can edit. Each payroll month uses the row in force for it. The EPF wage ceiling is ₹25,000 from wage month Oct 2026 (S.O. 5109(E), 17-Sep-2026).
- **Joining and exit documents:**
  - Joining: offer letter, appointment letter and NDA.
  - Exit: relieving letter, experience certificate, exit undertaking and F&F statement.
  - When you add an employee or set an exit date, the app offers to send them.
  - They are sent by email with your CC list (with Brevo set up), or through your email app. WhatsApp opens with the message ready.
  - Each send makes a secure download link, valid for 30 days, and is logged on the employee.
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
  - **Who approves:** only the **master** or a **staff** login, from *Reimbursements* (the dashboard shows *Claims to check & approve*). Clients and employees can only view.
  - **Checking before approval:** the approver sees the bill or screenshot beside the claim and must tick every check: bill opened and readable, amount matches, date / vendor / payment details match, and genuine expense within policy, not claimed before. If the claim has warnings (possible duplicate, over the monthly limit), the approver must also confirm they looked into them. Who checked it and when is saved on the claim. Rejecting needs a reason, which the employee sees.
  - **Learning:** each approval remembers the vendor, the type of expense and the purpose (per employee). A later bill from the same vendor, or a screenshot that looks like an approved one, is pre-filled the same way. Corrections at approval time win.
  - Duplicate checks: the same screenshot or UPI reference twice is refused. Same vendor, amount and date, bills over 90 days old, and over-limit claims are flagged.
  - Approved claims are added automatically to that month's payroll under *Reimbursement* (whole rupees) and are marked paid when the payroll is finalized. A claim can also be marked paid outside payroll.
  - **Accountant sheet** (CSV, opens in Excel): claim no, date, employee, vendor, GSTIN, nature, expense ledger, purpose, amount and payment, with totals by ledger. **Receipts PDF**: every bill image with a summary page.
  - Receipt images are stored in the database (`payroll_files`). They are **not** included in the JSON backup.

Statutory rates and PT slabs change. Check them against current notifications. The TDS figure is a straight-line estimate, so review it before you deposit tax.
