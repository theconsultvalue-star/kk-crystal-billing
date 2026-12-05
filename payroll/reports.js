// Statutory and payroll export files built from a computed payroll run.
const { FIXED_COMPONENTS, VARIABLE_EARNINGS, PT_STATES } = require('./engine');

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(header, rows) {
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// EPFO only accepts letters, spaces and a few punctuation marks in names.
const ecrName = (s) => String(s || '').toUpperCase().replace(/[^A-Z .]/g, ' ').replace(/\s+/g, ' ').trim();

/** EPFO ECR 2.0 text file (one member per line, #~# separated). */
function buildEcr(run) {
  const lines = run.rows
    .filter((r) => r.result.pf.applicable)
    .map((r) => {
      const p = r.result.pf;
      return [
        r.emp.uan || '', ecrName(r.emp.name), r.result.gross, p.epfWages, p.epsWages, p.edliWages,
        p.employee + p.vpf, p.eps, p.employerEpf, r.result.ncpDays, 0
      ].join('#~#');
    });
  return lines.join('\n') + (lines.length ? '\n' : '');
}

function fmtDmy(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** ESIC monthly contribution upload (same columns as the portal's template). */
function buildEsicCsv(run) {
  const monthEnd = `${run.month}-31`;
  const monthStart = `${run.month}-01`;
  const rows = run.rows
    .filter((r) => r.result.esi.applicable || (r.emp.esiApplicable && r.emp.esiNumber))
    .map((r) => {
      const left = r.emp.exitDate && r.emp.exitDate >= monthStart && r.emp.exitDate <= monthEnd;
      let reason = 0;
      if (left) reason = 2;
      else if (!r.result.esi.applicable && r.result.paidDays > 0) reason = 4; // out of coverage
      else if (r.result.paidDays === 0) reason = 1;
      return [
        r.emp.esiNumber || '', ecrName(r.emp.name), r.result.esi.applicable ? r.result.paidDays : 0,
        r.result.esi.applicable ? r.result.esi.wages : 0, reason, reason === 2 ? fmtDmy(r.emp.exitDate) : ''
      ];
    });
  return toCsv(['IP Number', 'IP Name', 'No of Days for which wages paid/payable during the month', 'Total Monthly Wages', 'Reason Code for Zero workings days', 'Last Working Day'], rows);
}

function buildRegisterCsv(run) {
  const header = [
    'Emp Code', 'Name', 'Department', 'Designation', 'UAN', 'ESI No', 'PAN', 'Days in Month', 'LOP Days', 'Paid Days',
    ...FIXED_COMPONENTS.map((c) => c.label), ...VARIABLE_EARNINGS.map((v) => v.label), 'Gross',
    'PF (EE)', 'VPF', 'ESI (EE)', 'Prof. Tax', 'LWF (EE)', 'TDS', 'Loan/Advance', 'Gratuity (recovered)', 'Fixed Deductions', 'Other Ded.', 'Total Deductions', 'Net Pay',
    'EPF Wages', 'EPS (ER)', 'EPF Diff (ER)', 'EDLI (ER)', 'ESI (ER)', 'LWF (ER)', 'Cost to Company'
  ];
  const rows = run.rows.map((r) => {
    const x = r.result;
    return [
      r.emp.code, r.emp.name, r.emp.department, r.emp.designation, r.emp.uan, r.emp.esiNumber, r.emp.pan,
      x.daysInMonth, x.lopDays, x.paidDays,
      ...FIXED_COMPONENTS.map((c) => x.earnings[c.key]), ...VARIABLE_EARNINGS.map((v) => x.earnings[v.key]), x.gross,
      x.deductions.pf, x.deductions.vpf, x.deductions.esi, x.deductions.pt, x.deductions.lwf, x.deductions.tds,
      x.deductions.loan, x.deductions.gratuity || 0, x.deductions.recurring || 0, x.deductions.other, x.totalDeductions, x.net,
      x.pf.epfWages, x.pf.eps, x.pf.employerEpf, x.pf.edli, x.esi.employer, x.lwf.employer, x.employerCost
    ];
  });
  const t = run.totals;
  rows.push(['TOTAL', '', '', '', '', '', '', '', '', '', ...FIXED_COMPONENTS.map(() => ''), ...VARIABLE_EARNINGS.map(() => ''),
    t.gross, t.pfEmployee, t.vpf, t.esiEmployee, t.pt, t.lwfEmployee, t.tds, t.loan, t.gratuity || 0, t.recurring || 0, t.other, t.deductions, t.net,
    t.epfWages, t.eps, t.employerEpf, t.edli, t.esiEmployer, t.lwfEmployer, t.employerCost]);
  return toCsv(header, rows);
}

function buildBankCsv(run, company) {
  const rows = run.rows
    .filter((r) => r.result.net > 0)
    .map((r) => [r.emp.code, r.emp.name, r.emp.bankAccount, (r.emp.bankIfsc || '').toUpperCase(), r.emp.bankName, r.result.net.toFixed(2), `SALARY ${run.month} ${company.name}`.slice(0, 30)]);
  return toCsv(['Emp Code', 'Beneficiary Name', 'Account Number', 'IFSC', 'Bank', 'Amount', 'Narration'], rows);
}

function buildPtCsv(run) {
  const rows = run.rows
    .filter((r) => r.result.pt > 0)
    .map((r) => [r.emp.code, r.emp.name, (PT_STATES[r.result.ptState] || {}).label || r.result.ptState, r.result.gross, r.result.pt]);
  return toCsv(['Emp Code', 'Name', 'State', 'Gross', 'Professional Tax'], rows);
}

function buildTdsCsv(run) {
  const rows = run.rows
    .filter((r) => r.result.tds > 0)
    .map((r) => [r.emp.code, r.emp.name, (r.emp.pan || '').toUpperCase(), r.emp.taxRegime || 'new', r.result.gross, r.result.tds]);
  return toCsv(['Emp Code', 'Name', 'PAN', 'Regime', 'Gross Salary', 'TDS Deducted'], rows);
}

module.exports = { toCsv, buildEcr, buildEsicCsv, buildRegisterCsv, buildBankCsv, buildPtCsv, buildTdsCsv };
