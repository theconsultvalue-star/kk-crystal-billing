# Payroll & HR (multi-company)

Payroll processing, Indian statutory compliance (EPF/EPS/EDLI, ESI, Professional Tax, LWF, TDS) and an HR desk, for any number of companies. It runs on the same stack as the billing app (Node + Express + pdfkit) and needs no build step.

## Run it

```bash
npm install
npm run payroll          # http://localhost:4322
npm run test:payroll     # statutory calculation tests
```

Login uses HTTP Basic auth. Set `PAYROLL_USERNAME` / `PAYROLL_PASSWORD`; if those aren't set it falls back to `BILLING_USERNAME` / `BILLING_PASSWORD`, then to `admin` / `changeme`.

Storage: JSON files in `data/payroll/` (override with `PAYROLL_DATA_DIR`). If `DATABASE_URL` is set, data goes to the same Postgres `kv_store` table the billing app uses, under `payroll:*` keys. Port: `PAYROLL_PORT` (default 4322).

## Features

**Companies.** Add as many as you need and switch between them from the sidebar. Each company has its own PF and ESI codes, PAN/TAN, PT state, LWF rates, leave policy, weekly offs, letter templates and signatory.

**Employees.** Personal, job, bank and statutory details (UAN, ESI IP no., PAN, tax regime, VPF, PwD). Salary structure: Basic, DA, HRA, Conveyance, Medical, Special, Other. Leave opening balances. Bulk import from CSV (a template is available to download).

**Payroll runs** (one per month per company):
- Auto LOP from approved unpaid leave. Auto loan EMI from active loans. Joiners and leavers are prorated by days on the rolls. Proration basis is calendar days, 30 days or 26 days.
- Variable pay: arrears, overtime, incentive, bonus, reimbursement. Other deductions and a TDS override.
- Draft runs recalculate whenever you open them. **Finalize** locks the run and records loan recoveries. **Reopen** reverses that.
- Payslip PDFs (one employee or all), salary register, bank transfer sheet.

**Compliance:**
- **EPF:** 12% employee share plus VPF. Employer share split into EPS 8.33% and EPF 3.67%. EDLI 0.5%. Admin charge 0.5% with a ₹500 minimum.
  - ₹15,000 wage ceiling, with a per-employee "PF on actual wages" option.
  - EPS stops at age 58.
  - Optional: count allowances in PF wages (SC 2019 ruling), and the Labour Code rule that Basic+DA must be at least 50% of pay.
  - Generates the challan breakdown (A/c 1/2/10/21/22) and the **ECR 2.0 upload file**.
- **ESI:** 0.75% employee / 3.25% employer, rounded up to the next rupee. ₹21,000 limit (₹25,000 for PwD). Option to continue cover until the contribution period ends. No employee share when the average daily wage is ₹176 or less. Generates the **ESIC monthly upload** with reason codes.
- **Professional Tax:** slabs for MH (including the women's exemption and ₹300 in February), KA, WB, GJ, TS, AP and AS, plus custom slabs for any other state.
- **LWF:** employee and employer amounts in the months you configure.
- **TDS (Sec 192):** monthly estimate under the new regime (FY 2025-26 slabs, ₹75k standard deduction, 87A rebate with marginal relief) or the old regime with declared deductions. You can override it per month. Generates a TDS report.
- Compliance calendar (TDS by the 7th, PF/ESI by the 15th) and data checks (missing UAN, ESI no. or PAN).

**HR desk:**
- Leave: applications, approve/reject/cancel, balances (prorated quota + opening − used). Weekly offs and holidays are skipped when counting days.
- Helpdesk tickets with categories, priority, status and a reply thread.
- Announcements and the holiday calendar.
- Loans and salary advances.
- Letters (PDF): offer, appointment (with salary annexure), salary certificate, experience, relieving. Templates can be edited per company using `{{placeholders}}`.
- Full & Final settlement: gratuity, leave encashment, notice recovery, outstanding loans. Produces a PDF statement.

## Notes

Statutory rates and PT slabs change. Check them against current notifications, and use the company's **Custom PT slabs** to override where needed. The TDS figure is a straight-line estimate (no surcharge or mid-year declarations), so review it before you deposit tax.
