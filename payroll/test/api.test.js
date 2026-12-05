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
