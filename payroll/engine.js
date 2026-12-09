// Payroll calculation engine (India): earnings proration, EPF/EPS/EDLI,
// ESI, Professional Tax, LWF, TDS estimate, loan recovery, F&F.
// Pure functions only — no I/O — so every rule here is unit-testable.

// Statutory limits change by notification, so they are a dated table: each
// row applies from its wage month until the next row. The master can edit
// the table in the app (Setup → Statutory Limits); these are the defaults.
// Rates are in percent.
const LIMIT_FIELDS = [
  { key: 'pfCeiling', label: 'EPF wage ceiling (₹/month)' },
  { key: 'epsCeiling', label: 'EPS (pension) wage ceiling (₹/month)' },
  { key: 'edliCeiling', label: 'EDLI wage ceiling (₹/month)' },
  { key: 'esiCeiling', label: 'ESI coverage limit (₹/month gross)' },
  { key: 'esiCeilingPwd', label: 'ESI limit for persons with disability (₹)' },
  { key: 'esiExemptDaily', label: 'ESI: no employee share at or below (₹/day)' },
  { key: 'esiEeRate', label: 'ESI employee rate (%)' },
  { key: 'esiErRate', label: 'ESI employer rate (%)' },
  { key: 'edliRate', label: 'EDLI rate (%)' },
  { key: 'pfAdminRate', label: 'PF admin charges (%)' },
  { key: 'pfAdminMin', label: 'PF admin charges minimum (₹/month)' }
];
const DEFAULT_LIMITS = [
  { from: '2014-09', pfCeiling: 15000, epsCeiling: 15000, edliCeiling: 15000, esiCeiling: 21000, esiCeilingPwd: 25000, esiExemptDaily: 176,
    esiEeRate: 0.75, esiErRate: 3.25, edliRate: 0.5, pfAdminRate: 0.5, pfAdminMin: 500, note: 'EPF ceiling ₹15,000 (Sep 2014); ESI rates from Jul 2019' },
  // Pension (EPS) is still worked out on ₹15,000 — as payroll providers do from
  // Oct 2026 (e.g. EPS ₹1,250 with employer PF ₹3,000). Edit if that changes.
  { from: '2026-10', pfCeiling: 25000, epsCeiling: 15000, edliCeiling: 25000, esiCeiling: 21000, esiCeilingPwd: 25000, esiExemptDaily: 176,
    esiEeRate: 0.75, esiErRate: 3.25, edliRate: 0.5, pfAdminRate: 0.5, pfAdminMin: 500, note: 'EPF wage ceiling ₹25,000 — S.O. 5109(E) dated 17-Sep-2026; pension (EPS) still on ₹15,000' }
];
// Kept for reference/tests: the ceilings of the first row.
const PF_CEILING = DEFAULT_LIMITS[0].pfCeiling;
const ESI_CEILING = DEFAULT_LIMITS[0].esiCeiling;

/** The limits that apply to a wage month, from a dated table (default: built-in). */
function limitsFor(month, table) {
  const rows = (table && table.length ? table : DEFAULT_LIMITS).slice().sort((a, b) => a.from.localeCompare(b.from));
  let cur = rows[0];
  for (const r of rows) if (r.from <= month) cur = r;
  const out = { ...DEFAULT_LIMITS[0], ...cur };
  for (const f of LIMIT_FIELDS) out[f.key] = Number(out[f.key]);
  return out;
}

const FIXED_COMPONENTS = [
  { key: 'basic', label: 'Basic' },
  { key: 'da', label: 'Dearness Allowance' },
  { key: 'hra', label: 'HRA' },
  { key: 'conveyance', label: 'Conveyance' },
  { key: 'medical', label: 'Medical Allowance' },
  { key: 'lta', label: 'Leave Travel Allowance (LTA)' },
  { key: 'special', label: 'Special Allowance' },
  { key: 'other', label: 'Other Allowance' },
  // Gratuity paid in the salary and recovered the same month (CTC = gross +
  // employer PF). Not wages for PF/ESI/PT; it is in the tax estimate.
  { key: 'gratuity', label: 'Gratuity Allowance', recovered: true }
];
const isRecovered = (key) => key === 'gratuity';

