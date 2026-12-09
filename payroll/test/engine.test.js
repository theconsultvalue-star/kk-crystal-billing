const test = require('node:test');
const assert = require('node:assert/strict');
const e = require('../engine');

const company = { payDaysBasis: 'calendar', pfRestrictToCeiling: true, ptState: 'MH', lwfMonths: '6,12', lwfEmployee: 12, lwfEmployer: 36 };
const emp = (over = {}) => ({
  name: 'Test', code: 'E1', doj: '2020-01-01', dob: '1990-05-10', gender: 'M', uan: '100000000001', esiNumber: '1000000001', pan: 'ABCDE1234F',
  pfApplicable: true, esiApplicable: true, ptApplicable: true,
  salary: { basic: 10000, da: 0, hra: 4000, conveyance: 1600, medical: 0, special: 2400, other: 0 },
  ...over
});

test('full month, below PF ceiling, ESI covered', () => {
  const r = e.computeEmployeePay(emp(), company, '2026-11', {});
  assert.equal(r.gross, 18000);
  assert.equal(r.pf.epfWages, 10000);
  assert.equal(r.pf.employee, 1200);
  assert.equal(r.pf.eps, 833);
  assert.equal(r.pf.employerEpf, 367);
  assert.equal(r.pf.edli, 50);
  assert.equal(r.esi.employee, 135); // ceil(18000 * 0.75%)
  assert.equal(r.esi.employer, 585);
  assert.equal(r.pt, 200);
  assert.equal(r.net, 18000 - 1200 - 135 - 200);
});

test('PF wages capped at 15,000 (before Oct 2026); ESI not applicable above 21,000', () => {
  const r = e.computeEmployeePay(emp({ salary: { basic: 30000, hra: 12000, special: 8000 } }), company, '2026-09', {});
  assert.equal(r.pf.epfWages, 15000);
  assert.equal(r.pf.employee, 1800);
  assert.equal(r.pf.eps, 1250);
  assert.equal(r.pf.employerEpf, 550);
  assert.equal(r.esi.applicable, false);
  assert.equal(r.esi.employee, 0);
});

test('PF on actual wages when not restricted', () => {
  const r = e.computeEmployeePay(emp({ pfOnActual: true, salary: { basic: 30000 } }), company, '2026-09', {});
  assert.equal(r.pf.employee, 3600);
  assert.equal(r.pf.eps, 1250); // EPS stays capped
  assert.equal(r.pf.employerEpf, 3600 - 1250);
  assert.equal(r.pf.edliWages, 15000);
});

test('LOP prorates fixed pay and sets NCP days', () => {
  const r = e.computeEmployeePay(emp(), company, '2026-11', { lopDays: 3 });
  assert.equal(r.paidDays, 27);
  assert.equal(r.ncpDays, 3);
  assert.equal(r.earnings.basic, 9000);
});

test('mid-month joiner is paid only for days on rolls', () => {
  const r = e.computeEmployeePay(emp({ doj: '2026-11-16' }), company, '2026-11', {});
  assert.equal(r.paidDays, 15);
  assert.equal(r.earnings.basic, 5000);
});

test('EPS stops at age 58 — full 12% goes to EPF', () => {
  const r = e.computeEmployeePay(emp({ dob: '1968-01-01' }), company, '2026-11', {});
  assert.equal(r.pf.eps, 0);
  assert.equal(r.pf.employerEpf, 1200);
});

test('ESI employee share nil when average daily wage ≤ ₹176', () => {
  const r = e.computeEmployeePay(emp({ salary: { basic: 5000 } }), company, '2026-11', {});
  assert.equal(r.esi.employee, 0);
  assert.equal(r.esi.employer, Math.ceil(5000 * 0.0325));
});

