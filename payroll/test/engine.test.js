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

test('PF wages capped at 15,000; ESI not applicable above 21,000', () => {
  const r = e.computeEmployeePay(emp({ salary: { basic: 30000, hra: 12000, special: 8000 } }), company, '2026-11', {});
  assert.equal(r.pf.epfWages, 15000);
  assert.equal(r.pf.employee, 1800);
  assert.equal(r.pf.eps, 1250);
  assert.equal(r.pf.employerEpf, 550);
  assert.equal(r.esi.applicable, false);
  assert.equal(r.esi.employee, 0);
});

test('PF on actual wages when not restricted', () => {
  const r = e.computeEmployeePay(emp({ pfOnActual: true, salary: { basic: 30000 } }), company, '2026-11', {});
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