// Variable earnings entered per payroll run, and which wage bases they count in.
const VARIABLE_EARNINGS = [
  { key: 'arrears', label: 'Arrears (Basic/DA)', pf: true, esi: true },
  { key: 'arrearsOther', label: 'Arrears (allowances)', pf: false, esi: true },
  { key: 'overtime', label: 'Overtime', pf: false, esi: true },
  { key: 'incentive', label: 'Incentive', pf: false, esi: true },
  { key: 'bonus', label: 'Bonus', pf: false, esi: false },
  { key: 'reimbursement', label: 'Reimbursement', pf: false, esi: false }
];

// Monthly Professional Tax slabs. `upto` is inclusive; Feb amount covers the
// annual top-up some states collect in the last month of the year.
// Rates change — verify against the current state notification, or use the
// company's Custom slabs to override.
const PT_STATES = {
  NONE: { label: 'Not applicable (e.g. Delhi, UP, Haryana, Rajasthan)', slabs: [] },
  MH: {
    label: 'Maharashtra',
    slabs: [{ upto: 7500, amt: 0 }, { upto: 10000, amt: 175 }, { upto: Infinity, amt: 200, feb: 300 }],
    femaleSlabs: [{ upto: 25000, amt: 0 }, { upto: Infinity, amt: 200, feb: 300 }]
  },
  KA: { label: 'Karnataka', slabs: [{ upto: 24999, amt: 0 }, { upto: Infinity, amt: 200, feb: 300 }] },
  WB: {
    label: 'West Bengal',
    slabs: [{ upto: 10000, amt: 0 }, { upto: 15000, amt: 110 }, { upto: 25000, amt: 130 }, { upto: 40000, amt: 150 }, { upto: Infinity, amt: 200 }]
  },
  GJ: { label: 'Gujarat', slabs: [{ upto: 11999, amt: 0 }, { upto: Infinity, amt: 200 }] },
  TS: { label: 'Telangana', slabs: [{ upto: 15000, amt: 0 }, { upto: 20000, amt: 150 }, { upto: Infinity, amt: 200 }] },
  AP: { label: 'Andhra Pradesh', slabs: [{ upto: 15000, amt: 0 }, { upto: 20000, amt: 150 }, { upto: Infinity, amt: 200 }] },
  AS: { label: 'Assam', slabs: [{ upto: 10000, amt: 0 }, { upto: 15000, amt: 150 }, { upto: 25000, amt: 180 }, { upto: Infinity, amt: 208 }] },
  CUSTOM: { label: 'Custom slabs (set on the company)', slabs: [] }
};

const r0 = (n) => Math.round(Number(n) || 0);
const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

function daysInMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function monthStart(month) { return `${month}-01`; }
function monthEnd(month) { return `${month}-${String(daysInMonth(month)).padStart(2, '0')}`; }

function dayDiff(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

// Age in completed years on a given ISO date.
function ageOn(dob, isoDate) {
  if (!dob) return null;
  const [by, bm, bd] = dob.split('-').map(Number);
  const [y, m, d] = isoDate.split('-').map(Number);
  let age = y - by;
  if (m < bm || (m === bm && d < bd)) age -= 1;
  return age;
}

// Days in `month` the employee was on the rolls (between DOJ and exit date).
function employedDays(emp, month) {
  const start = monthStart(month);
  const end = monthEnd(month);
  const from = emp.doj && emp.doj > start ? emp.doj : start;
  const to = emp.exitDate && emp.exitDate < end ? emp.exitDate : end;
  if (from > to) return 0;
  return dayDiff(from, to) + 1;
}

function isOnRolls(emp, month) {
  return employedDays(emp, month) > 0;
}

// Parse custom PT slabs written as "10000:0, 15000:150, *:200".
function parseCustomSlabs(text) {
  return String(text || '')
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [upto, amt] = s.split(':').map((x) => x.trim());
      return { upto: upto === '*' ? Infinity : num(upto), amt: num(amt) };
    })
    .sort((a, b) => a.upto - b.upto);
}

function professionalTax({ state, gross, month, gender, customSlabs }) {
  const def = PT_STATES[state] || PT_STATES.NONE;
  let slabs = def.slabs;
  if (state === 'CUSTOM') slabs = parseCustomSlabs(customSlabs);
  if (state === 'MH' && gender === 'F') slabs = def.femaleSlabs;
  if (!slabs.length || gross <= 0) return 0;
  const slab = slabs.find((s) => gross <= s.upto) || slabs[slabs.length - 1];
  const isFeb = month.endsWith('-02');
  return isFeb && slab.feb ? slab.feb : slab.amt;
}