test('Maharashtra PT: ₹300 in February, women exempt up to ₹25,000', () => {
  assert.equal(e.professionalTax({ state: 'MH', gross: 18000, month: '2027-02', gender: 'M' }), 300);
  assert.equal(e.professionalTax({ state: 'MH', gross: 18000, month: '2026-11', gender: 'F' }), 0);
  assert.equal(e.professionalTax({ state: 'MH', gross: 9000, month: '2026-11', gender: 'M' }), 175);
  assert.equal(e.professionalTax({ state: 'CUSTOM', gross: 12000, month: '2026-11', customSlabs: '10000:0, 15000:150, *:200' }), 150);
});

test('LWF only in configured months', () => {
  assert.equal(e.computeEmployeePay(emp(), company, '2026-12', {}).lwf.employee, 12);
  assert.equal(e.computeEmployeePay(emp(), company, '2026-11', {}).lwf.employee, 0);
});

test('new-regime tax: nil up to ₹12L taxable, marginal relief just above', () => {
  assert.equal(e.annualIncomeTax({ annualGross: 1275000, regime: 'new' }), 0);
  // taxable 12,10,000 → slab tax 61,500 but relief caps at 10,000; +4% cess
  assert.equal(e.annualIncomeTax({ annualGross: 1285000, regime: 'new' }), 10400);
  // taxable 20,00,000 → 20k+40k+60k+80k = 2,00,000 + cess
  assert.equal(e.annualIncomeTax({ annualGross: 2075000, regime: 'new' }), 208000);
});

test('TDS override wins over estimate', () => {
  const r = e.computeEmployeePay(emp({ salary: { basic: 200000 } }), company, '2026-11', { tdsOverride: 5000 });
  assert.equal(r.tds, 5000);
  assert.ok(r.tdsEstimate > 0);
});

test('PF challan applies ₹500 minimum admin charge', () => {
  const rows = [{ result: e.computeEmployeePay(emp(), company, '2026-11', {}) }];
  const c = e.pfChallan(rows);
  assert.equal(c.ac2, 500);
  assert.equal(c.ac1, 1200 + 367);
  assert.equal(c.ac10, 833);
  assert.equal(c.ac21, 50);
});

test('Labour Code 50% rule lifts PF wages when basic is too low', () => {
  const lc = { ...company, labourCodeWageRule: true };
  const r = e.computeEmployeePay(emp({ salary: { basic: 6000, hra: 6000, special: 8000 } }), lc, '2026-11', {});
  assert.equal(r.pf.wages, 10000);
});

test('gratuity after 5+ years (15/26 × Basic+DA × years)', () => {
  const f = e.fullAndFinal({ emp: emp({ doj: '2018-01-01', salary: { basic: 26000 } }), lastWorkingDay: '2026-08-31', elBalance: 10 });
  assert.equal(f.gratuityYears, 9); // 8 yrs 8 months rounds up
  assert.equal(f.gratuity, 15 * 1000 * 9);
  assert.equal(f.leaveEncashment, 10000);
  const g = e.fullAndFinal({ emp: emp({ doj: '2024-01-01' }), lastWorkingDay: '2026-08-31' });
  assert.equal(g.gratuity, 0);
});

test('PF ceiling ₹25,000 from Oct 2026, and an edited limits table is honoured', () => {
  const r = e.computeEmployeePay(emp({ salary: { basic: 30000, hra: 12000 } }), company, '2026-11', {});
  assert.equal(r.pf.epfWages, 25000);
  assert.equal(r.pf.employee, 3000);
  assert.equal(r.pf.eps, 1250); // pension still on ₹15,000
  assert.equal(r.pf.employerEpf, 1750);
  assert.equal(r.pf.edli, 125);
  const table = [{ ...e.DEFAULT_LIMITS[0] }, { ...e.DEFAULT_LIMITS[0], from: '2026-11', pfCeiling: 20000, epsCeiling: 20000, edliCeiling: 20000 }];
  const r2 = e.computeEmployeePay(emp({ salary: { basic: 30000 } }), company, '2026-11', {}, e.limitsFor('2026-11', table));
  assert.equal(r2.pf.employee, 2400);
  assert.equal(e.limitsFor('2026-10', table).pfCeiling, 15000);
});

