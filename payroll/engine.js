// Payroll calculation engine (India): earnings proration, EPF/EPS/EDLI,
// ESI, Professional Tax, LWF, TDS estimate, loan recovery, F&F.
// Pure functions only — no I/O — so every rule here is unit-testable.

const PF_CEILING = 15000;
const ESI_CEILING = 21000;
const ESI_CEILING_PWD = 25000;
const ESI_EE_RATE = 0.0075;
const ESI_ER_RATE = 0.0325;
const ESI_EE_EXEMPT_DAILY = 176; // avg daily wage at/below which employee share is nil
const PF_ADMIN_RATE = 0.005;
const PF_ADMIN_MIN = 500;
const EDLI_RATE = 0.005;

const FIXED_COMPONENTS = [
  { key: 'basic', label: 'Basic' },
  { key: 'da', label: 'Dearness Allowance' },
  { key: 'hra', label: 'HRA' },
  { key: 'conveyance', label: 'Conveyance' },
  { key: 'medical', label: 'Medical Allowance' },
  { key: 'special', label: 'Special Allowance' },
  { key: 'other', label: 'Other Allowance' }
];

// Variable earnings entered per payroll run, and which wage bases they count in.
const VARIABLE_EARNINGS = [
  { key: 'arrears', label: 'Arrears (Basic/DA)', pf: true, esi: true },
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

// ---- Income tax (TDS on salary, Sec 192) — annual projection, spread evenly ----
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
  // New regime (Sec 115BAC), FY 2025-26 onwards.
  const taxable = Math.max(0, annualGross - 75000);
  let tax = slabTax(taxable, [
    [400000, 0], [800000, 0.05], [1200000, 0.1], [1600000, 0.15],
    [2000000, 0.2], [2400000, 0.25], [Infinity, 0.3]
  ]);
  if (taxable <= 1200000) tax = 0;
  else tax = Math.min(tax, taxable - 1200000); // marginal relief on the 87A rebate
  return r0(tax * 1.04);
}

function monthlyFixedGross(emp) {
  return FIXED_COMPONENTS.reduce((s, c) => s + num(emp.salary && emp.salary[c.key]), 0);
}

// Proration factor for fixed pay, given paid days.
function payFactor(basis, paidDays, dim) {
  if (dim <= 0) return 0;
  const lop = dim - paidDays;
  if (basis === 'fixed30') return Math.max(0, (30 - lop) / 30);
  if (basis === 'fixed26') return Math.max(0, (26 - lop) / 26);
  return Math.max(0, Math.min(1, paidDays / dim));
}

/**
 * Compute one employee's pay for one month.
 * @param emp     employee master record
 * @param company company record (statutory settings)
 * @param month   'YYYY-MM'
 * @param input   per-run inputs: { lopDays, arrears, overtime, incentive, bonus,
 *                reimbursement, otherDeduction, loanRecovery, tdsOverride }
 */