// ---- Which income-tax law applies ----
// The Income-tax Act, 2025 replaced the 1961 Act from 1 April 2026 (tax year
// 2026-27): new section numbers and renumbered forms (Income-tax Rules, 2026).
// Months before April 2026 keep the 1961 references so returns for those
// quarters stay right.
const TAX_LAW = {
  new: {
    act: 'Income-tax Act, 2025', year: 'tax year',
    salary: '392', salaryOld: '192',
    fees: '393(1)', feesOld: '194J', feesTable: 'Table Sl. 6(iii)',
    feesTechnical: '393(1) — technical services', feesProfessional: '393(1) — professional services',
    noPan: '397(2)', noPanOld: '206AA', lowerCert: '395(1)', lowerCertOld: '197', lowerCertForm: 'Form 128',
    newRegime: '202', newRegimeOld: '115BAC', rebate: '156', rebateOld: '87A',
    salaryReturn: 'Form 138', salaryReturnOld: '24Q', feesReturn: 'Form 140', feesReturnOld: '26Q',
    salaryCert: 'Form 130', salaryCertOld: 'Form 16', feesCert: 'Form 131', feesCertOld: 'Form 16A',
    annualStatement: 'Form 168', annualStatementOld: 'Form 26AS'
  },
  old: {
    act: 'Income-tax Act, 1961', year: 'financial year',
    salary: '192', fees: '194J', feesTable: '', feesTechnical: '194J(a)', feesProfessional: '194J(b)',
    noPan: '206AA', lowerCert: '197', lowerCertForm: 'Form 13', newRegime: '115BAC', rebate: '87A',
    salaryReturn: 'Form 24Q', feesReturn: 'Form 26Q', salaryCert: 'Form 16', feesCert: 'Form 16A', annualStatement: 'Form 26AS'
  }
};
const NEW_ACT_FROM = '2026-04';
const taxLaw = (month) => ((month || NEW_ACT_FROM) >= NEW_ACT_FROM ? TAX_LAW.new : TAX_LAW.old);

// ---- Income tax (TDS on salary, Sec 392 of the 2025 Act; earlier Sec 192) — annual projection, spread evenly ----
function slabTax(income, slabs) {
  let tax = 0;
  let prev = 0;
  for (const [upto, rate] of slabs) {
    if (income > prev) tax += (Math.min(income, upto) - prev) * rate;
    prev = upto;
  }
  return tax;
}

function annualIncomeTax({ annualGross, regime, deductions }) {
  if (regime === 'old') {
    const taxable = Math.max(0, annualGross - 50000 - num(deductions));
    let tax = slabTax(taxable, [[250000, 0], [500000, 0.05], [1000000, 0.2], [Infinity, 0.3]]);
    if (taxable <= 500000) tax = 0;
    return r0(tax * 1.04);
  }
  // New regime (Sec 202 of the 2025 Act; earlier Sec 115BAC), slabs from 2025-26.
  const taxable = Math.max(0, annualGross - 75000);
  let tax = slabTax(taxable, [
    [400000, 0], [800000, 0.05], [1200000, 0.1], [1600000, 0.15],
    [2000000, 0.2], [2400000, 0.25], [Infinity, 0.3]
  ]);
  if (taxable <= 1200000) tax = 0;
  else tax = Math.min(tax, taxable - 1200000); // marginal relief on the rebate (Sec 156; earlier 87A)
  return r0(tax * 1.04);
}

function fixedTotal(salary) {
  return FIXED_COMPONENTS.reduce((s, c) => s + num(salary && salary[c.key]), 0);
}
// Fixed pay without the gratuity that is paid and recovered.
function wageTotal(salary) {
  return FIXED_COMPONENTS.reduce((s, c) => s + (isRecovered(c.key) ? 0 : num(salary && salary[c.key])), 0);
}