test('salary revision mid-month is pro-rated by calendar days', () => {
  const x = emp({ salaryRevisions: [
    { effectiveFrom: '2025-01-01', salary: { basic: 15000, hra: 6000 } },
    { effectiveFrom: '2026-11-21', salary: { basic: 18000, hra: 7200 } }
  ] });
  const oct = e.computeEmployeePay(x, company, '2026-10', {});
  assert.equal(oct.earnings.basic, 15000);
  const nov = e.computeEmployeePay(x, company, '2026-11', {});
  assert.equal(nov.earnings.basic, 15000 * 20 / 30 + 18000 * 10 / 30); // 16000
  assert.ok(nov.warnings.some((w) => /revised/.test(w)));
  assert.equal(e.computeEmployeePay(x, company, '2026-12', {}).earnings.hra, 7200);
});

test('CTC-based structure, gratuity paid & recovered, fixed deductions (matches a provider payslip)', () => {
  const S = require('../public/salary.js');
  const c = S.compute({ total: 2300000, totalType: 'ctc', formulas: S.PRESETS.ctcBased.formulas, opts: { pfCeiling: 25000, esiCeiling: 21000 } });
  assert.deepEqual(c.errors, []);
  assert.equal(c.salary.basic, 95833);
  assert.equal(c.salary.hra, 47917);
  assert.equal(c.salary.lta, 14974);
  assert.equal(c.salary.gratuity, 4610);
  assert.equal(c.salary.special, 25333);
  assert.equal(c.gross, 188667);
  assert.equal(c.employer.pf, 3000);
  // CTC formulas also work from a monthly gross.
  assert.deepEqual(S.compute({ total: 50000, formulas: S.PRESETS.ctcBased.formulas }).errors, []);

  const r = e.computeEmployeePay(emp({ salary: c.salary, recurringDeductions: [{ label: 'Health insurance', amount: 396 }], tdsMonthly: 20910 }), { ...company, ptState: 'KA' }, '2026-10', {});
  assert.equal(r.gross, 188667);
  assert.equal(r.deductions.gratuity, 4610);
  assert.equal(r.deductions.recurring, 396);
  assert.equal(r.recurringLines[0].label, 'Health insurance');
  assert.equal(r.deductions.tds, 20910);
  assert.equal(r.deductions.pt, 200);
  assert.equal(r.totalDeductions, 29116);
  assert.equal(r.net, 159551);
  assert.equal(r.ctcMonthly, 191667);
  // A figure typed in the run still wins over the fixed TDS.
  assert.equal(e.computeEmployeePay(emp({ salary: c.salary, tdsMonthly: 20910 }), company, '2026-10', { tdsOverride: 100 }).deductions.tds, 100);
});

test('Basic as % of CTC works from annual CTC or monthly gross; rounding options', () => {
  const S = require('../public/salary.js');
  const o = { pfCeiling: 25000, esiCeiling: 21000 };
  const f = S.PRESETS.ctcBased.formulas;
  assert.equal(f.basic, 'CTC * 50%');
  assert.equal(S.compute({ total: 2300000, totalType: 'ctc', formulas: { ...f, basic: '50% of CTC' }, opts: o }).salary.basic, 95833);
  assert.equal(S.compute({ total: 2300000, totalType: 'ctc', formulas: { ...f, basic: 'MCTC * 50%' }, opts: o }).salary.basic, 95833);
  // Monthly gross entered: CTC is worked out, Basic still 50% of it.
  const g = S.compute({ total: 188667, totalType: 'gross', formulas: f, opts: o });
  assert.deepEqual(g.errors, []);
  assert.ok(Math.abs(g.salary.basic - 95833) <= 1);
  assert.equal(g.gross, 188667);
  // Annual CTC by mistake → a clear message.
  assert.match(S.compute({ total: 2300000, totalType: 'ctc', formulas: { ...f, basic: 'ACTC * 50%' }, opts: o }).errors[0], /monthly/);
  // Special allowance rounded down to ₹100; components rounded up.
  const d = S.compute({ total: 2300000, totalType: 'ctc', formulas: f, opts: { ...o, rounding: S.cleanRounding({ balance: 'down:100' }) } });
  assert.equal(d.salary.special, 25300);
  const u = S.compute({ total: 2300000, totalType: 'ctc', formulas: f, opts: { ...o, rounding: S.cleanRounding({ components: 'up', balance: 'up:10' }) } });
  assert.equal(u.salary.basic, 95834);
  assert.equal(u.salary.special % 10, 0);
  assert.equal(S.evaluate('ROUNDUP(25333.2, -2)', {}), 25400);
  assert.equal(S.evaluate('ROUNDDOWN(25339, -1)', {}), 25330);
  assert.deepEqual(S.cleanRounding({ components: 'x', balance: 'sideways:7' }), { components: 'nearest', balance: { mode: 'exact', to: 1 } });
});

