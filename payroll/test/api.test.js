// End-to-end checks of logins and role permissions against a real server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.PAYROLL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'payroll-test-'));
process.env.MASTER_USERNAME = 'owner';
process.env.MASTER_PASSWORD = 'Master123!';
delete process.env.DATABASE_URL;
const { start } = require('../server');

let server, base;
test.before(async () => { server = await start(0); base = `http://localhost:${server.address().port}`; });
test.after(() => { server.close(); fs.rmSync(process.env.PAYROLL_DATA_DIR, { recursive: true, force: true }); });

// Tiny cookie-keeping client per user.
function client() {
  let cookie = '';
  const call = async (method, url, body, extraHeaders = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'X-Requested-With': 'payroll-app', 'Content-Type': 'application/json', Cookie: cookie, ...extraHeaders },
      body: body ? JSON.stringify(body) : undefined
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : await res.text();
    return { status: res.status, data };
  };
  call.cookie = () => cookie;
  return call;
}

const master = client(), staff = client(), cust = client(), other = client(), anon = client();
const ids = {};

test('API requires login', async () => {
  assert.equal((await anon('GET', '/api/companies')).status, 401);
  assert.equal((await anon('POST', '/api/login', { username: 'owner', password: 'wrong' })).status, 401);
});

test('master logs in and sets up companies and users', async () => {
  assert.equal((await master('POST', '/api/login', { username: 'OWNER', password: 'Master123!' })).status, 200);
  ids.c1 = (await master('POST', '/api/companies', { name: 'Client One Pvt Ltd' })).data.id;
  ids.c2 = (await master('POST', '/api/companies', { name: 'Client Two LLP' })).data.id;
  const weak = await master('POST', '/api/users', { name: 'X', username: 'xx1', role: 'staff', allCompanies: true, password: 'short' });
  assert.equal(weak.status, 400);
  assert.equal((await master('POST', '/api/users', { name: 'Neha (staff)', username: 'neha', role: 'staff', allCompanies: true, password: 'Staff1234' })).status, 200);
  assert.equal((await master('POST', '/api/users', { name: 'Client One', username: 'client1', role: 'client', companyIds: [ids.c1], password: 'Client1234' })).status, 200);
  const noScope = await master('POST', '/api/users', { name: 'Bad', username: 'bad', role: 'client', companyIds: [], password: 'Client1234' });
  assert.equal(noScope.status, 400);
});

test('new users must change their temporary password first', async () => {
  await staff('POST', '/api/login', { username: 'neha', password: 'Staff1234' });
  const blocked = await staff('GET', '/api/companies');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.mustChangePassword, true);
  assert.equal((await staff('POST', '/api/me/password', { currentPassword: 'Staff1234', newPassword: 'NehaStrong9' })).status, 200);
  assert.equal((await staff('GET', '/api/companies')).data.length, 2);

  await cust('POST', '/api/login', { username: 'client1', password: 'Client1234' });
  await cust('POST', '/api/me/password', { currentPassword: 'Client1234', newPassword: 'ClientOwn77' });
});

test('client sees only their own company', async () => {
  const list = (await cust('GET', '/api/companies')).data;
  assert.deepEqual(list.map((c) => c.id), [ids.c1]);
  assert.equal((await cust('GET', `/api/c/${ids.c2}/employees`)).status, 404);
});

test('staff runs payroll; client can view but not change it', async () => {
  const emp = await staff('POST', `/api/c/${ids.c1}/employees`, { code: 'E1', name: 'Ravi', doj: '2025-01-01', salary: { basic: 15000, hra: 5000 } });
  assert.equal(emp.status, 200);
  ids.e1 = emp.data.id;
  assert.equal((await cust('POST', `/api/c/${ids.c1}/employees`, { code: 'E2', name: 'X', doj: '2025-01-01' })).status, 403);
  assert.equal((await cust('PUT', `/api/c/${ids.c1}/employees/${ids.e1}`, { name: 'Changed' })).status, 403);

  const run = await staff('POST', `/api/c/${ids.c1}/runs`, { month: '2026-11' });
  assert.equal(run.status, 200);
  ids.run = run.data.id;
  assert.equal((await cust('GET', `/api/c/${ids.c1}/runs/${ids.run}`)).status, 200);
  assert.equal((await cust('POST', `/api/c/${ids.c1}/runs/${ids.run}/finalize`)).status, 403);
  assert.equal((await staff('POST', `/api/c/${ids.c1}/runs/${ids.run}/finalize`)).status, 200);
  // Only master can reopen a finalized payroll.
  assert.equal((await staff('POST', `/api/c/${ids.c1}/runs/${ids.run}/reopen`)).status, 403);
  assert.equal((await master('POST', `/api/c/${ids.c1}/runs/${ids.run}/reopen`)).status, 200);
});