// Fixed monthly deductions kept on the employee, e.g. health insurance.
function recurringDeductionsOf(emp) {
  return (Array.isArray(emp.recurringDeductions) ? emp.recurringDeductions : [])
    .map((d) => ({ label: String((d && d.label) || '').trim(), amount: r0(d && d.amount) }))
    .filter((d) => d.label && d.amount > 0);
}
function monthlyFixedGross(emp) {
  return fixedTotal(emp.salary);
}

// ---- Salary revisions: [{ effectiveFrom: 'YYYY-MM-DD', salary: {basic, ...} }] ----
function revisionsOf(emp) {
  return (emp.salaryRevisions || []).filter((r) => r && r.effectiveFrom && r.salary).slice().sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
}
// The structure in force on a date (the earliest one before the first revision).
function salaryOn(emp, iso) {
  const revs = revisionsOf(emp);
  if (!revs.length) return emp.salary || {};
  let cur = revs[0];
  for (const r of revs) if (r.effectiveFrom <= iso) cur = r;
  return cur.salary;
}
/**
 * Monthly rates for a wage month. A revision taking effect mid-month is
 * pro-rated by calendar days: e.g. 10 days at the old rate + 20 at the new.
 */
function salaryForMonth(emp, month) {
  const revs = revisionsOf(emp);
  const start = monthStart(month), end = monthEnd(month);
  if (!revs.length) return { salary: emp.salary || {}, note: '' };
  const changes = revs.filter((r) => r.effectiveFrom > start && r.effectiveFrom <= end).map((r) => r.effectiveFrom);
  if (!changes.length) return { salary: salaryOn(emp, start), note: '' };
  const dim = daysInMonth(month);
  const bounds = [start, ...changes];
  const out = {};
  bounds.forEach((from, i) => {
    const to = i + 1 < bounds.length ? bounds[i + 1] : null;
    const days = to ? dayDiff(from, to) : dayDiff(from, end) + 1;
    const sal = salaryOn(emp, from);
    for (const c of FIXED_COMPONENTS) out[c.key] = (out[c.key] || 0) + num(sal[c.key]) * days / dim;
  });
  for (const c of FIXED_COMPONENTS) out[c.key] = Math.round(out[c.key] * 100) / 100;
  return { salary: out, note: `Salary revised w.e.f. ${changes.map((d) => d.split('-').reverse().join('-')).join(', ')} — pro-rated by days.` };
}

// Proration factor for fixed pay, given paid days.
function payFactor(basis, paidDays, dim) {
  if (dim <= 0) return 0;
  const lop = dim - paidDays;
  if (basis === 'fixed30') return Math.max(0, (30 - lop) / 30);
  if (basis === 'fixed26') return Math.max(0, (26 - lop) / 26);
  return Math.max(0, Math.min(1, paidDays / dim));
}

// ---- Consultants (fees for professional / technical services) ----
// TDS u/s 393(1) of the Income-tax Act, 2025 (earlier 194J). Rates in
// percent: technical services 2%, professional services 10%, 20% without a
// valid PAN (Sec 397(2); earlier 206AA). No TDS while the year's fees to the
// person stay within ₹50,000.
const TDS_194J = {
  professional: { label: 'Professional services — Sec 393(1) (old 194J(b)), 10%', rate: 10 },
  technical: { label: 'Technical services / call centre — Sec 393(1) (old 194J(a)), 2%', rate: 2 },
  noPanRate: 20,
  threshold: 50000
};
const isConsultant = (emp) => emp && emp.engagementType === 'consultant';
const validPan = (pan) => /^[A-Z]{5}\d{4}[A-Z]$/.test(String(pan || '').toUpperCase());

/** Tax year (Apr–Mar; "financial year" under the 1961 Act) of a 'YYYY-MM' month, as its first month. */
function fyStart(month) {
  const [y, m] = month.split('-').map(Number);
  return `${m >= 4 ? y : y - 1}-04`;
}

/**
 * A consultant's monthly payout. `fy` = { base, tds } already paid in this
 * financial year before this month (for the ₹50,000 threshold and catch-up).
 */
