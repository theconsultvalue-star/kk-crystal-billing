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
  return async (method, url, body, extraHeaders = {}) => {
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
  // Another employee's view: client approves (correcting the category) — the system learns from it.
  assert.equal((await emp('POST', `${C}/claims/${c1.data.id}/approve`, {})).status, 403);
  assert.equal((await cust('POST', `${C}/claims/${c1.data.id}/approve`, { category: 'local_conveyance' })).status, 200);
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