test('employee personal details, PF/ESI joining dates and nominees', async () => {
  const base = { code: 'E9', name: 'Sita Rao', doj: '2025-04-01' };
  const ok = await staff('POST', `/api/c/${ids.c1}/employees`, {
    ...base, motherName: 'Lakshmi Rao', bloodGroup: 'b positive', maritalStatus: 'married', religion: 'hindu', category: 'gen',
    pfJoinDate: '2025-04-01', esiJoinDate: '2025-04-10',
    nominees: [{ name: 'Ravi Rao', relationship: 'spouse', dob: '1990-02-02', sharePercent: 60 }, { name: 'Anu Rao', relationship: 'Daughter', sharePercent: 40 }]
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.bloodGroup, 'B+');
  assert.equal(ok.data.category, 'General');
  assert.equal(ok.data.maritalStatus, 'Married');
  assert.equal(ok.data.nominees[0].relationship, 'Spouse');
  const over = await staff('PUT', `/api/c/${ids.c1}/employees/${ok.data.id}`, { nominees: [{ name: 'A', sharePercent: 70 }, { name: 'B', sharePercent: 50 }] });
  assert.equal(over.status, 400);
  const early = await staff('PUT', `/api/c/${ids.c1}/employees/${ok.data.id}`, { pfJoinDate: '2025-01-01' });
  assert.equal(early.status, 400);
  const csv = await cust('GET', `/api/c/${ids.c1}/employees/export.csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.data, /Nominee 2 Name/);
  assert.match(csv.data, /Lakshmi Rao/);
  const imp = await staff('POST', `/api/c/${ids.c1}/employees/import`, { csv:
    'code,name,doj,motherName,bloodGroup,category,pfJoinDate,esiJoinDate,nomineeName,nomineeRelation\nE10,Mohan,01-05-2025,Kamla,O -ve,sc,01-05-2025,15-05-2025,Geeta,Mother\n' });
  assert.equal(imp.data.imported, 1, JSON.stringify(imp.data));
  const mohan = (await staff('GET', `/api/c/${ids.c1}/employees`)).data.find((e) => e.code === 'E10');
  assert.equal(mohan.bloodGroup, 'O-');
  assert.equal(mohan.category, 'SC');
  assert.equal(mohan.esiJoinDate, '2025-05-15');
  assert.equal(mohan.nominees[0].sharePercent, 100);
});

test('client can record leave and raise/reply to tickets, but not approve', async () => {
  const leave = await cust('POST', `/api/c/${ids.c1}/leaves`, { employeeId: ids.e1, type: 'CL', from: '2026-12-08', to: '2026-12-08' });
  assert.equal(leave.status, 200);
  assert.equal((await cust('POST', `/api/c/${ids.c1}/leaves/${leave.data.id}/approve`)).status, 403);
  assert.equal((await staff('POST', `/api/c/${ids.c1}/leaves/${leave.data.id}/approve`)).status, 200);

  const t = await cust('POST', `/api/c/${ids.c1}/tickets`, { subject: 'Payslip query' });
  assert.equal(t.status, 200);
  const reply = await cust('POST', `/api/c/${ids.c1}/tickets/${t.data.id}/comments`, { text: 'Please check basic', by: 'spoofed' });
  assert.equal(reply.data.comments[0].by, 'Client One (client)');
  assert.equal((await cust('PUT', `/api/c/${ids.c1}/tickets/${t.data.id}`, { status: 'closed' })).status, 403);
});

test('reimbursement claims: employee login, OCR suggestion, approval learning, payroll and accountant sheet', async () => {
  const emp = client();
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const png2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
  const C = `/api/c/${ids.c1}`;
  // An employee login needs a linked employee, and can only claim once enabled.
  assert.equal((await master('POST', '/api/users', { name: 'Ravi', username: 'ravi', role: 'employee', password: 'Ravi12345' })).status, 400);
  assert.equal((await master('POST', '/api/users', { name: 'Ravi', username: 'ravi', role: 'employee', employeeId: ids.e1, password: 'Ravi12345' })).status, 200);
  await emp('POST', '/api/login', { username: 'ravi', password: 'Ravi12345' });
  await emp('POST', '/api/me/password', { currentPassword: 'Ravi12345', newPassword: 'RaviOwn123' });
  assert.equal((await emp('GET', `${C}/employees`)).status, 403);
  assert.equal((await emp('GET', `${C}/runs`)).status, 403);
  assert.equal((await emp('GET', `/api/c/${ids.c2}/my/info`)).status, 404);
  assert.equal((await emp('GET', `${C}/my/info`)).data.reimbursementAllowed, false);
  const ocrText = 'Uber\nTrip with Uber\nTotal ₹ 342.50\n10 Nov 2026\nPaid to Uber India Systems Pvt Ltd';
  const claim = { image: png, ocrText, amount: 342.5, expenseDate: '2026-11-10', merchant: 'Uber India Systems Pvt Ltd', category: 'local_conveyance', purpose: 'Client visit' };
  assert.equal((await emp('POST', `${C}/my/claims`, claim)).status, 400);
  assert.equal((await master('PUT', `${C}/employees/${ids.e1}`, { reimbursementAllowed: true, reimbursementLimit: 5000 })).status, 200);

  const a = (await emp('POST', `${C}/my/claims/analyse`, { ocrText })).data;
  assert.equal(a.amount, 342.5);
  assert.equal(a.category, 'local_conveyance');
  const c1 = await emp('POST', `${C}/my/claims`, { ...claim, category: 'travel', purpose: 'Meeting at ABC Ltd' });
  assert.equal(c1.status, 200);
  assert.equal(c1.data.claimNo, 'RB-0001');
  // Same screenshot twice is refused.
  assert.equal((await emp('POST', `${C}/my/claims`, claim)).status, 400);
  // Only master / staff approve, and only after confirming every check on the bill.
  assert.equal((await emp('POST', `${C}/claims/${c1.data.id}/approve`, {})).status, 403);
  assert.equal((await cust('POST', `${C}/claims/${c1.data.id}/approve`, { category: 'local_conveyance' })).status, 403);
  assert.equal((await cust('POST', `${C}/claims/${c1.data.id}/reject`, { remark: 'no' })).status, 403);
  const meta = (await staff('GET', `${C}/claims/meta`)).data;
  assert.equal(meta.canApprove, true);
  const allTicked = Object.fromEntries(meta.checks.map((k) => [k.key, true]));
  const partly = await staff('POST', `${C}/claims/${c1.data.id}/approve`, { category: 'local_conveyance', checks: { ...allTicked, amountMatches: false } });
  assert.equal(partly.status, 400);
  assert.match(partly.data.error, /amount matches/);
  assert.equal((await staff('POST', `${C}/claims/${c1.data.id}/reject`, {})).status, 400); // reason needed
  const ok = await staff('POST', `${C}/claims/${c1.data.id}/approve`, { category: 'local_conveyance', checks: allTicked });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.checks.by, 'Neha (staff)');
  assert.equal(ok.data.checks.items.length, meta.checks.length);
  const learned = (await emp('POST', `${C}/my/claims/analyse`, { ocrText: 'UBER INDIA SYSTEMS PVT LTD\nTotal 210\n2 Dec 2026' })).data;
  assert.equal(learned.source, 'learned');
  assert.equal(learned.category, 'local_conveyance');
  assert.equal(learned.purpose, 'Meeting at ABC Ltd');
  // A second claim can be withdrawn while pending; files are private to their owner.
  const c2 = (await emp('POST', `${C}/my/claims`, { ...claim, image: png2, ocrText: '', amount: 90, merchant: 'Cafe', category: 'food' })).data;
  const file = await fetch(`${base}${C}/files/${c2.fileId}`, { headers: { Cookie: '' } });
  assert.equal(file.status, 401);
  assert.equal((await emp('DELETE', `${C}/my/claims/${c2.id}`)).status, 200);

  // Approved claims flow into the draft payroll and are marked paid on finalize.
  const run = (await master('GET', `${C}/runs/${ids.run}`)).data;
  const row = run.rows.find((r) => r.employeeId === ids.e1);
  assert.equal(row.input.reimbursement, 343); // salary figures are whole rupees
  assert.deepEqual(row.claimIds, [c1.data.id]);
  assert.equal((await master('POST', `${C}/runs/${ids.run}/finalize`)).status, 200);
  const mine = (await emp('GET', `${C}/my/claims`)).data;
  assert.equal(mine[0].status, 'paid');
  assert.equal(mine[0].paidMonth, '2026-11');

  const sheet = await master('GET', `${C}/claims/export.csv?from=2026-11-01&to=2026-11-30`);
  assert.equal(sheet.status, 200);
  assert.match(sheet.data, /RB-0001/);
  assert.match(sheet.data, /Ravi/);
  assert.match(sheet.data, /Conveyance Expenses/);
  const pdf = await fetch(`${base}${C}/claims/receipts.pdf`, { headers: { Cookie: '' } });
  assert.equal(pdf.status, 401);
  assert.equal((await master('POST', `${C}/runs/${ids.run}/reopen`)).status, 200);
  assert.equal((await emp('GET', `${C}/my/claims`)).data[0].status, 'approved');
});

test('salary rights, formula setup, back-dated revision arrears and statutory limits', async () => {
  const C = `/api/c/${ids.c2}`;
  const setup = { mode: 'formula', totalType: 'gross', total: 30000 };
  // Staff without salary rights can add the employee but not set salary.
  assert.equal((await staff('POST', `${C}/employees`, { code: 'S1', name: 'Meera', doj: '2026-08-01', salarySetup: setup })).status, 403);
  const users = (await master('GET', '/api/users')).data;
  const neha = users.find((u) => u.username === 'neha');
  assert.equal((await master('PUT', `/api/users/${neha.id}`, { canEditSalary: true })).status, 200);
  assert.equal((await staff('GET', '/api/me')).data.canEditSalary, true);
  const emp = await staff('POST', `${C}/employees`, { code: 'S1', name: 'Meera', doj: '2026-08-01', email: 'meera@example.com', phone: '98765 43210', salarySetup: setup });
  assert.equal(emp.status, 200);
  // Default formulas: Basic 50%, HRA 40% of Basic, LTA 15.625% of Basic, Special = balance.
  assert.deepEqual({ b: emp.data.salary.basic, h: emp.data.salary.hra, l: emp.data.salary.lta, s: emp.data.salary.special }, { b: 15000, h: 6000, l: 2344, s: 6656 });
  const eid = emp.data.id;
  // Editing the employee never changes salary directly.
  await staff('PUT', `${C}/employees/${eid}`, { salary: { basic: 1 }, designation: 'Analyst' });
  assert.equal((await staff('GET', `${C}/employees`)).data.find((e) => e.id === eid).salary.basic, 15000);
  // Bad formulas are refused.
  assert.equal((await staff('POST', `${C}/employees/${eid}/salary-revisions`, { effectiveFrom: '2026-09-01', total: 36000, formulas: { basic: 'HRA * 2' } })).status, 400);
  // Basic as % of CTC and rounding of Special, through the API (preview, not saved).
  const pv = (await staff('POST', `${C}/salary/preview`, { total: 2300000, totalType: 'ctc', formulas: { basic: 'CTC * 50%', hra: 'BASIC * 50%', special: 'BALANCE' }, rounding: { balance: 'down:100' } })).data;
  assert.equal(pv.salary.basic, 95833);
  assert.equal(pv.salary.special % 100, 0);
  // Company rounding setting is cleaned and kept.
  const co = (await master('PUT', `/api/companies/${ids.c2}`, { salaryRounding: { components: 'down', balance: 'up:10' } })).data;
  assert.deepEqual(co.salaryRounding, { components: 'down', balance: { mode: 'up', to: 10 } });
  await master('PUT', `/api/companies/${ids.c2}`, { salaryRounding: {} });

  for (const m of ['2026-09', '2026-10']) {
    const r = await staff('POST', `${C}/runs`, { month: m });
    assert.equal(r.status, 200);
    assert.equal((await staff('POST', `${C}/runs/${r.data.id}/finalize`)).status, 200);
  }
  // Increment decided later, effective from September: arrears for Sep + Oct.
  const rev = await staff('POST', `${C}/employees/${eid}/salary-revisions`, { effectiveFrom: '2026-09-01', mode: 'formula', totalType: 'gross', total: 36000, note: 'Increment' });
  assert.equal(rev.status, 200);
  assert.equal(rev.data.salary.basic, 18000);
  assert.equal(rev.data.salaryRevisions.length, 2);
  const nov = (await staff('POST', `${C}/runs`, { month: '2026-11' })).data;
  const row = nov.rows.find((r) => r.employeeId === eid);
  assert.equal(row.input.arrears, 6000);      // (18000 - 15000) x 2 months
  assert.equal(row.input.arrearsOther, 6000); // HRA + special difference x 2
  assert.equal(row.result.pf.epfWages, 24000); // ₹25,000 ceiling from Oct 2026
  assert.equal(row.result.pf.employee, 2880);
  assert.equal((await staff('POST', `${C}/runs/${nov.id}/finalize`)).status, 200);
  const dec = (await staff('POST', `${C}/runs`, { month: '2026-12' })).data;
  assert.equal(dec.rows.find((r) => r.employeeId === eid).input.arrears || 0, 0); // already paid
  // The salary sheet is view-only for clients.
  assert.equal((await cust('POST', `/api/c/${ids.c1}/employees/${ids.e1}/salary-revisions`, { effectiveFrom: '2026-12-01', total: 50000 })).status, 403);
  assert.equal((await cust('GET', `/api/c/${ids.c1}/employees/${ids.e1}/salary`)).data.canEdit, false);

  // Statutory limits: everyone can read, only master can change.
  const lim = (await staff('GET', '/api/statutory')).data;
  assert.equal(lim.rows.find((r) => r.from === '2026-10').pfCeiling, 25000);
  assert.equal((await staff('PUT', '/api/statutory', { rows: lim.rows })).status, 403);
  const rows = [...lim.rows, { ...lim.rows[1], from: '2027-01', pfCeiling: 30000, note: 'test' }];
  assert.equal((await master('PUT', '/api/statutory', { rows })).status, 200);
  const jan = (await staff('POST', `${C}/runs`, { month: '2027-01' })).data;
  assert.equal(jan.limits.pfCeiling, 30000);
  assert.equal((await master('DELETE', '/api/statutory')).status, 200);
  ids.meera = eid;
});

test('joining and exit documents: secure link, email fallback, WhatsApp', async () => {
  const C = `/api/c/${ids.c2}`;
  assert.equal((await master('PUT', `/api/companies/${ids.c2}`, { docCc: 'hr@example.com, boss@example.com' })).status, 200);
  assert.equal((await master('PUT', `/api/companies/${ids.c2}`, { docCc: 'not-an-email' })).status, 400);
  // Payslip with a separate reimbursement section renders.
  const runs = (await staff('GET', `${C}/runs`)).data;
  const slip = await fetch(`${base}${C}/runs/${runs[0].id}/payslips.pdf`, { headers: { Cookie: '' } });
  assert.equal(slip.status, 401);
  const info = (await staff('GET', `${C}/employees/${ids.meera}/documents`)).data;
  assert.equal(info.cc, 'hr@example.com, boss@example.com');
  assert.deepEqual(info.packs.joining.docs.map((d) => d.key), ['offer', 'appointment', 'nda']);
  assert.equal(info.emailConfigured, false);
  const sent = await staff('POST', `${C}/employees/${ids.meera}/documents/send`, { pack: 'joining', to: info.to, cc: info.cc, whatsapp: info.whatsapp, subject: info.subjects.joining, message: info.messages.joining });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.emailSent, false);
  assert.match(sent.data.mailtoUrl, /^mailto:meera%40example\.com\?cc=hr%40example\.com/);
  assert.match(sent.data.waUrl, /^https:\/\/wa\.me\/919876543210\?text=/);
  // The link works without logging in and lists the PDFs.
  const page = await fetch(sent.data.link);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Non-Disclosure/);
  const pdfUrl = html.match(/href="(\/d\/[^"]+\/[^"]+)"/)[1];
  const file = await fetch(base + pdfUrl);
  assert.equal(file.headers.get('content-type'), 'application/pdf');
  assert.equal((await fetch(`${base}/d/${'x'.repeat(43)}`)).status, 404);
  // Exit pack needs an exit date; clients can't send.
  assert.equal((await staff('POST', `${C}/employees/${ids.meera}/documents/send`, { pack: 'exit', to: info.to })).status, 400);
  await staff('PUT', `${C}/employees/${ids.meera}`, { exitDate: '2026-12-31' });
  const exit = await staff('POST', `${C}/employees/${ids.meera}/documents/send`, { pack: 'exit', to: info.to, fnf: { otherPayable: 36000 } });
  assert.equal(exit.status, 200);
  assert.equal((await cust('POST', `/api/c/${ids.c1}/employees/${ids.e1}/documents/send`, { pack: 'joining' })).status, 403);
  const log = (await staff('GET', `${C}/employees/${ids.meera}/documents`)).data.log;
  assert.equal(log.length, 2);
});

test('documents on file: upload, checks, ZIP, email any mix incl. salary structure', async () => {
  const C = `/api/c/${ids.c2}`;
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const fakePdf = `data:application/pdf;base64,${Buffer.from('not really a pdf').toString('base64')}`;
  const realPdf = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n%%EOF').toString('base64')}`;
  assert.equal((await staff('POST', `${C}/employees/${ids.meera}/files`, { type: 'aadhaar', data: fakePdf })).status, 400);
  const a = await staff('POST', `${C}/employees/${ids.meera}/files`, { type: 'aadhaar', data: realPdf, fileName: 'aadhar scan.pdf' });
  assert.equal(a.status, 200);
  assert.equal(a.data.stage, 'joining');
  assert.equal(a.data.fileName, 'S1_Aadhaar_card.pdf');
  const photo = await staff('POST', `${C}/employees/${ids.meera}/files`, { type: 'photo', data: png });
  assert.equal(photo.status, 200);
  assert.equal((await staff('POST', `${C}/employees/${ids.meera}/files`, { type: 'resignation', data: realPdf })).data.stage, 'exit');
  assert.equal((await cust('POST', `/api/c/${ids.c1}/employees/${ids.e1}/files`, { type: 'pan', data: realPdf })).status, 403);
  const list = (await staff('GET', `${C}/employees/${ids.meera}/files`)).data;
  assert.equal(list.length, 3);
  const one = await fetch(`${base}${C}/employees/${ids.meera}/files/${photo.data.id}`);
  assert.equal(one.status, 401); // needs login
  const zipRes = await staff('GET', `${C}/employees/${ids.meera}/files.zip?stage=joining`);
  assert.equal(zipRes.status, 200);
  assert.match(zipRes.data, /Joining\/S1_Aadhaar_card\.pdf/);
  assert.doesNotMatch(zipRes.data, /Exit\//);
  // Email a mix: salary structure + Aadhaar on file, to someone other than the employee.
  const info = (await staff('GET', `${C}/employees/${ids.meera}/documents`)).data;
  const keys = info.packs.custom.docs.map((d) => d.key);
  assert.ok(keys.includes('salary_structure') && keys.includes(`upload:${a.data.id}`));
  const sent = await staff('POST', `${C}/employees/${ids.meera}/documents/send`, { pack: 'custom', docs: ['salary_structure', `upload:${a.data.id}`, 'upload:not-mine'], to: 'bank@example.com', subject: 'Docs', message: 'Hi' });
  assert.equal(sent.status, 200);
  const page = await (await fetch(sent.data.link)).text();
  assert.match(page, /Salary Structure/);
  assert.match(page, /Aadhaar card/);
  assert.equal((await staff('DELETE', `${C}/employees/${ids.meera}/files/${photo.data.id}`)).status, 200);
  assert.equal((await staff('GET', `${C}/employees/${ids.meera}/files`)).data.length, 2);
});

test('payslips emailed to everyone after checks, with optional password', async () => {
  const http = require('http');
  const got = [];
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { got.push(JSON.parse(body)); res.writeHead(201, { 'Content-Type': 'application/json' }); res.end('{"messageId":"x"}'); });
  });
  await new Promise((r) => mock.listen(0, r));
  Object.assign(process.env, { BREVO_API_KEY: 'test', MAIL_FROM: 'hr@example.com', BREVO_API_URL: `http://localhost:${mock.address().port}/`, PAYSLIP_EMAIL_GAP_MS: '0' });
  try {
    const C = `/api/c/${ids.c2}`;
    const runs = (await staff('GET', `${C}/runs`)).data;
    const nov = runs.find((r) => r.month === '2026-11');
    const dec = runs.find((r) => r.month === '2026-12');
    assert.equal((await staff('POST', `${C}/runs/${dec.id}/payslip-email`, {})).status, 400); // draft
    const pan = (await staff('GET', `${C}/runs/${nov.id}/payslip-email?password=pan`)).data;
    assert.equal(pan.ready, 0);
    assert.match(pan.rows[0].reasons.join(), /PAN missing/);
    await staff('PUT', `${C}/employees/${ids.meera}`, { dob: '1995-07-04' });
    const check = (await staff('GET', `${C}/runs/${nov.id}/payslip-email?password=dob`)).data;
    assert.equal(check.ready, 1);
    assert.equal((await cust('POST', `/api/c/${ids.c1}/runs/${ids.run}/payslip-email`, {})).status, 403);
    const start = await staff('POST', `${C}/runs/${nov.id}/payslip-email`, { password: 'dob', message: 'Dear {name}, your payslip.' });
    assert.equal(start.status, 200);
    for (let i = 0; i < 50 && (await staff('GET', `${C}/runs/${nov.id}/payslip-email`)).data.job.running; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(got.length, 1);
    assert.equal(got[0].to[0].email, 'meera@example.com');
    assert.match(got[0].textContent, /Dear Meera, your payslip/);
    assert.match(got[0].textContent, /DDMMYYYY/);
    const att = Buffer.from(got[0].attachment[0].content, 'base64');
    assert.equal(got[0].attachment[0].name, 'Payslip_S1_2026-11.pdf');
    assert.match(att.toString('latin1'), /\/Encrypt/);
    // Not sent twice unless asked.
    const after = (await staff('GET', `${C}/runs/${nov.id}/payslip-email?password=dob`)).data;
    assert.equal(after.ready, 0);
    assert.match(after.rows[0].reasons.join(), /Already emailed/);
    assert.equal((await staff('GET', `${C}/runs/${nov.id}/payslip-email?password=dob&resend=1`)).data.ready, 1);
  } finally {
    for (const k of ['BREVO_API_KEY', 'MAIL_FROM', 'BREVO_API_URL', 'PAYSLIP_EMAIL_GAP_MS']) delete process.env[k];
    mock.close();
  }
});

test('payslip download (one, several as ZIP), fixed deductions and employee self-service', async () => {
  const C = `/api/c/${ids.c2}`;
  const runs = (await staff('GET', `${C}/runs`)).data;
  const nov = runs.find((r) => r.month === '2026-11');
  // Fixed monthly deductions and fixed TDS are saved and validated.
  assert.equal((await staff('PUT', `${C}/employees/${ids.meera}`, { recurringDeductions: [{ label: '', amount: 100 }] })).status, 400);
  const saved = (await staff('PUT', `${C}/employees/${ids.meera}`, { recurringDeductions: [{ label: 'Health insurance', amount: 396 }], tdsMonthly: '' })).data;
  assert.deepEqual(saved.recurringDeductions, [{ label: 'Health insurance', amount: 396 }]);
  assert.equal(saved.tdsMonthly, '');
  const dec = runs.find((r) => r.month === '2026-12');
  const decRow = (await staff('GET', `${C}/runs/${dec.id}`)).data.rows.find((r) => r.employeeId === ids.meera);
  assert.equal(decRow.result.deductions.recurring, 396);

  const get = async (url) => { const r = await fetch(base + url, { headers: { Cookie: staff.cookie() } }); return { status: r.status, type: r.headers.get('content-type'), disp: r.headers.get('content-disposition'), buf: Buffer.from(await r.arrayBuffer()) }; };
  const one = await get(`${C}/runs/${nov.id}/payslips.pdf?employee=${ids.meera}&download=1`);
  assert.equal(one.status, 200);
  assert.match(one.disp, /^attachment; filename="Payslip_S1_Meera/);
  assert.equal(one.buf.subarray(0, 4).toString(), '%PDF');
  const z = await get(`${C}/runs/${nov.id}/payslips.zip`);
  assert.equal(z.status, 200);
  assert.equal(z.buf.readUInt32LE(0), 0x04034b50);
  assert.match(z.buf.toString('latin1'), /Payslip_S1_Meera[^"]*\.pdf/);
  assert.equal((await get(`${C}/runs/${nov.id}/payslips.pdf?employee=nobody`)).status, 404);

  // The employee sees and downloads only their own finalized payslips.
  assert.equal((await master('POST', '/api/users', { name: 'Meera', username: 'meera', role: 'employee', employeeId: ids.meera, password: 'Meera12345' })).status, 200);
  const me = client();
  await me('POST', '/api/login', { username: 'meera', password: 'Meera12345' });
  await me('POST', '/api/me/password', { currentPassword: 'Meera12345', newPassword: 'MeeraOwn123' });
  const mine = (await me('GET', `${C}/my/payslips`)).data;
  assert.equal(mine[0].month, '2026-11'); // newest first; December is still a draft
  assert.ok(!mine.some((p) => p.month === '2026-12'));
  const pdfRes = await me('GET', `${C}/my/payslips/${nov.id}.pdf`);
  assert.equal(pdfRes.status, 200);
  assert.equal((await me('GET', `${C}/my/payslips/${dec.id}.pdf`)).status, 404);
  assert.equal((await me('GET', `${C}/runs/${nov.id}/payslips.pdf`)).status, 403);
});

test('consultants (194J) and approved claims paid with salary or fees, even after exit', async () => {
  const C = `/api/c/${ids.c2}`;
  // Fee needs salary rights; staff Neha has them by now, a client does not.
  const c = await staff('POST', `${C}/employees`, { code: 'K1', name: 'Kavya Consultant', doj: '2026-12-01', engagementType: 'consultant', monthlyFee: 80000, pan: 'ABCDE1234F', tds194jType: 'professional', gstPercent: 18, gstin: '29ABCDE1234F1Z5', email: 'kavya@example.com', reimbursementAllowed: true });
  assert.equal(c.status, 200);
  assert.equal(c.data.feeHistory.length, 1);
  assert.equal((await staff('POST', `${C}/employees`, { code: 'K2', name: 'Bad GST', doj: '2026-12-01', engagementType: 'consultant', gstin: '123' })).status, 400);
  // Claim by the consultant, approved after checks.
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const claim = (await staff('POST', `${C}/claims`, { employeeId: c.data.id, image: png, ocrText: '', amount: 1500, expenseDate: '2026-12-03', merchant: 'Ola', category: 'local_conveyance', purpose: 'Client visit' })).data;
  const checks = Object.fromEntries((await staff('GET', `${C}/claims/meta`)).data.checks.map((k) => [k.key, true]));
  assert.equal((await staff('POST', `${C}/claims/${claim.id}/approve`, { checks })).status, 200);
  // An employee who left in October with an approved claim still gets it paid in December.
  const meera = (await staff('GET', `${C}/employees`)).data.find((e) => e.id === ids.meera);
  const left = (await staff('POST', `${C}/employees`, { code: 'X9', name: 'Left Earlier', doj: '2026-01-01', exitDate: '2026-10-31', reimbursementAllowed: true })).data;
  const old = (await staff('POST', `${C}/claims`, { employeeId: left.id, image: png.replace('A60e6kg', 'A60e6kh'), ocrText: 'x', amount: 700, expenseDate: '2026-10-20', merchant: 'Cafe', category: 'food', purpose: 'Team lunch' })).data;
  assert.ok(old.id, JSON.stringify(old));
  assert.equal((await staff('POST', `${C}/claims/${old.id}/approve`, { checks })).status, 200);

  const runs = (await staff('GET', `${C}/runs`)).data;
  const dec = runs.find((r) => r.month === '2026-12');
  const run = (await staff('GET', `${C}/runs/${dec.id}`)).data;
  const k = run.rows.find((r) => r.employeeId === c.data.id).result;
  assert.equal(k.kind, 'consultant');
  assert.equal(k.consultancy.fee, 80000);
  assert.equal(k.gst, 14400);
  assert.equal(k.tds, 8000);
  assert.equal(k.earnings.reimbursement, 1500);
  assert.equal(k.net, 80000 + 14400 - 8000 + 1500);
  const x = run.rows.find((r) => r.employeeId === left.id);
  assert.equal(x.offRolls, true);
  assert.equal(x.result.net, 700);
  assert.equal(run.totals.tds194j, 8000);
  assert.ok(meera);
  // Reports keep salary and consultancy apart.
  const reg = (await staff('GET', `${C}/runs/${dec.id}/export/register.csv`)).data;
  assert.ok(!reg.includes('Kavya'));
  const cons = (await staff('GET', `${C}/runs/${dec.id}/export/consultants.csv`)).data;
  assert.match(cons, /Kavya Consultant,ABCDE1234F,29ABCDE1234F1Z5,393\(1\) — professional services,80000/);
  // Income-tax Act, 2025 references (Dec 2026), with the old section alongside.
  const tds = (await staff('GET', `${C}/runs/${dec.id}/export/tds.csv`)).data;
  assert.match(tds, /Section \(Income-tax Act, 2025\)/);
  assert.match(tds, /Kavya Consultant,ABCDE1234F,393\(1\),194J,Form 140/);
  const pdf = await fetch(`${base}${C}/runs/${dec.id}/payslips.pdf?employee=${c.data.id}&download=1`, { headers: { Cookie: staff.cookie() } });
  assert.match(pdf.headers.get('content-disposition'), /Fee_Statement_K1/);
  // Finalizing marks both claims paid.
  assert.equal((await staff('POST', `${C}/runs/${dec.id}/finalize`)).status, 200);
  // Payment date and UTR can be added after finalizing; a client login cannot.
  const pay = await staff('PUT', `${C}/runs/${dec.id}/payment`, { date: '2027-01-05', refs: { [c.data.id]: 'UTR123', nobody: 'X' } });
  assert.equal(pay.status, 200);
  assert.deepEqual(pay.data.payment.refs, { [c.data.id]: 'UTR123' });
  assert.equal((await staff('PUT', `${C}/runs/${dec.id}/payment`, { date: '5-1-2027' })).status, 400);
  assert.equal((await cust('PUT', `/api/c/${ids.c1}/runs/x/payment`, { date: '2027-01-05' })).status, 403);
  const upd = await staff('PUT', `${C}/employees/${c.data.id}`, { feeEngagement: 'Bogus', billingBasis: 'Monthly', natureOfService: 'Legal advisory' });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.feeEngagement, 'Retainer');
  assert.equal(upd.data.natureOfService, 'Legal advisory');
  const paid = (await staff('GET', `${C}/claims?status=paid`)).data.map((p) => p.id);
  assert.ok(paid.includes(claim.id) && paid.includes(old.id));
  // A client login cannot set a fee.
  assert.equal((await cust('POST', `/api/c/${ids.c1}/employees`, { code: 'K3', name: 'No', doj: '2026-12-01', engagementType: 'consultant', monthlyFee: 1 })).status, 403);
});

test('only master manages users, companies and backups', async () => {
  assert.equal((await staff('GET', '/api/users')).status, 403);
  assert.equal((await staff('POST', '/api/companies', { name: 'Nope' })).status, 403);
  assert.equal((await staff('DELETE', `/api/companies/${ids.c2}`)).status, 403);
  assert.equal((await staff('GET', '/api/backup')).status, 403);
  assert.equal((await cust('PUT', `/api/companies/${ids.c1}`, { name: 'Hacked' })).status, 403);
  const backup = await master('GET', '/api/backup');
  assert.equal(backup.status, 200);
  assert.equal(backup.data.data.companies.length, 2);
  assert.equal((await master('POST', '/api/restore', { backup: backup.data })).status, 200);
  const audit = (await master('GET', '/api/audit')).data;
  assert.ok(audit.some((a) => a.action.includes('/finalize') && a.username === 'neha'));
  assert.ok(audit.some((a) => a.action === 'login failed'));
});

test('disabling a login ends its session; last master is protected', async () => {
  const users = (await master('GET', '/api/users')).data;
  const neha = users.find((u) => u.username === 'neha');
  const owner = users.find((u) => u.username === 'owner');
  assert.equal((await master('PUT', `/api/users/${neha.id}`, { active: false })).status, 200);
  assert.equal((await staff('GET', '/api/companies')).status, 401);
  assert.equal((await master('PUT', `/api/users/${owner.id}`, { role: 'staff', allCompanies: true })).status, 400);
});

test('changes without the app header are rejected (CSRF guard)', async () => {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 403);
});

test('repeated wrong passwords lock the login for a while', async () => {
  for (let i = 0; i < 5; i++) await other('POST', '/api/login', { username: 'client1', password: 'nope' });
  const r = await other('POST', '/api/login', { username: 'client1', password: 'ClientOwn77' });
  assert.equal(r.status, 429);
});