function computeConsultantPay(emp, company, month, input = {}, fy = {}) {
  const dim = daysInMonth(month);
  const onRolls = employedDays(emp, month);
  const lopDays = Math.max(0, Math.min(onRolls, num(input.lopDays)));
  const paidDays = Math.max(0, onRolls - lopDays);
  const factor = emp.feeProrate === false ? (paidDays > 0 ? 1 : 0) : payFactor(company.payDaysBasis || 'calendar', paidDays, dim);

  const earnings = {};
  for (const c of FIXED_COMPONENTS) earnings[c.key] = 0;
  for (const v of VARIABLE_EARNINGS) earnings[v.key] = 0;
  const fee = r0(num(emp.monthlyFee) * factor);
  earnings.fee = fee;
  // Extra fee for the month (typed in the run as incentive / bonus / arrears / overtime).
  earnings.extraFee = r0(input.incentive) + r0(input.bonus) + r0(input.arrears) + r0(input.arrearsOther) + r0(input.overtime);
  earnings.reimbursement = r0(input.reimbursement);
  const gross = fee + earnings.extraFee + earnings.reimbursement;

  const kind = TDS_194J[emp.tds194jType] ? emp.tds194jType : 'professional';
  const panOk = validPan(emp.pan);
  const rate = num(emp.lowerTdsRate) > 0 || emp.lowerTdsRate === 0 ? num(emp.lowerTdsRate) : (panOk ? TDS_194J[kind].rate : TDS_194J.noPanRate);
  // TDS is on the fee; reimbursements only if the company chooses (CBDT Circular 715).
  const base = fee + earnings.extraFee + (company.tds194jOnReimbursement ? earnings.reimbursement : 0);
  const gstPercent = num(emp.gstPercent);
  const gst = r0((fee + earnings.extraFee) * gstPercent / 100);
  const fyBase = num(fy.base), fyTds = num(fy.tds);
  const expectedYear = num(emp.monthlyFee) * 12;
  let tdsEstimate = 0;
  if (base > 0 && (fyBase + base > TDS_194J.threshold || expectedYear > TDS_194J.threshold)) {
    // Once the threshold is crossed, TDS also covers earlier untaxed fees this year.
    // Capped at this month's taxable amount; any balance follows next month.
    tdsEstimate = Math.min(base, Math.max(0, r0((fyBase + base) * rate / 100) - fyTds));
  }
  let tds = tdsEstimate;
  if (input.tdsOverride !== undefined && input.tdsOverride !== null && input.tdsOverride !== '') tds = r0(input.tdsOverride);
  const recurringLines = paidDays > 0 ? recurringDeductionsOf(emp) : [];
  const deductions = {
    pf: 0, vpf: 0, esi: 0, pt: 0, lwf: 0, tds,
    loan: r0(input.loanRecovery), gratuity: 0,
    recurring: recurringLines.reduce((t, d) => t + d.amount, 0),
    other: r0(input.otherDeduction)
  };
  const totalDeductions = Object.values(deductions).reduce((t, n) => t + n, 0);
  const net = gross + gst - totalDeductions;
  const warnings = [];
  if (!num(emp.monthlyFee)) warnings.push('No monthly fee set for this consultant.');
  const law = taxLaw(month);
  if (!panOk) warnings.push(`PAN missing/invalid — TDS at ${TDS_194J.noPanRate}% (Sec ${law.noPan}).`);
  if (net < 0) warnings.push('Net payable is negative — reduce deductions.');
  if (gstPercent && !emp.gstin) warnings.push('GST is charged but the consultant\'s GSTIN is missing.');
  return {
    kind: 'consultant',
    daysInMonth: dim, onRollsDays: onRolls, lopDays, paidDays, ncpDays: lopDays,
    earnings, gross, gst, gstPercent,
    consultancy: { fee, extraFee: earnings.extraFee, section: law.fees, type: kind, typeLabel: kind === 'technical' ? `Technical services — Sec ${law.feesTechnical}, ${TDS_194J.technical.rate}%` : `Professional services — Sec ${law.feesProfessional}, ${TDS_194J.professional.rate}%`, rate, base, fyBaseBefore: fyBase, fyTdsBefore: fyTds, threshold: TDS_194J.threshold, lowerRate: num(emp.lowerTdsRate) > 0 || emp.lowerTdsRate === 0 },
    pf: { applicable: false, wages: 0, epfWages: 0, epsWages: 0, edliWages: 0, employee: 0, vpf: 0, eps: 0, employerEpf: 0, edli: 0, adminCharges: 0 },
    esi: { applicable: false, wages: 0, employee: 0, employer: 0, days: paidDays },
    pt: 0, ptState: 'NONE', lwf: { employee: 0, employer: 0 },
    tds, tdsEstimate, tdsFixed: null, deductions, recurringLines, totalDeductions, net,
    employerCost: gross + gst, ctcMonthly: fee + earnings.extraFee + gst, warnings
  };
}