function computeEmployeePay(emp, company, month, input = {}) {
  const dim = daysInMonth(month);
  const onRolls = employedDays(emp, month);
  const lopDays = Math.max(0, Math.min(onRolls, num(input.lopDays)));
  const paidDays = Math.max(0, onRolls - lopDays);
  const factor = payFactor(company.payDaysBasis || 'calendar', paidDays, dim);

  // Earnings
  const earnings = {};
  for (const c of FIXED_COMPONENTS) earnings[c.key] = r0(num(emp.salary && emp.salary[c.key]) * factor);
  for (const v of VARIABLE_EARNINGS) earnings[v.key] = r0(input[v.key]);
  const gross = Object.values(earnings).reduce((s, n) => s + n, 0);

  // ---- EPF / EPS / EDLI ----
  let pfWages = earnings.basic + earnings.da + earnings.arrears;
  if (company.pfIncludeAllowances) {
    // Allowances paid universally (excluding HRA) treated as PF wages —
    // Vivekananda Vidyamandir (SC, 2019).
    pfWages += earnings.conveyance + earnings.medical + earnings.special + earnings.other;
  }
  if (company.labourCodeWageRule) {
    // Code on Wages: excluded components above 50% of total remuneration are
    // added back to "wages".
    const fixedEarned = FIXED_COMPONENTS.reduce((s, c) => s + earnings[c.key], 0) + earnings.arrears;
    const minWages = fixedEarned * 0.5;
    if (pfWages < minWages) pfWages = r0(minWages);
  }

  const pf = { applicable: !!emp.pfApplicable, wages: 0, epfWages: 0, epsWages: 0, edliWages: 0, employee: 0, vpf: 0, eps: 0, employerEpf: 0, edli: 0, adminCharges: 0 };
  if (pf.applicable && paidDays > 0) {
    const ceilingOn = emp.pfOnActual ? false : company.pfRestrictToCeiling !== false;
    const age = ageOn(emp.dob, monthStart(month));
    pf.wages = pfWages;
    pf.epfWages = ceilingOn ? Math.min(pfWages, PF_CEILING) : pfWages;
    pf.edliWages = Math.min(pfWages, PF_CEILING);
    pf.epsWages = emp.epsEligible === false || (age !== null && age >= 58) ? 0 : Math.min(pfWages, PF_CEILING);
    pf.employee = r0(pf.epfWages * 0.12);
    pf.vpf = r0(pf.epfWages * num(emp.vpfPercent) / 100);
    const employerTotal = company.pfEmployerOnCeiling ? r0(Math.min(pf.epfWages, PF_CEILING) * 0.12) : r0(pf.epfWages * 0.12);
    pf.eps = r0(pf.epsWages * 0.0833);
    pf.employerEpf = employerTotal - pf.eps;
    pf.edli = r0(pf.edliWages * EDLI_RATE);
    pf.adminCharges = r0(pf.epfWages * PF_ADMIN_RATE);
  }

  // ---- ESI ----
  const esiWages = Object.entries(earnings).reduce((s, [k, v]) => {
    const vdef = VARIABLE_EARNINGS.find((x) => x.key === k);
    return s + (vdef && !vdef.esi ? 0 : v);
  }, 0);
  const esiCeiling = emp.disabled ? ESI_CEILING_PWD : ESI_CEILING;
  const esiCovered = !!emp.esiApplicable && paidDays > 0 &&
    (emp.esiContinueCover || monthlyFixedGross(emp) <= esiCeiling);
  const esi = { applicable: esiCovered, wages: 0, employee: 0, employer: 0, days: paidDays };
  if (esiCovered) {
    esi.wages = esiWages;
    const avgDaily = paidDays ? esiWages / paidDays : 0;
    esi.employee = avgDaily <= ESI_EE_EXEMPT_DAILY ? 0 : Math.ceil(esiWages * ESI_EE_RATE);
    esi.employer = Math.ceil(esiWages * ESI_ER_RATE);
  }

  // ---- PT ----
  const ptState = emp.ptState || company.ptState || 'NONE';
  const pt = emp.ptApplicable === false ? 0 : professionalTax({
    state: ptState, gross: gross - earnings.reimbursement, month, gender: emp.gender, customSlabs: company.ptCustomSlabs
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
  const annualGross = monthlyFixedGross(emp) * 12;
  tdsEstimate = r0(annualIncomeTax({ annualGross, regime: emp.taxRegime || 'new', deductions: emp.taxDeductions }) / 12);
  if (input.tdsOverride !== undefined && input.tdsOverride !== null && input.tdsOverride !== '') tds = r0(input.tdsOverride);
  else tds = paidDays > 0 ? tdsEstimate : 0;

  const deductions = {
    pf: pf.employee,
    vpf: pf.vpf,
    esi: esi.employee,
    pt,
    lwf: lwf.employee,
    tds,
    loan: r0(input.loanRecovery),
    other: r0(input.otherDeduction)
  };
  const totalDeductions = Object.values(deductions).reduce((s, n) => s + n, 0);
  const net = gross - totalDeductions;
  const employerCost = gross + pf.eps + pf.employerEpf + pf.edli + esi.employer + lwf.employer;

  const warnings = [];
  if (net < 0) warnings.push('Net pay is negative — reduce deductions.');
  if (pf.applicable && !/^\d{12}$/.test(emp.uan || '')) warnings.push('UAN missing/invalid — needed for ECR.');
  if (esi.applicable && !/^\d{10}$/.test(emp.esiNumber || '')) warnings.push('ESI IP number missing/invalid.');
  if (tds > 0 && !/^[A-Z]{5}\d{4}[A-Z]$/.test((emp.pan || '').toUpperCase())) warnings.push('PAN missing — TDS applies at 20% (Sec 206AA).');

  return {
    daysInMonth: dim, onRollsDays: onRolls, lopDays, paidDays, ncpDays: lopDays,
    earnings, gross, pf, esi, pt, ptState, lwf, tds, tdsEstimate, deductions, totalDeductions, net, employerCost, warnings
  };
}

// Establishment-level PF challan (A/c 1, 2, 10, 21, 22).
function pfChallan(rows) {
  const pfRows = rows.filter((r) => r.result && r.result.pf.applicable);
  const sum = (f) => pfRows.reduce((s, r) => s + f(r.result.pf), 0);
  const epfWages = sum((p) => p.epfWages);
  const ac1Employee = sum((p) => p.employee + p.vpf);
  const ac1Employer = sum((p) => p.employerEpf);
  const ac2 = pfRows.length ? Math.max(PF_ADMIN_MIN, r0(epfWages * PF_ADMIN_RATE)) : 0;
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
  PF_CEILING, ESI_CEILING, FIXED_COMPONENTS, VARIABLE_EARNINGS, PT_STATES,
  daysInMonth, monthStart, monthEnd, ageOn, employedDays, isOnRolls,
  professionalTax, annualIncomeTax, monthlyFixedGross, payFactor,
  computeEmployeePay, pfChallan, esiSummary, fullAndFinal, parseCustomSlabs
};
