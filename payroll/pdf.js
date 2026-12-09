// PDF output: payslips, HR letters and Full & Final statements.
const PDFDocument = require('pdfkit');
const { FIXED_COMPONENTS, VARIABLE_EARNINGS, taxLaw } = require('./engine');
const SalaryCalc = require('./public/salary.js');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthLabel = (m) => { const [y, mm] = m.split('-'); return `${MONTHS[Number(mm) - 1]} ${y}`; };
const inr = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = (iso) => { if (!iso) return '-'; const [y, m, d] = iso.split('-'); return `${d}-${m}-${y}`; };

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
function twoDigits(n) { return n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ' ' + ONES[n % 10] : ''}`; }
function threeDigits(n) {
  const h = Math.floor(n / 100), rest = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', rest ? twoDigits(rest) : ''].filter(Boolean).join(' ');
}
function amountInWords(amount) {
  let n = Math.round(Math.abs(amount));
  if (n === 0) return 'Rupees Zero Only';
  const parts = [];
  const crore = Math.floor(n / 1e7); n %= 1e7;
  const lakh = Math.floor(n / 1e5); n %= 1e5;
  const thousand = Math.floor(n / 1e3); n %= 1e3;
  if (crore) parts.push(`${threeDigits(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (n) parts.push(threeDigits(n));
  return `Rupees ${parts.join(' ')} Only`;
}

function collect(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

function companyHeader(doc, company, title) {
  doc.font('Helvetica-Bold').fontSize(15).fillColor('#111').text(company.name || 'Company', { align: 'center' });
  doc.font('Helvetica').fontSize(8.5).fillColor('#444');
  if (company.address) doc.text(company.address, { align: 'center' });
  const ids = [company.pfCode && `PF Code: ${company.pfCode}`, company.esiCode && `ESI Code: ${company.esiCode}`, company.pan && `PAN: ${company.pan}`, company.tan && `TAN: ${company.tan}`].filter(Boolean).join('   ');
  if (ids) doc.text(ids, { align: 'center' });
  if (title) {
    doc.moveDown(0.5).font('Helvetica-Bold').fontSize(11).fillColor('#111').text(title, { align: 'center' });
  }
  doc.moveDown(0.6);
  doc.moveTo(40, doc.y).lineTo(doc.page.width - 40, doc.y).strokeColor('#999').stroke();
  doc.moveDown(0.6);
}

function drawPayslip(doc, company, run, row) {
  const { emp, result: x } = row;
  companyHeader(doc, company, `Payslip for ${monthLabel(run.month)}`);
  const left = 40, width = doc.page.width - 80, colW = width / 2;

  // Employee details grid (blank fields are left out)
  const aadhaar = String(emp.aadhaar || '').replace(/\D/g, '');
  const details = [
    ['Employee Code', emp.code], ['Name', emp.name],
    ["Father's Name", emp.fatherName], ['Date of Birth', emp.dob && fmtDate(emp.dob)],
    ['Designation', emp.designation], ['Department', emp.department],
    ['Date of Joining', fmtDate(emp.doj)], ['PAN', emp.pan && emp.pan.toUpperCase()],
    // Aadhaar is shown masked, as UIDAI requires for printed documents.
    ['Aadhaar', aadhaar.length === 12 ? `XXXX XXXX ${aadhaar.slice(8)}` : ''], ['UAN', emp.uan],
    ['ESI No.', emp.esiNumber], ['Bank', emp.bankName],
    ['Bank A/c No.', emp.bankAccount], ['IFSC', emp.bankIfsc && emp.bankIfsc.toUpperCase()],
    ['Mobile', emp.phone], ['Email', emp.email],
    ['Tax Regime', emp.taxRegime === 'old' ? 'Old regime' : `New regime (Sec ${taxLaw(run.month).newRegime})`], ['Location (PT)', x.ptState && x.ptState !== 'NONE' ? x.ptState : '']
  ].filter(([, v]) => v);
  doc.fontSize(8.5);
  let y = doc.y;
  const kv = (k, v, cx, cy, w) => {
    doc.font('Helvetica').fillColor('#555').text(k, cx, cy, { width: 92, height: 11, ellipsis: true });
    doc.font('Helvetica-Bold').fillColor('#111').text(String(v), cx + 92, cy, { width: w - 96, height: 11, ellipsis: true });
  };
  details.forEach(([k, v], i) => {
    if (i % 2 === 0 && i) y += 13;
    kv(k, v, left + (i % 2) * colW, y, colW);
  });
  y += 13;
  const perm = emp.permanentAddress && emp.permanentAddress !== emp.address ? emp.permanentAddress : '';
  for (const [k, v] of [[perm ? 'Current Address' : 'Address', emp.address], ['Permanent Address', perm]]) {
    if (!v) continue;
    const text = String(v).replace(/\s*\n\s*/g, ', ');
    doc.font('Helvetica').fillColor('#555').text(k, left, y, { width: 92 });
    doc.font('Helvetica-Bold').fillColor('#111').text(text, left + 92, y, { width: width - 96, height: 22, ellipsis: true });
    y += doc.heightOfString(text, { width: width - 96 }) > 12 ? 24 : 13;
  }
  y += 6;

  // Attendance
  const a = row.attendance || { daysInMonth: x.daysInMonth, lop: x.lopDays, paidDays: x.paidDays };
  const att = [['Days in Month', a.daysInMonth], ['Weekly Offs', a.weeklyOffs], ['Holidays', a.holidays], ['Working Days', a.workingDays], ['LOP Days', a.lop], ['Paid Days', a.paidDays]]
    .filter(([, v]) => v !== undefined);
  const cw = width / att.length;
  doc.rect(left, y, width, 30).strokeColor('#bbb').stroke();
  att.forEach(([k, v], i) => {
    doc.font('Helvetica').fontSize(7.5).fillColor('#555').text(k, left + i * cw, y + 4, { width: cw, align: 'center' });
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#111').text(String(v), left + i * cw, y + 15, { width: cw, align: 'center' });
  });
  doc.fontSize(8.5);
  y += 40;

  // Earnings / deductions table
  // Reimbursements are not salary: shown in their own section and added at the end.
  const reimb = x.earnings.reimbursement || 0;
  const salaryGross = x.gross - reimb;
  const netSalary = x.net - reimb;
  const earnings = [...FIXED_COMPONENTS, ...VARIABLE_EARNINGS].filter((c) => c.key !== 'reimbursement').map((c) => [c.label, x.earnings[c.key]]).filter(([, v]) => v);
  const ded = [
    ['Provident Fund', x.deductions.pf], ['Voluntary PF', x.deductions.vpf], ['ESI', x.deductions.esi],
    ['Professional Tax', x.deductions.pt], ['Labour Welfare Fund', x.deductions.lwf], ['Income Tax (TDS)', x.deductions.tds],
    ['Loan / Advance', x.deductions.loan], ['Gratuity (monthly, recovered)', x.deductions.gratuity],
    ...(x.recurringLines || []).map((d) => [d.label, d.amount]),
    ['Other Deductions', x.deductions.other]
  ].filter(([, v]) => v);
  const rowsN = Math.max(earnings.length, ded.length, 1);
  const lh = 16;
  doc.rect(left, y, width, lh).fill('#eef1f6');
  doc.fillColor('#111').font('Helvetica-Bold');
  doc.text('Earnings', left + 6, y + 4); doc.text('Amount (Rs)', left + colW - 90, y + 4, { width: 84, align: 'right' });
  doc.text('Deductions', left + colW + 6, y + 4); doc.text('Amount (Rs)', left + width - 90, y + 4, { width: 84, align: 'right' });
  y += lh;
  doc.font('Helvetica');
  for (let i = 0; i < rowsN; i++) {
    const e = earnings[i], d = ded[i];
    if (e) { doc.text(e[0], left + 6, y + 4); doc.text(inr(e[1]), left + colW - 90, y + 4, { width: 84, align: 'right' }); }
    if (d) { doc.text(d[0], left + colW + 6, y + 4); doc.text(inr(d[1]), left + width - 90, y + 4, { width: 84, align: 'right' }); }
    y += lh;
  }
  doc.rect(left, y, width, lh).fill('#eef1f6');
  doc.fillColor('#111').font('Helvetica-Bold');
  doc.text('Gross Earnings', left + 6, y + 4); doc.text(inr(salaryGross), left + colW - 90, y + 4, { width: 84, align: 'right' });
  doc.text('Total Deductions', left + colW + 6, y + 4); doc.text(inr(x.totalDeductions), left + width - 90, y + 4, { width: 84, align: 'right' });
  const tableTop = y - lh * (rowsN + 1);
  doc.rect(left, tableTop, width, lh * (rowsN + 2)).strokeColor('#bbb').stroke();
  doc.moveTo(left + colW, tableTop).lineTo(left + colW, y + lh).stroke();
  y += lh + 12;

  // A simple two-column band: label left, amount right.
  const band = (label, amount, { bold, shade, size = 9 } = {}) => {
    if (shade) doc.rect(left, y, width, lh).fill(shade);
    doc.fillColor('#111').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
    doc.text(label, left + 6, y + 4, { width: width - 120 });
    doc.text(inr(amount), left + width - 110, y + 4, { width: 104, align: 'right' });
    y += lh;
  };
  band('Net Salary (Gross Earnings - Total Deductions)', netSalary, { bold: true, size: 10 });
  doc.rect(left, y - lh, width, lh).strokeColor('#bbb').stroke();
  y += 8;

  if (reimb) {
    const items = row.claims && row.claims.length ? row.claims : [{ label: 'Expense reimbursement', amount: reimb }];
    const top = y;
    doc.rect(left, y, width, lh).fill('#eef1f6');
    doc.fillColor('#111').font('Helvetica-Bold').fontSize(8.5).text('Reimbursements (not part of salary; not taxed or deducted)', left + 6, y + 4);
    doc.text('Amount (Rs)', left + width - 110, y + 4, { width: 104, align: 'right' });
    y += lh;
    doc.font('Helvetica');
    for (const it of items) band(it.label, it.amount, { size: 8.5 });
    band('Total Reimbursements', reimb, { bold: true, shade: '#eef1f6', size: 8.5 });
    doc.rect(left, top, width, y - top).strokeColor('#bbb').stroke();
    y += 8;
  }
  doc.rect(left, y, width, 22).fill('#dfe7f5');
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(11).text(reimb ? 'GRAND TOTAL (Net Salary + Reimbursements)' : 'NET PAY', left + 6, y + 6);
  doc.text(`Rs ${inr(x.net)}`, left + width - 160, y + 6, { width: 154, align: 'right' });
  y += 26;
  doc.font('Helvetica').fontSize(8.5).fillColor('#444').text(amountInWords(x.net), left, y);
  y += 18;

  // Employer contributions are part of CTC, paid to PF/ESI, not to the employee.
  const er = [
    x.pf.applicable && ['Pension (EPS 8.33%)', x.pf.eps],
    x.pf.applicable && ['Provident Fund (EPF)', x.pf.employerEpf],
    x.pf.applicable && ['Total employer PF', x.pf.eps + x.pf.employerEpf, true],
    x.esi.applicable && ['ESI — employer share', x.esi.employer]
  ].filter(Boolean);
  if (er.length) {
    doc.fillColor('#555').font('Helvetica-Bold').fontSize(8).text('Employer contributions (part of CTC, paid to PF / ESI — not deducted from pay)', left, y);
    y += 12;
    for (const [k, v, b] of er) { doc.font(b ? 'Helvetica-Bold' : 'Helvetica').text(k, left + 6, y, { width: 260 }); doc.text(inr(v), left + 270, y, { width: 80, align: 'right' }); y += 11; }
    const ctc = x.ctcMonthly !== undefined ? x.ctcMonthly : salaryGross + x.pf.eps + x.pf.employerEpf + x.esi.employer;
    doc.font('Helvetica-Bold').text('Monthly CTC (Gross Earnings + employer PF / ESI)', left + 6, y, { width: 260 });
    doc.text(inr(ctc), left + 270, y, { width: 80, align: 'right' });
    y += 11;
    const other = [x.pf.applicable && x.pf.edli && `EDLI ${inr(x.pf.edli)}`, x.pf.applicable && x.pf.adminCharges && `PF admin ${inr(x.pf.adminCharges)}`, x.lwf.employer && `LWF ${inr(x.lwf.employer)}`].filter(Boolean);
    if (other.length) { doc.font('Helvetica').fillColor('#777').fontSize(7.5).text(`Also paid by the employer: ${other.join(' · ')}`, left + 6, y, { width: width - 12 }); y += 10; }
    y += 2;
  }
  doc.fontSize(7.5).fillColor('#888').text('This is a computer-generated payslip and does not require a signature.', left, y + 10, { width, align: 'center' });
}

// Consultants: a payment advice for professional fees (TDS u/s 393(1) of the
// Income-tax Act, 2025; earlier 194J), not a payslip.
function drawConsultantAdvice(doc, company, run, row) {
  const { emp, result: x } = row;
  const L = taxLaw(run.month);
  const c = x.consultancy;
  companyHeader(doc, company, `Payment Advice — Professional Fees for ${monthLabel(run.month)}`);
  const left = 40, width = doc.page.width - 80, colW = width / 2, lh = 16;
  const details = [
    ['Consultant Code', emp.code], ['Name', emp.name],
    ['PAN', emp.pan && emp.pan.toUpperCase()], ['GSTIN', emp.gstin],
    ['Engagement from', fmtDate(emp.doj)], ['Engagement to', emp.exitDate && fmtDate(emp.exitDate)],
    ['Bank', emp.bankName], ['Bank A/c No.', emp.bankAccount],
    ['IFSC', emp.bankIfsc && emp.bankIfsc.toUpperCase()], ['Email', emp.email],
    ['Nature of service', c.type === 'technical' ? `Technical services — Sec ${L.feesTechnical}` : `Professional services — Sec ${L.feesProfessional}`], ['Days on contract', `${x.paidDays} / ${x.daysInMonth}`]
  ].filter(([, v]) => v);
  doc.fontSize(8.5);
  let y = doc.y;
  details.forEach(([k, v], i) => {
    if (i % 2 === 0 && i) y += 13;
    const cx = left + (i % 2) * colW;
    doc.font('Helvetica').fillColor('#555').text(k, cx, y, { width: 92, height: 11, ellipsis: true });
    doc.font('Helvetica-Bold').fillColor('#111').text(String(v), cx + 92, y, { width: colW - 96, height: 11, ellipsis: true });
  });
  y += 24;
  const band = (label, amount, { bold, shade, size = 9 } = {}) => {
    if (shade) doc.rect(left, y, width, lh).fill(shade);
    doc.fillColor('#111').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
    doc.text(label, left + 6, y + 4, { width: width - 130 });
    doc.text(amount === null ? '' : inr(amount), left + width - 120, y + 4, { width: 114, align: 'right' });
    y += lh;
  };
  const top = y;
  band('Particulars', null, { bold: true, shade: '#eef1f6' });
  doc.font('Helvetica-Bold').text('Amount (Rs)', left + width - 120, top + 4, { width: 114, align: 'right' });
  band('Professional fee', c.fee);
  if (c.extraFee) band('Additional fee for the month', c.extraFee);
  if (x.gst) band(`GST @ ${x.gstPercent}%`, x.gst);
  band('Total fee' + (x.gst ? ' (incl. GST)' : ''), c.fee + c.extraFee + x.gst, { bold: true, shade: '#f6f7f9' });
  const ded = [
    [`TDS u/s ${L.fees}${L.feesOld ? ` (old ${L.feesOld})` : ''} @ ${c.rate}%${c.lowerRate ? ` (lower-deduction certificate, Sec ${L.lowerCert})` : ''} on Rs ${inr(c.base)}`, x.tds],
    ['Loan / advance recovery', x.deductions.loan],
    ...(x.recurringLines || []).map((d) => [d.label, d.amount]),
    ['Other deductions', x.deductions.other]
  ].filter(([, v]) => v);
  for (const [k, v] of ded) band(`Less: ${k}`, -v);
  const reimb = x.earnings.reimbursement || 0;
  band('Net fee payable', c.fee + c.extraFee + x.gst - x.totalDeductions, { bold: true, shade: '#f6f7f9' });
  if (reimb) {
    const items = row.claims && row.claims.length ? row.claims : [{ label: 'Expense reimbursement', amount: reimb }];
    band('Add: Reimbursements (actual expenses)', null, { bold: true });
    for (const it of items) band(`   ${it.label}`, it.amount, { size: 8.5 });
  }
  doc.rect(left, top, width, y - top).strokeColor('#bbb').stroke();
  y += 8;
  doc.rect(left, y, width, 22).fill('#dfe7f5');
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(11).text(reimb ? 'TOTAL PAYABLE (Net fee + Reimbursements)' : 'NET PAYABLE', left + 6, y + 6);
  doc.text(`Rs ${inr(x.net)}`, left + width - 160, y + 6, { width: 154, align: 'right' });
  y += 26;
  doc.font('Helvetica').fontSize(8.5).fillColor('#444').text(amountInWords(x.net), left, y);
  y += 18;
  doc.fontSize(8).fillColor('#555').text(`TDS is deducted under Section ${L.fees} of the ${L.act}${L.feesOld ? ` (Section ${L.feesOld} of the 1961 Act)` : ''}, reported in ${L.feesReturn}${L.feesReturnOld ? ` (earlier ${L.feesReturnOld})` : ''}, and certified in ${L.feesCert}; it will appear in your ${L.annualStatement} / AIS against PAN ${emp.pan ? emp.pan.toUpperCase() : '(not given)'}. ${c.fyBaseBefore ? `Fees credited earlier this ${L.year}: Rs ${inr(c.fyBaseBefore)}; TDS: Rs ${inr(c.fyTdsBefore)}.` : ''} This engagement is on a professional (contract for service) basis; PF, ESI and Professional Tax do not apply.`, left, y, { width });
  doc.fontSize(7.5).fillColor('#888').text('This is a computer-generated payment advice and does not require a signature.', left, doc.y + 14, { width, align: 'center' });
}

async function payslipsPdf(company, run, rows, { password } = {}) {
  // Optional password (e.g. PAN or date of birth) so only the employee can open it.
  const doc = new PDFDocument({ size: 'A4', margin: 40, ...(password ? { userPassword: password, ownerPassword: require('crypto').randomBytes(16).toString('hex'), pdfVersion: '1.7', permissions: { printing: 'highResolution', copying: true } } : {}) });
  rows.forEach((row, i) => { if (i) doc.addPage(); (row.result.kind === 'consultant' ? drawConsultantAdvice : drawPayslip)(doc, company, run, row); });
  if (!rows.length) doc.text('No employees in this run.');
  return collect(doc);
}

// ---- Letters ----
const DEFAULT_TEMPLATES = {
  offer: {
    title: 'Offer Letter',
    body: `Date: {{today}}

To,
{{name}}
{{address}}

Subject: Offer of Employment

Dear {{name}},

We are pleased to offer you the position of {{designation}} in the {{department}} department at {{companyName}}. Your expected date of joining is {{doj}}.

Your annual Cost to Company (CTC) will be Rs {{ctcAnnual}} ({{ctcWords}}), with a monthly gross salary of Rs {{monthlyGross}}. The detailed salary structure is annexed to this letter.

This offer is subject to verification of your documents and background. Please sign and return a copy of this letter as a token of your acceptance.

We look forward to welcoming you to the team.

For {{companyName}}


{{signatory}}
{{signatoryTitle}}`
  },
  appointment: {
    title: 'Appointment Letter',
    body: `Date: {{today}}

To,
{{name}} (Employee Code: {{code}})

Subject: Letter of Appointment

Dear {{name}},

With reference to your application and subsequent interview, you are appointed as {{designation}} in the {{department}} department of {{companyName}} with effect from {{doj}}, on the following terms:

1. Remuneration: Your monthly gross salary will be Rs {{monthlyGross}} (annual CTC Rs {{ctcAnnual}}), subject to statutory deductions.
2. Probation: You will be on probation for six months, which may be extended at the discretion of the management.
3. Statutory benefits: You will be covered under the Employees' Provident Fund and, where eligible, the Employees' State Insurance scheme, as per law.
4. Notice period: Either party may terminate this employment by giving the notice period applicable under company policy, or salary in lieu thereof.
5. You will be governed by the service rules and policies of the company as amended from time to time.

Please sign the duplicate copy of this letter in token of acceptance.

For {{companyName}}


{{signatory}}
{{signatoryTitle}}`
  },
  salary_certificate: {
    title: 'Salary Certificate',
    body: `Date: {{today}}

TO WHOMSOEVER IT MAY CONCERN

This is to certify that {{name}} (Employee Code: {{code}}) is employed with {{companyName}} as {{designation}} since {{doj}}.

The current monthly gross salary is Rs {{monthlyGross}} and the annual Cost to Company is Rs {{ctcAnnual}}.

This certificate is issued on the request of the employee for whatever purpose it may serve.

For {{companyName}}


{{signatory}}
{{signatoryTitle}}`
  },
  experience: {
    title: 'Experience Certificate',
    body: `Date: {{today}}

TO WHOMSOEVER IT MAY CONCERN

This is to certify that {{name}} (Employee Code: {{code}}) was employed with {{companyName}} from {{doj}} to {{exitDate}}. At the time of leaving, the designation held was {{designation}} in the {{department}} department.

During this tenure we found the work and conduct to be good. We wish {{name}} every success in future endeavours.

For {{companyName}}


{{signatory}}
{{signatoryTitle}}`
  },
  relieving: {
    title: 'Relieving Letter',
    body: `Date: {{today}}

To,
{{name}} (Employee Code: {{code}})

Subject: Relieving Letter

Dear {{name}},

This is with reference to your resignation. We confirm that you have been relieved from the services of {{companyName}} with effect from the close of working hours on {{exitDate}}.

Your full and final settlement will be processed as per company policy. We thank you for your contributions and wish you the very best.

For {{companyName}}


{{signatory}}
{{signatoryTitle}}`
  },
  nda: {
    title: 'Non-Disclosure and Confidentiality Agreement',
    body: `Date: {{today}}

This Non-Disclosure and Confidentiality Agreement is made between {{companyName}}, {{companyAddress}} (the "Company"), and {{name}}, Employee Code {{code}}, {{address}} (the "Employee"), who joins as {{designation}} with effect from {{doj}}.

1. Confidential Information means all non-public information the Employee receives or creates in the course of employment, including business plans, client and vendor details, pricing, financial data, employee and payroll data, software, designs, processes and trade secrets, in any form.

2. The Employee shall keep Confidential Information strictly confidential, use it only to perform their duties for the Company, and not disclose it to anyone outside the Company without written permission.

3. The Employee shall not copy, remove or transfer Company information to personal devices, personal email or cloud accounts, except as their duties require and as Company policy allows.

4. All work products, documents and intellectual property created by the Employee in the course of employment belong to the Company.

5. Personal data of clients, colleagues and others shall be handled only as permitted by Company policy and applicable law, including the Digital Personal Data Protection Act, 2023.

6. On leaving the Company, or whenever asked, the Employee shall return or destroy all Confidential Information and Company property in their possession.

7. These obligations continue during employment and after it ends, for as long as the information remains confidential.

8. A breach of this Agreement may lead to disciplinary action, including termination, and to legal action for damages and injunctive relief.

9. This Agreement is governed by the laws of India.

For {{companyName}}


{{signatory}}
{{signatoryTitle}}


Accepted by the Employee


Signature: ____________________    Date: ______________
{{name}}`
  },
  exit_undertaking: {
    title: 'Exit Undertaking — Confidentiality and Company Property',
    body: `Date: {{today}}

To,
{{companyName}}

I, {{name}} (Employee Code: {{code}}), {{designation}}, whose last working day is {{exitDate}}, confirm that:

1. I have returned all Company property in my possession, including laptop, ID card, access cards, documents and data storage devices.

2. I have not kept any copy of Company, client or employee information in any form, on any device or account.

3. I remain bound by the confidentiality obligations I accepted when joining, which continue after my employment ends.

4. I will not use Company information or contacts in a way that harms the Company.

5. My contact details for full and final settlement, PF and the TDS certificate (Form 130, earlier Form 16) are as recorded with the Company.


Signature: ____________________

Name: {{name}}`
  }
};

function letterVars(company, emp) {
  const monthlyGross = FIXED_COMPONENTS.reduce((s, c) => s + Number((emp.salary || {})[c.key] || 0), 0);
  const ctcAnnual = Number(emp.ctcAnnual) || monthlyGross * 12;
  const today = new Date().toISOString().slice(0, 10);
  return {
    today: fmtDate(today), name: emp.name || '', code: emp.code || '', designation: emp.designation || '',
    department: emp.department || '', doj: fmtDate(emp.doj), exitDate: fmtDate(emp.exitDate), address: emp.address || '', permanentAddress: emp.permanentAddress || emp.address || '',
    monthlyGross: inr(monthlyGross), ctcAnnual: inr(ctcAnnual), ctcWords: amountInWords(ctcAnnual),
    companyName: company.name || '', companyAddress: company.address || '',
    signatory: company.signatory || 'Authorised Signatory', signatoryTitle: company.signatoryTitle || 'Human Resources'
  };
}

function fillTemplate(text, vars) {
  return String(text).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

async function letterPdf(company, emp, type, salaryOpts = {}) {
  const tpl = (company.letterTemplates && company.letterTemplates[type]) || DEFAULT_TEMPLATES[type];
  if (!tpl) throw new Error('Unknown letter type');
  const doc = new PDFDocument({ size: 'A4', margin: 56 });
  companyHeader(doc, company, tpl.title);
  doc.font('Helvetica').fontSize(10.5).fillColor('#111').text(fillTemplate(tpl.body, letterVars(company, emp)), { align: 'left', lineGap: 3 });
  if (type === 'offer' || type === 'appointment') {
    doc.addPage();
    companyHeader(doc, company, 'Annexure — Salary Structure');
    drawSalaryTable(doc, emp, salaryOpts);
  }
  return collect(doc);
}

// Earnings → gross; employer PF/ESI → CTC; employee PF/ESI → take-home.
function drawSalaryTable(doc, emp, salaryOpts) {
  const s = SalaryCalc.describe(emp.salary || {}, salaryOpts);
  const line = (label, m, bold, indent) => {
    const y = doc.y;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').text(label, indent ? 92 : 80, y, { width: 170 });
    doc.text(inr(m), 260, y, { width: 100, align: 'right' }); doc.text(inr(m * 12), 380, y, { width: 100, align: 'right' });
    doc.moveDown(0.35);
  };
  const head = (label) => { doc.moveDown(0.3).font('Helvetica-Bold').fillColor('#555').fontSize(9).text(label, 80); doc.fillColor('#111').fontSize(10).moveDown(0.2); };
  doc.fontSize(10).font('Helvetica-Bold');
  let y = doc.y;
  doc.text('Component', 80, y); doc.text('Monthly (Rs)', 260, y, { width: 100, align: 'right' }); doc.text('Annual (Rs)', 380, y, { width: 100, align: 'right' });
  doc.moveDown(0.5);
  head('Earnings');
  FIXED_COMPONENTS.forEach((c) => { const v = Number((emp.salary || {})[c.key] || 0); if (v) line(c.label, v, false, true); });
  line('Gross Salary', s.gross, true);
  head('Employer contributions (part of CTC)');
  line('PF — employer share (12%)', s.employer.pf, false, true);
  if (s.employer.esi) line('ESI — employer share', s.employer.esi, false, true);
  if (s.employer.gratuity) line('Gratuity', s.employer.gratuity, false, true);
  line('Cost to Company (CTC)', s.gross + s.employer.total, true);
  head('Deductions from salary');
  line('PF — employee share (12%)', s.employee.pf, false, true);
  if (s.employee.esi) line('ESI — employee share (0.75%)', s.employee.esi, false, true);
  if (s.employee.gratuity) line('Gratuity (monthly, recovered)', s.employee.gratuity, false, true);
  for (const d of salaryOpts.recurringDeductions || []) line(d.label, d.amount, false, true);
  if ((salaryOpts.recurringDeductions || []).length) s.netMonthly -= salaryOpts.recurringDeductions.reduce((t, d) => t + d.amount, 0);
  line('Take-home before Professional Tax / TDS', s.netMonthly, true);
  doc.moveDown(1).font('Helvetica').fontSize(8.5).fillColor('#555').text('Professional Tax and income tax (TDS) are deducted as applicable under law. PF and ESI follow the statutory wage ceilings in force.', 80);
}

async function salaryStructurePdf(company, emp, salaryOpts = {}, effectiveFrom) {
  const doc = new PDFDocument({ size: 'A4', margin: 56 });
  companyHeader(doc, company, 'Salary Structure');
  doc.font('Helvetica').fontSize(10).fillColor('#111');
  doc.text(`Employee: ${emp.name} (${emp.code})${emp.designation ? `    Designation: ${emp.designation}` : ''}`);
  doc.text(`Date of joining: ${fmtDate(emp.doj)}${effectiveFrom ? `    Effective from: ${fmtDate(effectiveFrom)}` : ''}`);
  doc.moveDown();
  drawSalaryTable(doc, emp, salaryOpts);
  return collect(doc);
}

async function fnfPdf(company, emp, f, lastWorkingDay) {
  const doc = new PDFDocument({ size: 'A4', margin: 56 });
  companyHeader(doc, company, 'Full & Final Settlement Statement');
  doc.font('Helvetica').fontSize(10).fillColor('#111');
  doc.text(`Employee: ${emp.name} (${emp.code})    Designation: ${emp.designation || '-'}`);
  doc.text(`Date of Joining: ${fmtDate(emp.doj)}    Last Working Day: ${fmtDate(lastWorkingDay)}    Service: ${f.serviceYears} yrs (${f.serviceDays} days)`);
  doc.moveDown();
  const line = (k, v, bold) => { const y = doc.y; doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').text(k, 70, y); doc.text(inr(v), 360, y, { width: 120, align: 'right' }); doc.moveDown(0.4); };
  doc.font('Helvetica-Bold').text('Payable', 56); doc.moveDown(0.3);
  line(`Gratuity (${f.gratuityEligible ? `${f.gratuityYears} yrs x 15/26 x last Basic+DA` : 'not eligible — under 5 years'})`, f.gratuity);
  line('Leave encashment', f.leaveEncashment);
  line('Other payable (salary for the month, bonus, etc.)', f.otherPayable);
  line('Total payable', f.payable, true);
  doc.moveDown(0.5).font('Helvetica-Bold').text('Recoverable', 56); doc.moveDown(0.3);
  line('Notice period shortfall', f.noticeRecovery);
  line('Loan / advance outstanding', f.loanOutstanding);
  line('Other recoveries', f.otherRecoverable);
  line('Total recoverable', f.recoverable, true);
  doc.moveDown(0.5);
  line(f.netSettlement >= 0 ? 'Net amount payable to employee' : 'Net amount recoverable from employee', Math.abs(f.netSettlement), true);
  doc.font('Helvetica').fontSize(9).fillColor('#444').text(amountInWords(Math.abs(f.netSettlement)), 70);
  doc.moveDown(3).fillColor('#111').fontSize(10);
  const y = doc.y;
  doc.text('Employee signature', 70, y); doc.text(`For ${company.name || ''}`, 340, y);
  return collect(doc);
}

// Supporting documents for the accountant: a summary page, then one page per
// claim with its details and the receipt image.
async function receiptsPdf(company, items, { from, to } = {}) {
  const doc = new PDFDocument({ size: 'A4', margin: 40 });
  const period = `${from ? fmtDate(from) : 'start'} to ${to ? fmtDate(to) : 'date'}`;
  companyHeader(doc, company, `Reimbursement claims — ${period}`);
  const total = items.reduce((s, i) => s + Number(i.claim.amount), 0);
  doc.font('Helvetica').fontSize(9).fillColor('#111');
  const cols = [40, 95, 150, 270, 390, 470];
  let y = doc.y;
  const head = ['Claim', 'Date', 'Employee', 'Vendor', 'Nature', 'Amount (Rs)'];
  doc.font('Helvetica-Bold');
  head.forEach((t, i) => doc.text(t, cols[i], y, { width: i === 5 ? 85 : cols[i + 1] - cols[i] - 4, align: i === 5 ? 'right' : 'left' }));
  y += 14; doc.font('Helvetica');
  for (const { claim: c } of items) {
    if (y > doc.page.height - 60) { doc.addPage(); y = 40; }
    const cells = [c.claimNo, fmtDate(c.expenseDate), c.employeeName, c.merchant || '-', c.categoryLabel, inr(c.amount)];
    cells.forEach((t, i) => doc.text(String(t || ''), cols[i], y, { width: i === 5 ? 85 : cols[i + 1] - cols[i] - 4, align: i === 5 ? 'right' : 'left', height: 12, ellipsis: true }));
    y += 14;
  }
  doc.font('Helvetica-Bold').text('Total', cols[4], y + 4); doc.text(inr(total), cols[5], y + 4, { width: 85, align: 'right' });
  if (!items.length) doc.font('Helvetica').text('No claims in this period.', 40, y + 20);

  for (const { claim: c, file } of items) {
    doc.addPage();
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#111').text(`${c.claimNo} — ${c.employeeName} (${c.employeeCode || ''})`, 40, 40);
    doc.font('Helvetica').fontSize(9).fillColor('#333');
    doc.text(`Date: ${fmtDate(c.expenseDate)}    Vendor: ${c.merchant || '-'}${c.gstin ? `    GSTIN: ${c.gstin}` : ''}`);
    doc.text(`Nature: ${c.categoryLabel}  (Ledger: ${c.ledger})    Amount: Rs ${inr(c.amount)}`);
    if (c.purpose) doc.text(`Purpose: ${c.purpose}`);
    doc.text(`Status: ${c.status}${c.approvedBy ? `, approved by ${c.approvedBy}` : ''}${c.paidMonth ? `, paid ${c.paidVia === 'payroll' ? `with ${c.paidMonth} salary` : `on ${fmtDate(c.paidOn)}`}` : ''}${c.upiRef ? `    Ref: ${c.upiRef}` : ''}`);
    const top = doc.y + 10;
    if (file && /jpeg|png/.test(file.mime)) {
      try { doc.image(file.data, 40, top, { fit: [doc.page.width - 80, doc.page.height - top - 40], align: 'center' }); } catch (e) { doc.text('(Receipt image could not be read.)', 40, top); }
    } else doc.text('(No receipt image in a supported format.)', 40, top);
  }
  return collect(doc);
}

module.exports = { salaryStructurePdf, receiptsPdf, payslipsPdf, letterPdf, fnfPdf, DEFAULT_TEMPLATES, amountInWords, monthLabel };