test('consultant: TDS u/s 194J, threshold catch-up, no PAN, GST, reimbursements', () => {
  const c = { code: 'C1', name: 'Cons', doj: '2026-04-01', engagementType: 'consultant', monthlyFee: 100000, pan: 'ABCDE1234F' };
  const r = e.computeEmployeePay(c, company, '2026-10', { reimbursement: 2000 });
  assert.equal(r.kind, 'consultant');
  assert.equal(r.pf.employee + r.esi.employee + r.deductions.pt + r.lwf.employee, 0);
  assert.equal(r.tds, 10000); // 10% of the fee, not of the reimbursement
  assert.equal(r.net, 92000);
  assert.equal(e.computeEmployeePay(c, { ...company, tds194jOnReimbursement: true }, '2026-10', { reimbursement: 2000 }).tds, 10200);
  assert.equal(e.computeEmployeePay({ ...c, tds194jType: 'technical' }, company, '2026-10', {}).tds, 2000);
  const noPan = e.computeEmployeePay({ ...c, pan: '', gstPercent: 18 }, company, '2026-10', {});
  assert.equal(noPan.tds, 20000);
  assert.equal(noPan.gst, 18000);
  assert.equal(noPan.net, 98000);
  // Small fee: nothing till the year's total crosses ₹50,000, then catch-up (capped at the month's fee).
  const small = { ...c, monthlyFee: 4000 };
  assert.equal(e.computeEmployeePay(small, company, '2026-05', {}, undefined, { base: 4000, tds: 0 }).tds, 0);
  assert.equal(e.computeEmployeePay(small, company, '2027-03', {}, undefined, { base: 48000, tds: 0 }).tds, 4000);
  assert.equal(e.computeEmployeePay(small, company, '2026-10', {}, undefined, { base: 60000, tds: 6000 }).tds, 400);
  // Lower-deduction certificate.
  assert.equal(e.computeEmployeePay({ ...c, lowerTdsRate: 5 }, company, '2026-10', {}).tds, 5000);
  assert.equal(e.fyStart('2027-02'), '2026-04');
});

test('income-tax references follow the Income-tax Act, 2025 from April 2026', () => {
  assert.equal(e.taxLaw('2026-04').salary, '392');
  assert.equal(e.taxLaw('2026-04').fees, '393(1)');
  assert.equal(e.taxLaw('2026-04').salaryReturn, 'Form 138');
  assert.equal(e.taxLaw('2026-04').feesReturn, 'Form 140');
  assert.equal(e.taxLaw('2026-03').salary, '192');
  assert.equal(e.taxLaw('2026-03').feesReturn, 'Form 26Q');
  const r = e.computeEmployeePay({ code: 'C', name: 'C', doj: '2026-04-01', engagementType: 'consultant', monthlyFee: 90000 }, company, '2026-10', {});
  assert.match(r.warnings.join(), /Sec 397\(2\)/);
  assert.equal(r.consultancy.section, '393(1)');
});