/**
 * Compute one employee's pay for one month.
 * @param emp     employee master record
 * @param company company record (statutory settings)
 * @param month   'YYYY-MM'
 * @param input   per-run inputs: { lopDays, arrears, overtime, incentive, bonus,
 *                reimbursement, otherDeduction, loanRecovery, tdsOverride }
 */
function computeEmployeePay(emp, company, month, input = {}, limits = limitsFor(month), fy) {
  if (isConsultant(emp)) return computeConsultantPay(emp, company, month, input, fy);
  const L = limits;
  const { salary, note: salaryNote } = salaryForMonth(emp, month);
  const dim = daysInMonth(month);
  const onRolls = employedDays(emp, month);
  const lopDays = Math.max(0, Math.min(onRolls, num(input.lopDays)));
  const paidDays = Math.max(0, onRolls - lopDays);
  const factor = payFactor(company.payDaysBasis || 'calendar', paidDays, dim);

  // Earnings
  const earnings = {};
  for (const c of FIXED_COMPONENTS) earnings[c.key] = r0(num(salary[c.key]) * factor);
  for (const v of VARIABLE_EARNINGS) earnings[v.key] = r0(input[v.key]);
  const gross = Object.values(earnings).reduce((s, n) => s + n, 0);

  // ---- EPF / EPS / EDLI ----
  let pfWages = earnings.basic + earnings.da + earnings.arrears;
  if (company.pfIncludeAllowances) {
    // Allowances paid universally (excluding HRA) treated as PF wages —
    // Vivekananda Vidyamandir (SC, 2019).
    pfWages += earnings.conveyance + earnings.medical + earnings.lta + earnings.special + earnings.other + earnings.arrearsOther;
  }
  if (company.labourCodeWageRule) {
    // Code on Wages: excluded components above 50% of total remuneration are
    // added back to "wages".
    const fixedEarned = FIXED_COMPONENTS.reduce((s, c) => s + (isRecovered(c.key) ? 0 : earnings[c.key]), 0) + earnings.arrears + earnings.arrearsOther;
    const minWages = fixedEarned * 0.5;
    if (pfWages < minWages) pfWages = r0(minWages);
  }

  const pf = { applicable: !!emp.pfApplicable, wages: 0, epfWages: 0, epsWages: 0, edliWages: 0, employee: 0, vpf: 0, eps: 0, employerEpf: 0, edli: 0, adminCharges: 0 };
  if (pf.applicable && paidDays > 0) {
    const ceilingOn = emp.pfOnActual ? false : company.pfRestrictToCeiling !== false;
    const age = ageOn(emp.dob, monthStart(month));
    pf.wages = pfWages;
    pf.epfWages = ceilingOn ? Math.min(pfWages, L.pfCeiling) : pfWages;
    pf.edliWages = Math.min(pfWages, L.edliCeiling);
    pf.epsWages = emp.epsEligible === false || (age !== null && age >= 58) ? 0 : Math.min(pfWages, L.epsCeiling);
    pf.employee = r0(pf.epfWages * 0.12);
    pf.vpf = r0(pf.epfWages * num(emp.vpfPercent) / 100);
    const employerTotal = company.pfEmployerOnCeiling ? r0(Math.min(pf.epfWages, L.pfCeiling) * 0.12) : r0(pf.epfWages * 0.12);
    pf.eps = r0(pf.epsWages * 0.0833);
    pf.employerEpf = employerTotal - pf.eps;
    pf.edli = r0(pf.edliWages * L.edliRate / 100);
    pf.adminCharges = r0(pf.epfWages * L.pfAdminRate / 100);
  }

  // ---- ESI ----
  const esiWages = Object.entries(earnings).reduce((s, [k, v]) => {
    const vdef = VARIABLE_EARNINGS.find((x) => x.key === k);
    return s + ((vdef && !vdef.esi) || isRecovered(k) ? 0 : v);
  }, 0);
  const esiCeiling = emp.disabled ? L.esiCeilingPwd : L.esiCeiling;
  const esiCovered = !!emp.esiApplicable && paidDays > 0 &&
    (emp.esiContinueCover || wageTotal(salary) <= esiCeiling);
  const esi = { applicable: esiCovered, wages: 0, employee: 0, employer: 0, days: paidDays };
  if (esiCovered) {
    esi.wages = esiWages;
    const avgDaily = paidDays ? esiWages / paidDays : 0;
    esi.employee = avgDaily <= L.esiExemptDaily ? 0 : Math.ceil(esiWages * L.esiEeRate / 100 - 1e-9);
    esi.employer = Math.ceil(esiWages * L.esiErRate / 100 - 1e-9);
  }

  // ---- PT ----
  const ptState = emp.ptState || company.ptState || 'NONE';
  const pt = emp.ptApplicable === false ? 0 : professionalTax({
    state: ptState, gross: gross - earnings.reimbursement - earnings.gratuity, month, gender: emp.gender, customSlabs: company.ptCustomSlabs
  });

  // ---- LWF ----
  const lwfMonths = String(company.lwfMonths || '').split(/[,\s]+/).map(Number).filter(Boolean);
  const isLwfMonth = lwfMonths.includes(Number(month.split('-')[1]));
  const lwf = {
    employee: isLwfMonth && paidDays > 0 && emp.lwfApplicable !== false ? num(company.lwfEmployee) : 0,
    employer: isLwfMonth && paidDays > 0 && emp.lwfApplicable !== false ? num(company.lwfEmployer) : 0
  };

  // ---- TDS ----
  let tds;
  let tdsEstimate = 0;
  // The gratuity allowance is paid as salary, so it stays in the tax estimate.
  const annualGross = fixedTotal(salary) * 12;
  tdsEstimate = r0(annualIncomeTax({ annualGross, regime: emp.taxRegime || 'new', deductions: emp.taxDeductions }) / 12);
  // A fixed monthly TDS on the employee (e.g. from the tax consultant's
  // working) replaces the estimate; a figure typed in the run beats both.
  const tdsFixed = emp.tdsMonthly !== undefined && emp.tdsMonthly !== null && emp.tdsMonthly !== '' ? r0(emp.tdsMonthly) : null;
  if (input.tdsOverride !== undefined && input.tdsOverride !== null && input.tdsOverride !== '') tds = r0(input.tdsOverride);
  else if (paidDays <= 0) tds = 0;
  else tds = tdsFixed !== null ? tdsFixed : tdsEstimate;

  const recurringLines = paidDays > 0 ? recurringDeductionsOf(emp) : [];

  const deductions = {
    pf: pf.employee,
    vpf: pf.vpf,
    esi: esi.employee,
    pt,
    lwf: lwf.employee,
    tds,
    loan: r0(input.loanRecovery),
    gratuity: earnings.gratuity,
    recurring: recurringLines.reduce((s, d) => s + d.amount, 0),
    other: r0(input.otherDeduction)
  };
  const totalDeductions = Object.values(deductions).reduce((s, n) => s + n, 0);
  const net = gross - totalDeductions;
  const employerCost = gross + pf.eps + pf.employerEpf + pf.edli + esi.employer + lwf.employer;
  // Monthly CTC as in the offer: salary + employer PF + employer ESI.
  const ctcMonthly = gross - earnings.reimbursement + pf.eps + pf.employerEpf + esi.employer;

  const warnings = [];
  if (net < 0) warnings.push('Net pay is negative — reduce deductions.');
  if (salaryNote) warnings.push(salaryNote);
  if (pf.applicable && !/^\d{12}$/.test(emp.uan || '')) warnings.push('UAN missing/invalid — needed for ECR.');
  if (esi.applicable && !/^\d{10}$/.test(emp.esiNumber || '')) warnings.push('ESI IP number missing/invalid.');
  if (tds > 0 && !/^[A-Z]{5}\d{4}[A-Z]$/.test((emp.pan || '').toUpperCase())) warnings.push(`PAN missing — TDS applies at 20% (Sec ${taxLaw(month).noPan}).`);

  return {
    daysInMonth: dim, onRollsDays: onRolls, lopDays, paidDays, ncpDays: lopDays,
    kind: 'employee', earnings, gross, pf, esi, pt, ptState, lwf, tds, tdsEstimate, tdsFixed, deductions, recurringLines, totalDeductions, net, employerCost, ctcMonthly, warnings
  };
}

// Establishment-level PF challan (A/c 1, 2, 10, 21, 22).
function pfChallan(rows, limits = DEFAULT_LIMITS[0]) {
  const pfRows = rows.filter((r) => r.result && r.result.pf.applicable);
  const sum = (f) => pfRows.reduce((s, r) => s + f(r.result.pf), 0);
  const epfWages = sum((p) => p.epfWages);
  const ac1Employee = sum((p) => p.employee + p.vpf);
  const ac1Employer = sum((p) => p.employerEpf);
  const ac2 = pfRows.length ? Math.max(Number(limits.pfAdminMin), r0(epfWages * Number(limits.pfAdminRate) / 100)) : 0;
  const ac10 = sum((p) => p.eps);
  const ac21 = sum((p) => p.edli);
  const ac22 = 0; // EDLI admin charges are nil since 2017
  return {
    members: pfRows.length, epfWages,
    epsWages: sum((p) => p.epsWages), edliWages: sum((p) => p.edliWages),
    ac1Employee, ac1Employer, ac1: ac1Employee + ac1Employer, ac2, ac10, ac21, ac22,
    total: ac1Employee + ac1Employer + ac2 + ac10 + ac21 + ac22
  };
}

function esiSummary(rows) {
  const esiRows = rows.filter((r) => r.result && r.result.esi.applicable);
  const employee = esiRows.reduce((s, r) => s + r.result.esi.employee, 0);
  const employer = esiRows.reduce((s, r) => s + r.result.esi.employer, 0);
  return { members: esiRows.length, wages: esiRows.reduce((s, r) => s + r.result.esi.wages, 0), employee, employer, total: employee + employer };
}

// ---- Full & Final settlement ----
function fullAndFinal({ emp, lastWorkingDay, elBalance, noticeShortfallDays, otherPayable, otherRecoverable, loanOutstanding }) {
  const monthlyBasicDa = num(emp.salary && emp.salary.basic) + num(emp.salary && emp.salary.da);
  const totalDays = emp.doj && lastWorkingDay ? dayDiff(emp.doj, lastWorkingDay) + 1 : 0;
  const years = Math.floor(totalDays / 365.25);
  const extraMonths = (totalDays - years * 365.25) / 30.4375;
  const gratuityYears = extraMonths >= 6 ? years + 1 : years;
  // Payment of Gratuity Act: eligible after 5 years' continuous service
  // (4 years 240 days in practice); capped at ₹20 lakh.
  const eligible = totalDays >= 4 * 365 + 240;
  const gratuity = eligible ? Math.min(2000000, r0((15 / 26) * monthlyBasicDa * gratuityYears)) : 0;
  const leaveEncashment = r0(num(elBalance) * monthlyBasicDa / 26);
  const monthlyGross = monthlyFixedGross(emp);
  const noticeRecovery = r0(num(noticeShortfallDays) * monthlyGross / 30);
  const payable = gratuity + leaveEncashment + r0(otherPayable);
  const recoverable = noticeRecovery + r0(loanOutstanding) + r0(otherRecoverable);
  return {
    serviceDays: totalDays, serviceYears: years, gratuityYears, gratuityEligible: eligible,
    gratuity, leaveEncashment, noticeRecovery, otherPayable: r0(otherPayable),
    loanOutstanding: r0(loanOutstanding), otherRecoverable: r0(otherRecoverable),
    payable, recoverable, netSettlement: payable - recoverable
  };
}

module.exports = {
  PF_CEILING, ESI_CEILING, LIMIT_FIELDS, DEFAULT_LIMITS, limitsFor, fixedTotal, wageTotal, isRecovered, recurringDeductionsOf, revisionsOf, salaryOn, salaryForMonth, FIXED_COMPONENTS, VARIABLE_EARNINGS, PT_STATES,
  daysInMonth, monthStart, monthEnd, ageOn, employedDays, isOnRolls,
  professionalTax, annualIncomeTax, monthlyFixedGross, payFactor,
  computeEmployeePay, computeConsultantPay, TDS_194J, TAX_LAW, taxLaw, NEW_ACT_FROM, isConsultant, fyStart, pfChallan, esiSummary, fullAndFinal, parseCustomSlabs
};
