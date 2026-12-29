// Multi-company payroll, statutory compliance (PF/ESI/PT/LWF/TDS) and HR desk,
// with role-based logins (master / staff / client).
// Run with: npm start   (default http://localhost:4322)
const path = require('path');
const express = require('express');
const db = require('./db');
const store = require('./store');
const auth = require('./auth');
const engine = require('./engine');
const reports = require('./reports');
const pdf = require('./pdf');
const expenses = require('./expenses');
const SalaryCalc = require('./public/salary.js');
const docs = require('./docs');
const { zip } = require('./zip');

const app = express();
const PORT = process.env.PORT || process.env.PAYROLL_PORT || 4322;
app.set('trust proxy', 1); // behind the host's HTTPS proxy: real client IP + req.secure
app.disable('x-powered-by');

// ---- security headers ----
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});

const jsonSmall = express.json({ limit: '5mb' });
const jsonLarge = express.json({ limit: '100mb' });
app.use((req, res, next) => (req.path === '/api/restore' || /\/employees\/[^/]+\/files$/.test(req.path) ? jsonLarge : jsonSmall)(req, res, next));
// Always check for a newer app version, so a fresh deploy shows up without clearing the browser cache.
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
// Text recognition (OCR) runs in the user's browser; serve its files from here.
const vendor = (pkgPath) => path.dirname(require.resolve(pkgPath));
app.use('/vendor/tesseract', express.static(path.join(vendor('tesseract.js/package.json'), 'dist'), { maxAge: '7d' }));
app.use('/vendor/tesseract-core', express.static(vendor('tesseract.js-core/package.json'), { maxAge: '7d' }));
app.use('/vendor/tessdata', express.static(path.join(vendor('@tesseract.js-data/eng/package.json'), '4.0.0_best_int'), { maxAge: '30d' }));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);
const notFound = (what = 'Not found') => new HttpError(404, what);
const forbidden = (msg = 'You do not have permission to do that.') => new HttpError(403, msg);

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
function cleanEmails(v, what) {
  const list = String(v || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
  for (const x of list) if (!EMAIL_RE.test(x)) throw bad(`${what}: "${x}" is not an email address.`);
  return [...new Set(list)].join(', ');
}

// Health check for the host (no data, no login).
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

// ---- secure download links sent to employees (no login; long random token) ----
const crypto = require('crypto');
async function findShare(token) {
  if (!/^[A-Za-z0-9_-]{40,}$/.test(String(token))) return null;
  const share = (await store.list('docShares')).find((s) => s.token === token);
  if (!share || share.revoked || share.expiresAt < store.now()) return null;
  return share;
}
app.get('/d/:token', wrap(async (req, res) => {
  const share = await findShare(req.params.token);
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
  if (!share) return res.status(404).type('html').send('<!doctype html><meta name="viewport" content="width=device-width"><p style="font-family:Arial;padding:24px">This link has expired or is not valid. Please ask HR to send it again.</p>');
  const e = docs.escapeHtml;
  const items = share.files.map((f) => `<li><a href="/d/${share.token}/${f.fileId}">${e(f.title)}</a> (${/\.pdf$/i.test(f.name) ? 'PDF' : 'image'})</li>`).join('');
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Documents</title></head>
<body style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;line-height:1.6">
<h2 style="margin-bottom:4px">${e(share.companyName)}</h2><p style="color:#555;margin-top:0">${e(share.packTitle)} for ${e(share.employeeName)}</p>
<ul>${items}</ul><p style="color:#777;font-size:13px">This link works until ${e(share.expiresAt.slice(0, 10).split('-').reverse().join('-'))}. Please do not forward it.</p></body></html>`);
}));
app.get('/d/:token/:fid', wrap(async (req, res) => {
  const share = await findShare(req.params.token);
  const f = share && share.files.find((x) => x.fileId === req.params.fid);
  if (!f) throw notFound();
  const file = await store.getFile(f.fileId);
  if (!file) throw notFound();
  res.set('Cache-Control', 'no-store').type(file.mime || 'application/pdf').set('Content-Disposition', `inline; filename="${String(f.name).replace(/[^\w. -]+/g, '_')}"`).send(file.data);
}));

// Changes must come from the app itself (blocks cross-site form posts).
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.get('X-Requested-With') !== 'payroll-app') {
    return res.status(403).json({ error: 'Request rejected.' });
  }
  next();
});

// ---- audit trail of every change ----
const AUDIT_CAP = 20000;
function audit(req, action, extra = {}) {
  return store.append('audit', {
    at: store.now(), userId: req.user ? req.user.id : null, username: req.user ? req.user.username : extra.username || null,
    role: req.user ? req.user.role : null, action, ip: req.ip, ...extra
  }, AUDIT_CAP).catch((err) => console.error('audit write failed', err));
}
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || /^\/(login|logout)$/.test(req.path)) return next();
  res.on('finish', () => {
    if (req.user && res.statusCode < 400) audit(req, `${req.method} ${req.originalUrl.split('?')[0]}`, { companyId: req.params.cid || (req.originalUrl.match(/\/api\/c\/([^/]+)/) || [])[1] || null });
  });
  next();
});

// ---------------------------------------------------------------- login / account
app.post('/api/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  const uname = String(username || '').trim().toLowerCase();
  const key = `${req.ip}|${uname}`;
  const blocked = auth.loginBlocked(key);
  if (blocked) throw new HttpError(429, `Too many failed attempts. Try again in ${blocked} minute(s).`);
  const user = await auth.findByUsername(uname);
  const ok = user && user.active !== false && auth.verifyPassword(password, user.passwordHash);
  if (!ok) {
    auth.noteFailure(key);
    audit(req, 'login failed', { username: uname });
    throw new HttpError(401, 'Wrong username or password.');
  }
  auth.noteSuccess(key);
  const updated = await store.update('users', user.id, { lastLoginAt: store.now() });
  req.user = updated;
  await auth.issueSession(req, res, updated);
  audit(req, 'login');
  res.json({ user: auth.publicUser(updated) });
}));

app.post('/api/logout', (req, res) => { auth.clearSession(req, res); res.json({ ok: true }); });

app.get('/api/meta', (req, res) => {
  res.json({
    fixedComponents: engine.FIXED_COMPONENTS,
    taxLaw: engine.TAX_LAW, newActFrom: engine.NEW_ACT_FROM,
    variableEarnings: engine.VARIABLE_EARNINGS,
    ptStates: Object.entries(engine.PT_STATES).map(([code, s]) => ({ code, label: s.label })),
    employeeOptions: EMP_OPTIONS,
    letterTypes: Object.entries(pdf.DEFAULT_TEMPLATES).map(([key, t]) => ({ key, title: t.title })),
    limitFields: engine.LIMIT_FIELDS,
    defaultSalaryTemplate: SalaryCalc.DEFAULT_TEMPLATE,
    docPacks: docs.PACKS,
    fileTypes: docs.FILE_TYPES,
    defaultTemplates: pdf.DEFAULT_TEMPLATES
  });
});

// Everything below needs a logged-in user.
app.use('/api', auth.requireUser);

app.get('/api/me', (req, res) => res.json(auth.publicUser(req.user)));

app.post('/api/me/password', wrap(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!auth.verifyPassword(currentPassword, req.user.passwordHash)) throw bad('Current password is wrong.');
  const weak = auth.checkPasswordStrength(newPassword);
  if (weak) throw bad(weak);
  if (currentPassword === newPassword) throw bad('Choose a different password.');
  // Bumping tokenVersion signs out every other session of this user.
  const updated = await store.update('users', req.user.id, (u) => ({ ...u, passwordHash: auth.hashPassword(newPassword), mustChangePassword: false, tokenVersion: (u.tokenVersion || 0) + 1 }));
  await auth.issueSession(req, res, updated);
  audit(req, 'changed own password');
  res.json(auth.publicUser(updated));
}));

const masterOnly = (req, res, next) => (auth.isMaster(req.user) ? next() : next(forbidden('Only the master login can do that.')));
const staffOnly = (req, res, next) => (auth.isStaffOrMaster(req.user) ? next() : next(forbidden()));

// ---------------------------------------------------------------- users (master)
function cleanUserInput(body, { creating } = {}) {
  const u = {};
  if (creating || 'username' in body) {
    u.username = String(body.username || '').trim().toLowerCase();
    if (!/^[a-z0-9._@-]{3,40}$/.test(u.username)) throw bad('Username: 3–40 characters (letters, numbers, . _ - @).');
  }
  if (creating || 'name' in body) { u.name = String(body.name || '').trim(); if (!u.name) throw bad('Name is required.'); }
  if ('email' in body) u.email = String(body.email || '').trim();
  if (creating || 'role' in body) { u.role = body.role; if (!auth.ROLES.includes(u.role)) throw bad('Choose a role.'); }
  if ('allCompanies' in body) u.allCompanies = !!body.allCompanies;
  if ('companyIds' in body) u.companyIds = Array.isArray(body.companyIds) ? body.companyIds.map(String) : [];
  if ('active' in body) u.active = !!body.active;
  if ('employeeId' in body) u.employeeId = body.employeeId ? String(body.employeeId) : null;
  if ('canEditSalary' in body) u.canEditSalary = !!body.canEditSalary;
  return u;
}

async function assertMasterRemains(changingId, next) {
  const users = await store.list('users');
  const masters = users.map((u) => (u.id === changingId ? next : u)).filter((u) => u && u.role === 'master' && u.active !== false);
  if (!masters.length) throw bad('There must always be at least one active master login.');
}

function validateScope(u) {
  if (u.role === 'master') { u.allCompanies = true; u.companyIds = []; }
  if (u.role === 'client' || u.role === 'employee') {
    u.allCompanies = false;
    if (!u.companyIds || !u.companyIds.length) throw bad('Pick the company (or companies) this client can see.');
  }
  if (u.role === 'staff' && !u.allCompanies && (!u.companyIds || !u.companyIds.length)) throw bad('Give staff access to all companies or pick at least one.');
  if (u.role !== 'employee') u.employeeId = null;
}

// An employee login is tied to one employee record of one company.
async function validateEmployeeLink(u, selfId) {
  if (u.role !== 'employee') return;
  const emp = u.employeeId ? await store.get('employees', u.employeeId) : null;
  if (!emp) throw bad('Pick the employee this login belongs to.');
  u.companyIds = [emp.companyId];
  u.allCompanies = false;
  const taken = (await store.list('users')).find((x) => x.id !== selfId && x.role === 'employee' && x.employeeId === emp.id);
  if (taken) throw bad(`${emp.name} already has a login ("${taken.username}").`);
}

app.get('/api/users', masterOnly, wrap(async (req, res) => {
  res.json((await store.list('users')).map(auth.publicUser));
}));

app.post('/api/users', masterOnly, wrap(async (req, res) => {
  const u = { allCompanies: false, companyIds: [], active: true, ...cleanUserInput(req.body || {}, { creating: true }) };
  await validateEmployeeLink(u);
  validateScope(u);
  if (await auth.findByUsername(u.username)) throw bad(`Username "${u.username}" is taken.`);
  const weak = auth.checkPasswordStrength((req.body || {}).password);
  if (weak) throw bad(weak);
  const saved = await store.insert('users', { ...u, passwordHash: auth.hashPassword(req.body.password), tokenVersion: 0, mustChangePassword: true });
  res.json(auth.publicUser(saved));
}));

app.put('/api/users/:id', masterOnly, wrap(async (req, res) => {
  const cur = await store.get('users', req.params.id);
  if (!cur) throw notFound();
  const patch = cleanUserInput(req.body || {});
  if (patch.username && patch.username !== cur.username && await auth.findByUsername(patch.username)) throw bad(`Username "${patch.username}" is taken.`);
  const next = { ...cur, ...patch };
  await validateEmployeeLink(next, cur.id);
  validateScope(next);
  await assertMasterRemains(cur.id, next);
  // Disabling or changing role/access ends their open sessions.
  const revoke = next.active !== cur.active || next.role !== cur.role || JSON.stringify(next.companyIds) !== JSON.stringify(cur.companyIds) || next.allCompanies !== cur.allCompanies;
  if (revoke) next.tokenVersion = (cur.tokenVersion || 0) + 1;
  const saved = await store.update('users', cur.id, next);
  if (cur.id === req.user.id && revoke) await auth.issueSession(req, res, saved);
  res.json(auth.publicUser(saved));
}));

app.post('/api/users/:id/reset-password', masterOnly, wrap(async (req, res) => {
  const cur = await store.get('users', req.params.id);
  if (!cur) throw notFound();
  const weak = auth.checkPasswordStrength((req.body || {}).password);
  if (weak) throw bad(weak);
  await store.update('users', cur.id, (u) => ({ ...u, passwordHash: auth.hashPassword(req.body.password), mustChangePassword: true, tokenVersion: (u.tokenVersion || 0) + 1 }));
  res.json({ ok: true });
}));

app.delete('/api/users/:id', masterOnly, wrap(async (req, res) => {
  const cur = await store.get('users', req.params.id);
  if (!cur) throw notFound();
  if (cur.id === req.user.id) throw bad('You cannot delete your own login.');
  await assertMasterRemains(cur.id, null);
  await store.remove('users', cur.id);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- audit & backup (master)
app.get('/api/audit', masterOnly, wrap(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 300, 2000);
  res.json((await store.list('audit')).slice(-limit).reverse());
}));

app.get('/api/backup', masterOnly, wrap(async (req, res) => {
  const data = {};
  for (const name of [...store.COLLECTIONS, 'users']) data[name] = await store.list(name);
  audit(req, 'downloaded backup');
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  res.attachment(`payroll-backup-${stamp}.json`).json({ app: 'payroll-hr', version: 1, exportedAt: store.now(), data });
}));

app.post('/api/restore', masterOnly, wrap(async (req, res) => {
  const backup = (req.body || {}).backup;
  if (!backup || backup.app !== 'payroll-hr' || !backup.data) throw bad('That is not a payroll backup file.');
  const users = backup.data.users || [];
  if (!users.some((u) => u.role === 'master' && u.active !== false && u.passwordHash)) throw bad('The backup has no active master login — refusing to restore it.');
  for (const name of store.COLLECTIONS) {
    if (!Array.isArray(backup.data[name] || [])) throw bad(`Backup section "${name}" is damaged.`);
  }
  for (const name of store.COLLECTIONS) await store.replaceAll(name, backup.data[name] || []);
  await store.replaceAll('users', users);
  audit(req, `restored backup from ${backup.exportedAt || 'unknown date'}`);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- companies
const DEFAULT_LEAVE_TYPES = [
  { code: 'CL', name: 'Casual Leave', quota: 12, paid: true },
  { code: 'SL', name: 'Sick Leave', quota: 12, paid: true },
  { code: 'EL', name: 'Earned Leave', quota: 15, paid: true },
  { code: 'LWP', name: 'Leave Without Pay', quota: 0, paid: false }
];

const COMPANY_DEFAULTS = {
  name: '', legalName: '', address: '', state: '', pan: '', tan: '', gstin: '', cin: '',
  pfCode: '', esiCode: '', ptRegNo: '', lwfRegNo: '',
  payDaysBasis: 'calendar', pfRestrictToCeiling: true, pfEmployerOnCeiling: false,
  pfIncludeAllowances: false, labourCodeWageRule: false,
  ptState: 'NONE', ptCustomSlabs: '', lwfEmployee: 0, lwfEmployer: 0, lwfMonths: '6,12',
  weeklyOffs: [0], leaveTypes: DEFAULT_LEAVE_TYPES, letterTemplates: {},
  tds194jOnReimbursement: false,
  salaryTemplate: SalaryCalc.DEFAULT_TEMPLATE, salaryRounding: SalaryCalc.cleanRounding(), ctcIncludesGratuity: false, docCc: '', email: '', phone: '',
  signatory: '', signatoryTitle: 'HR Manager'
};

app.get('/api/companies', wrap(async (req, res) => {
  const companies = (await store.list('companies')).filter((c) => auth.canAccessCompany(req.user, c.id));
  if (req.user.role === 'employee') return res.json(companies.map((c) => ({ id: c.id, name: c.name })));
  const employees = await store.list('employees');
  res.json(companies.map((c) => ({ ...c, employeeCount: employees.filter((e) => e.companyId === c.id && !e.exitDate).length })));
}));

function cleanCompany(body) {
  const c = { ...body };
  delete c.id; delete c.createdAt; delete c.updatedAt; delete c.employeeCount;
  if ('name' in c && !String(c.name || '').trim()) throw bad('Company name is required.');
  if (c.pfCode) c.pfCode = String(c.pfCode).toUpperCase().replace(/\s/g, '');
  if (c.pan) c.pan = String(c.pan).toUpperCase();
  if (c.tan) c.tan = String(c.tan).toUpperCase();
  if ('salaryTemplate' in c) {
    const t = {};
    for (const k of SalaryCalc.COMPONENTS.map((x) => x.key)) t[k] = String((c.salaryTemplate || {})[k] ?? '0').trim() || '0';
    const errs = SalaryCalc.validateTemplate(t, { ctcIncludesGratuity: !!c.ctcIncludesGratuity });
    if (errs.length) throw bad(`Salary formulas: ${errs.join(' ')}`);
    c.salaryTemplate = t;
  }
  if ('salaryRounding' in c) c.salaryRounding = SalaryCalc.cleanRounding(c.salaryRounding);
  if ('docCc' in c) c.docCc = cleanEmails(c.docCc, 'CC');
  if (c.leaveTypes) {
    if (!Array.isArray(c.leaveTypes)) throw bad('leaveTypes must be a list.');
    c.leaveTypes = c.leaveTypes.filter((t) => t && t.code).map((t) => ({ code: String(t.code).toUpperCase().trim(), name: t.name || t.code, quota: Number(t.quota) || 0, paid: t.paid !== false }));
  }
  return c;
}

app.post('/api/companies', masterOnly, wrap(async (req, res) => {
  const c = cleanCompany({ ...COMPANY_DEFAULTS, ...req.body });
  if (!c.name) throw bad('Company name is required.');
  res.json(await store.insert('companies', c));
}));

app.put('/api/companies/:id', staffOnly, wrap(async (req, res) => {
  if (!auth.canAccessCompany(req.user, req.params.id)) throw notFound();
  const patch = cleanCompany(req.body || {});
  const updated = await store.update('companies', req.params.id, (cur) => ({ ...cur, ...patch }));
  if (!updated) throw notFound();
  res.json(updated);
}));

app.delete('/api/companies/:id', masterOnly, wrap(async (req, res) => {
  const id = req.params.id;
  if (!(await store.remove('companies', id))) throw notFound();
  for (const col of store.COLLECTIONS.filter((c) => c !== 'companies')) await store.removeWhere(col, (r) => r.companyId === id);
  // Drop the company from any user's access list.
  for (const u of await store.list('users', (x) => (x.companyIds || []).includes(id))) {
    await store.update('users', u.id, (cur) => ({ ...cur, companyIds: cur.companyIds.filter((c) => c !== id) }));
  }
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- statutory limits
// One dated table for all companies. Master edits; everyone else can view.
async function limitsTable() {
  const row = (await store.list('settings')).find((r) => r.id === 'statutory');
  return row && Array.isArray(row.rows) && row.rows.length ? row.rows : engine.DEFAULT_LIMITS;
}
const limitsForMonth = async (month) => engine.limitsFor(month, await limitsTable());

app.get('/api/statutory', wrap(async (req, res) => {
  if (req.user.role === 'employee') throw forbidden();
  const saved = (await store.list('settings')).find((r) => r.id === 'statutory');
  res.json({ rows: await limitsTable(), customised: !!saved, defaults: engine.DEFAULT_LIMITS, fields: engine.LIMIT_FIELDS });
}));

app.put('/api/statutory', masterOnly, wrap(async (req, res) => {
  const rows = (req.body || {}).rows;
  if (!Array.isArray(rows) || !rows.length) throw bad('Add at least one row.');
  const seen = new Set();
  const clean = rows.map((r) => {
    if (!MONTH_RE.test(r.from || '')) throw bad('Each row needs an "applies from" month.');
    if (seen.has(r.from)) throw bad(`Two rows start in ${r.from}.`);
    seen.add(r.from);
    const out = { from: r.from, note: String(r.note || '').slice(0, 200) };
    for (const f of engine.LIMIT_FIELDS) {
      const v = Number(r[f.key]);
      if (!Number.isFinite(v) || v < 0) throw bad(`${r.from}: ${f.label} must be a number.`);
      out[f.key] = v;
    }
    if (out.esiEeRate > 10 || out.esiErRate > 20 || out.edliRate > 5 || out.pfAdminRate > 5) throw bad(`${r.from}: a rate looks wrong — rates are in percent.`);
    return out;
  }).sort((a, b) => a.from.localeCompare(b.from));
  await store.transform('settings', (recs) => {
    const i = recs.findIndex((x) => x.id === 'statutory');
    const rec = { id: 'statutory', rows: clean, updatedAt: store.now(), updatedBy: req.user.name };
    if (i === -1) recs.push(rec); else recs[i] = rec;
  });
  audit(req, 'updated statutory limits');
  res.json({ rows: clean, customised: true });
}));

app.delete('/api/statutory', masterOnly, wrap(async (req, res) => {
  await store.removeWhere('settings', (r) => r.id === 'statutory');
  res.json({ rows: engine.DEFAULT_LIMITS, customised: false });
}));

// All /api/c/:cid/* routes are scoped to one company the user may access.
// Clients may read everything, and only change: record leave, raise tickets
// and reply to tickets. Reopening a finalized payroll is master-only.
const CLIENT_WRITES = [/^POST \/tickets$/, /^POST \/tickets\/[^/]+\/comments$/, /^POST \/leaves$/];
// Employees may only use their self-service routes (and view their own receipt images).
const EMPLOYEE_ROUTES = [/^(GET|POST) \/my\/(info|claims|claims\/analyse)$/, /^GET \/my\/payslips(\/[^/]+\.pdf)?$/, /^DELETE \/my\/claims\/[^/]+$/, /^GET \/files\/[^/]+$/];
const MASTER_WRITES = [/^POST \/runs\/[^/]+\/reopen$/];
const scoped = express.Router({ mergeParams: true });
app.use('/api/c/:cid', wrap(async (req, res, next) => {
  if (!auth.canAccessCompany(req.user, req.params.cid)) throw notFound('Company not found');
  const company = await store.get('companies', req.params.cid);
  if (!company) throw notFound('Company not found');
  req.company = { ...COMPANY_DEFAULTS, ...company };
  const sig = `${req.method} ${req.path}`;
  if (req.user.role === 'employee') {
    if (!EMPLOYEE_ROUTES.some((r) => r.test(sig))) throw forbidden('Your login can only submit and view your own reimbursement claims.');
  } else if (/^\/my\//.test(req.path)) throw notFound();
  if (req.method !== 'GET') {
    if (MASTER_WRITES.some((r) => r.test(sig)) && !auth.isMaster(req.user)) throw forbidden('Only the master login can reopen a finalized payroll.');
    if (req.user.role === 'client' && !CLIENT_WRITES.some((r) => r.test(sig))) throw forbidden('Your login can view this company but not change it.');
  }
  next();
}), scoped);

// ---------------------------------------------------------------- employees
const FEE_ENGAGEMENTS = ['Retainer', 'Project', 'Assignment', 'Hourly'];
const BILLING_BASES = ['Monthly', 'Quarterly', 'Milestone', 'Hourly'];
const EMP_BOOL = ['feeProrate', 'reimbursementAllowed', 'pfApplicable', 'esiApplicable', 'ptApplicable', 'lwfApplicable', 'epsEligible', 'pfOnActual', 'esiContinueCover', 'disabled'];

const EMP_OPTIONS = {
  maritalStatus: ['Single', 'Married', 'Widowed', 'Divorced', 'Separated'],
  bloodGroup: ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'],
  religion: ['Hindu', 'Muslim', 'Christian', 'Sikh', 'Buddhist', 'Jain', 'Parsi', 'Other', 'Prefer not to say'],
  category: ['General', 'OBC', 'SC', 'ST', 'EWS', 'Other'],
  relationship: ['Spouse', 'Son', 'Daughter', 'Father', 'Mother', 'Brother', 'Sister', 'Other']
};
const CATEGORY_ALIASES = { gen: 'General', general: 'General', open: 'General', ur: 'General', unreserved: 'General', obc: 'OBC', sc: 'SC', st: 'ST', ews: 'EWS' };

// Match a free-typed value to its option list (case-insensitive); keep it as typed if unknown.
function pickOption(list, v) {
  const t = String(v ?? '').trim();
  if (!t) return '';
  return list.find((o) => o.toLowerCase() === t.toLowerCase()) || t;
}

// "B positive", "b +ve", "AB-" → "B+", "B+", "AB-"
function normBloodGroup(v) {
  return String(v ?? '').replace(/\s+/g, '').replace(/(-ve|neg(ative)?)$/i, '-').replace(/(\+ve|ve|pos(itive)?)$/i, '+').toUpperCase();
}

function cleanNominees(list) {
  if (!Array.isArray(list)) throw bad('Nominees must be a list.');
  const out = list
    .map((n) => ({
      name: String(n.name || '').trim(),
      relationship: pickOption(EMP_OPTIONS.relationship, n.relationship),
      dob: String(n.dob || '').trim(),
      sharePercent: Number(n.sharePercent) || 0,
      phone: String(n.phone || '').trim(),
      address: String(n.address || '').trim(),
      aadhaar: String(n.aadhaar || '').trim()
    }))
    .filter((n) => n.name || n.relationship || n.dob || n.sharePercent || n.phone || n.address);
  if (out.length > 10) throw bad('At most 10 nominees.');
  for (const n of out) {
    if (!n.name) throw bad('Every nominee needs a name.');
    if (n.dob && !DATE_RE.test(n.dob)) throw bad(`Nominee ${n.name}: date of birth must be a date.`);
    if (n.sharePercent < 0 || n.sharePercent > 100) throw bad(`Nominee ${n.name}: share must be between 0 and 100%.`);
  }
  const total = out.reduce((t, n) => t + n.sharePercent, 0);
  if (out.length && total > 100.001) throw bad(`Nominee shares add up to ${total}% — they cannot exceed 100%.`);
  return out;
}

function cleanEmployee(body) {
  const e = { ...body };
  delete e.id; delete e.companyId; delete e.createdAt; delete e.updatedAt;
  for (const k of ['code', 'name', 'pan', 'uan', 'esiNumber', 'aadhaar', 'bankAccount', 'bankIfsc']) if (k in e) e[k] = String(e[k] ?? '').trim();
  if (e.pan) e.pan = e.pan.toUpperCase();
  if (e.bankIfsc) e.bankIfsc = e.bankIfsc.toUpperCase();
  for (const k of ['dob', 'doj', 'exitDate', 'pfJoinDate', 'esiJoinDate']) {
    if (k in e && e[k] && !DATE_RE.test(e[k])) throw bad(`${k} must be a date (YYYY-MM-DD).`);
    if (k in e && !e[k]) e[k] = '';
  }
  for (const k of EMP_BOOL) if (k in e) e[k] = e[k] === true || e[k] === 'true' || /^(y|yes|1)$/i.test(String(e[k]));
  // Salary is set only through the salary setup (with an effective date).
  for (const k of ['salary', 'salaryRevisions', 'salarySetup', 'ctcAnnual']) delete e[k];
  if ('email' in e) e.email = String(e.email || '').trim();
  if (e.email && !EMAIL_RE.test(e.email)) throw bad('Employee email address looks wrong.');
  if (e.leaveOpening) {
    const lo = {};
    for (const [k, v] of Object.entries(e.leaveOpening)) lo[k] = Number(v) || 0;
    e.leaveOpening = lo;
  }
  for (const k of ['vpfPercent', 'taxDeductions', 'reimbursementLimit']) if (k in e) e[k] = Number(e[k]) || 0;
  // Salaried employee (TDS u/s 392, Income-tax Act 2025; earlier 192) or consultant
  // on professional fees (TDS u/s 393(1); earlier 194J).
  if ('engagementType' in e) e.engagementType = e.engagementType === 'consultant' ? 'consultant' : 'employee';
  if ('tds194jType' in e) e.tds194jType = engine.TDS_194J[e.tds194jType] ? e.tds194jType : 'professional';
  // Fee statement details for consultants.
  if ('feeEngagement' in e) e.feeEngagement = FEE_ENGAGEMENTS.includes(e.feeEngagement) ? e.feeEngagement : 'Retainer';
  if ('billingBasis' in e) e.billingBasis = BILLING_BASES.includes(e.billingBasis) ? e.billingBasis : 'Monthly';
  if ('natureOfService' in e) e.natureOfService = String(e.natureOfService || '').trim().slice(0, 60);
  if ('gstPercent' in e) { e.gstPercent = Number(e.gstPercent) || 0; if (![0, 5, 12, 18, 28].includes(e.gstPercent)) throw bad('GST rate must be 0, 5, 12, 18 or 28%.'); }
  if ('gstin' in e) { e.gstin = String(e.gstin || '').trim().toUpperCase(); if (e.gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(e.gstin)) throw bad('GSTIN looks wrong (15 characters, e.g. 29ABCDE1234F1Z5).'); }
  // Lower-deduction certificate (Sec 395(1), Form 128; earlier Sec 197 / Form 13): blank = normal rate.
  if ('lowerTdsRate' in e) e.lowerTdsRate = e.lowerTdsRate === '' || e.lowerTdsRate === null || e.lowerTdsRate === undefined ? '' : Math.min(30, Math.max(0, Number(e.lowerTdsRate) || 0));
  if ('monthlyFee' in e) e.monthlyFee = Math.max(0, Math.round(Number(e.monthlyFee) || 0));
  // Blank = use the estimate; a number (even 0) = deduct that TDS every month.
  if ('tdsMonthly' in e) e.tdsMonthly = e.tdsMonthly === '' || e.tdsMonthly === null || e.tdsMonthly === undefined ? '' : Math.max(0, Math.round(Number(e.tdsMonthly) || 0));
  if ('recurringDeductions' in e) {
    if (!Array.isArray(e.recurringDeductions)) throw bad('Fixed monthly deductions must be a list.');
    e.recurringDeductions = e.recurringDeductions.slice(0, 10)
      .map((d) => ({ label: String((d && d.label) || '').trim().slice(0, 60), amount: Math.max(0, Math.round(Number(d && d.amount) || 0)) }))
      .filter((d) => d.label || d.amount);
    const noName = e.recurringDeductions.find((d) => !d.label);
    if (noName) throw bad('Give each fixed monthly deduction a name (e.g. Health insurance).');
  }
  if (e.permanentSameAsCurrent) e.permanentAddress = e.address ?? e.permanentAddress;
  delete e.permanentSameAsCurrent; delete e.feeEffectiveFrom; delete e.feeHistory;
  for (const k of ['fatherName', 'motherName', 'spouseName', 'address', 'permanentAddress']) if (k in e) e[k] = String(e[k] ?? '').trim();
  if ('category' in e) e.category = CATEGORY_ALIASES[String(e.category || '').trim().toLowerCase()] || pickOption(EMP_OPTIONS.category, e.category);
  for (const k of ['maritalStatus', 'religion']) if (k in e) e[k] = pickOption(EMP_OPTIONS[k], e[k]);
  if ('bloodGroup' in e) e.bloodGroup = pickOption(EMP_OPTIONS.bloodGroup, normBloodGroup(e.bloodGroup));
  if ('nominees' in e) e.nominees = cleanNominees(e.nominees);
  return e;
}

async function validateEmployee(companyId, e, selfId) {
  if (!e.name) throw bad('Employee name is required.');
  if (e.pfJoinDate && e.doj && e.pfJoinDate < e.doj) throw bad('PF joining date cannot be before the date of joining.');
  if (e.esiJoinDate && e.doj && e.esiJoinDate < e.doj) throw bad('ESI joining date cannot be before the date of joining.');
  if (!e.code) throw bad('Employee code is required.');
  if (!e.doj) throw bad('Date of joining is required.');
  const dup = (await store.list('employees', (x) => x.companyId === companyId && x.id !== selfId))
    .find((x) => x.code.toLowerCase() === e.code.toLowerCase());
  if (dup) throw bad(`Employee code ${e.code} is already used by ${dup.name}.`);
}

const EMP_DEFAULTS = { pfApplicable: true, esiApplicable: true, ptApplicable: true, lwfApplicable: true, epsEligible: true, taxRegime: 'new', gender: 'M', salary: {}, leaveOpening: {} };

scoped.get('/employees', wrap(async (req, res) => {
  res.json((await store.list('employees', (e) => e.companyId === req.company.id)).map(applyCurrentSalary));
}));

// The consultant's fee is pay: only logins with salary rights may set it, and
// each change is kept in a history.
function applyFeeChange(req, cur, next) {
  const before = Number((cur || {}).monthlyFee) || 0;
  if (!('monthlyFee' in (req.body || {})) || next.monthlyFee === before) { next.monthlyFee = before || next.monthlyFee || 0; return; }
  if (!auth.canEditSalary(req.user)) throw forbidden('Only logins with salary rights can set or change a consultant\'s fee.');
  next.feeHistory = [...((cur || {}).feeHistory || []), { fee: next.monthlyFee, from: req.body.feeEffectiveFrom && DATE_RE.test(req.body.feeEffectiveFrom) ? req.body.feeEffectiveFrom : today(), by: req.user.name, at: store.now() }];
  audit(req, `consultancy fee of ${next.name} (${next.code}) set to ₹${next.monthlyFee}/month`);
}

scoped.post('/employees', wrap(async (req, res) => {
  const e = { ...EMP_DEFAULTS, ...cleanEmployee(req.body || {}), companyId: req.company.id };
  await validateEmployee(req.company.id, e);
  applyFeeChange(req, null, e);
  const setup = (req.body || {}).salarySetup;
  if (setup && (Number(setup.total) || setup.mode === 'manual')) {
    if (!auth.canEditSalary(req.user)) throw forbidden('Your login cannot set salaries. Save the employee without salary; someone with salary rights will set it.');
    const rev = await buildRevision(req, e, { ...setup, effectiveFrom: e.doj, note: 'Salary at joining' });
    e.salaryRevisions = [rev];
    applyCurrentSalary(e);
  }
  res.json(await store.insert('employees', e));
}));

// ---------------------------------------------------------------- salary setup & revisions
const today = () => new Date().toISOString().slice(0, 10);
async function salaryOpts(company, emp, effectiveFrom) {
  const L = await limitsForMonth((effectiveFrom || today()).slice(0, 7));
  return {
    pfCeiling: L.pfCeiling, esiCeiling: L.esiCeiling, esiErRate: L.esiErRate, esiEeRate: L.esiEeRate,
    pfApplicable: emp.pfApplicable !== false, esiApplicable: emp.esiApplicable !== false, pfOnActual: !!emp.pfOnActual || company.pfRestrictToCeiling === false,
    ctcIncludesGratuity: !!company.ctcIncludesGratuity,
    rounding: SalaryCalc.cleanRounding(company.salaryRounding),
    recurringDeductions: engine.recurringDeductionsOf(emp)
  };
}

// Build a revision from { total, totalType, mode, formulas, salary, effectiveFrom, note }.
async function buildRevision(req, emp, body) {
  const effectiveFrom = String(body.effectiveFrom || '');
  if (!DATE_RE.test(effectiveFrom)) throw bad('Choose the date the salary takes effect from.');
  const mode = body.mode === 'manual' ? 'manual' : 'formula';
  const totalType = body.totalType === 'ctc' ? 'ctc' : 'gross';
  const template = { ...SalaryCalc.DEFAULT_TEMPLATE, ...(req.company.salaryTemplate || {}) };
  const formulas = {};
  for (const c of SalaryCalc.COMPONENTS) formulas[c.key] = String((body.formulas || {})[c.key] ?? template[c.key]).trim() || '0';
  let salary, gross, ctcAnnual;
  const opts = await salaryOpts(req.company, emp, effectiveFrom);
  // Rounding chosen for this salary, else the company's.
  if (body.rounding) opts.rounding = SalaryCalc.cleanRounding(body.rounding);
  if (mode === 'manual') {
    salary = {};
    for (const c of SalaryCalc.COMPONENTS) salary[c.key] = Math.max(0, Math.round(Number((body.salary || {})[c.key]) || 0));
    gross = engine.fixedTotal(salary);
    if (!gross) throw bad('Enter the salary components.');
    ctcAnnual = SalaryCalc.compute({ total: gross, formulas: { ...Object.fromEntries(SalaryCalc.COMPONENTS.map((c) => [c.key, String(salary[c.key])])) }, opts }).ctcAnnual;
  } else {
    const total = Number(body.total) || 0;
    if (total <= 0) throw bad(totalType === 'ctc' ? 'Enter the annual CTC.' : 'Enter the monthly gross salary.');
    const r = SalaryCalc.compute({ total, totalType, formulas, opts });
    if (r.errors.length) throw bad(r.errors.join(' '));
    salary = r.salary; gross = r.gross; ctcAnnual = r.ctcAnnual;
  }
  const differsFromTemplate = SalaryCalc.COMPONENTS.some((c) => formulas[c.key] !== template[c.key]);
  return {
    id: store.newId(), effectiveFrom, mode, totalType, total: mode === 'manual' ? gross : Number(body.total),
    formulas: mode === 'formula' && differsFromTemplate ? formulas : null,
    rounding: mode === 'formula' ? opts.rounding : null,
    salary, gross, ctcAnnual, note: String(body.note || '').slice(0, 300),
    by: req.user.name, at: store.now()
  };
}

// emp.salary / ctcAnnual always mirror the structure in force today.
function applyCurrentSalary(emp) {
  const revs = engine.revisionsOf(emp);
  if (!revs.length) return emp;
  let cur = revs[0];
  for (const r of revs) if (r.effectiveFrom <= today()) cur = r;
  emp.salary = cur.salary;
  emp.ctcAnnual = cur.ctcAnnual || 0;
  emp.salaryGross = cur.gross;
  return emp;
}

scoped.get('/employees/:id/salary', wrap(async (req, res) => {
  const emp = await store.get('employees', req.params.id);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  let revisions = engine.revisionsOf(emp);
  if (!revisions.length && engine.fixedTotal(emp.salary)) {
    revisions = [{ id: 'legacy', effectiveFrom: emp.doj || '', mode: 'manual', salary: emp.salary, gross: engine.fixedTotal(emp.salary), ctcAnnual: emp.ctcAnnual || 0, note: 'Salary entered before revisions were tracked', by: '', at: emp.updatedAt }];
  }
  res.json({
    revisions: revisions.slice().reverse(), current: emp.salary || {}, canEdit: auth.canEditSalary(req.user),
    template: { ...SalaryCalc.DEFAULT_TEMPLATE, ...(req.company.salaryTemplate || {}) },
    opts: await salaryOpts(req.company, emp)
  });
}));

scoped.post('/employees/:id/salary-revisions', wrap(async (req, res) => {
  if (!auth.canEditSalary(req.user)) throw forbidden('Only logins with salary rights can set or revise salaries.');
  const emp = await store.get('employees', req.params.id);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  const rev = await buildRevision(req, emp, req.body || {});
  if (emp.doj && rev.effectiveFrom < emp.doj) throw bad('The effective date cannot be before the date of joining.');
  const saved = await store.update('employees', emp.id, (cur) => {
    let revs = engine.revisionsOf(cur);
    // First tracked revision: keep the salary entered earlier as the starting point.
    if (!revs.length && engine.fixedTotal(cur.salary) && rev.effectiveFrom > (cur.doj || '')) {
      revs = [{ id: store.newId(), effectiveFrom: cur.doj || '2000-01-01', mode: 'manual', salary: cur.salary, gross: engine.fixedTotal(cur.salary), ctcAnnual: cur.ctcAnnual || 0, note: 'Salary before first revision', by: req.user.name, at: store.now() }];
    }
    revs = revs.filter((r) => r.effectiveFrom !== rev.effectiveFrom).concat(rev).sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    return applyCurrentSalary({ ...cur, salaryRevisions: revs });
  });
  audit(req, `salary for ${emp.name} (${emp.code}) set to ₹${rev.gross}/month w.e.f. ${rev.effectiveFrom}`);
  res.json(saved);
}));

scoped.delete('/employees/:id/salary-revisions/:rid', wrap(async (req, res) => {
  if (!auth.canEditSalary(req.user)) throw forbidden('Only logins with salary rights can set or revise salaries.');
  const emp = await store.get('employees', req.params.id);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  const revs = engine.revisionsOf(emp);
  if (!revs.some((r) => r.id === req.params.rid)) throw notFound();
  if (revs.length === 1) throw bad('This is the only salary record — enter a new one instead of deleting it.');
  const saved = await store.update('employees', emp.id, (cur) => applyCurrentSalary({ ...cur, salaryRevisions: revs.filter((r) => r.id !== req.params.rid) }));
  audit(req, `deleted a salary revision of ${emp.name} (${emp.code})`);
  res.json(saved);
}));

// Try a structure without saving (anyone who can see salaries).
scoped.post('/salary/preview', wrap(async (req, res) => {
  const b = req.body || {};
  const emp = b.employeeId ? await store.get('employees', b.employeeId) : {};
  const template = { ...SalaryCalc.DEFAULT_TEMPLATE, ...(req.company.salaryTemplate || {}), ...(b.formulas || {}) };
  const opts = await salaryOpts(req.company, emp || {}, b.effectiveFrom);
  if (b.rounding) opts.rounding = SalaryCalc.cleanRounding(b.rounding);
  res.json(SalaryCalc.compute({ total: b.total, totalType: b.totalType, formulas: template, opts }));
}));

scoped.put('/employees/:id', wrap(async (req, res) => {
  const cur = await store.get('employees', req.params.id);
  if (!cur || cur.companyId !== req.company.id) throw notFound();
  const next = { ...cur, ...cleanEmployee(req.body || {}) };
  await validateEmployee(req.company.id, next, cur.id);
  applyFeeChange(req, cur, next);
  res.json(await store.update('employees', cur.id, next));
}));

scoped.delete('/employees/:id', wrap(async (req, res) => {
  const cur = await store.get('employees', req.params.id);
  if (!cur || cur.companyId !== req.company.id) throw notFound();
  const inRun = (await store.list('runs', (r) => r.companyId === req.company.id && r.status === 'finalized'))
    .some((r) => r.rows.some((row) => row.employeeId === cur.id));
  if (inRun) throw bad('This employee appears in a finalized payroll. Set an exit date instead of deleting.');
  await store.remove('employees', cur.id);
  res.json({ ok: true });
}));

// CSV import
const IMPORT_COLUMNS = ['code', 'name', 'gender', 'dob', 'fatherName', 'motherName', 'spouseName', 'maritalStatus', 'bloodGroup', 'religion', 'category', 'doj', 'designation', 'department', 'email', 'phone', 'address', 'permanentAddress', 'pan', 'aadhaar', 'uan', 'pfJoinDate', 'esiNumber', 'esiJoinDate', 'bankName', 'bankAccount', 'bankIfsc', ...engine.FIXED_COMPONENTS.map((c) => c.key), 'pfApplicable', 'esiApplicable', 'ptApplicable', 'taxRegime', 'nomineeName', 'nomineeRelation', 'nomineeDob', 'nomineeShare'];
const IMPORT_DATES = ['dob', 'doj', 'pfJoinDate', 'esiJoinDate', 'nomineeDob'];

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

// Accepts DD-MM-YYYY / DD/MM/YYYY as well as ISO dates.
function normDate(s) {
  s = String(s || '').trim();
  const m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return s;
}

scoped.get('/employees/import-template.csv', (req, res) => {
  res.type('text/csv').attachment('employee-import-template.csv').send(reports.toCsv(IMPORT_COLUMNS, [[
    'E001', 'Asha Verma', 'F', '1992-04-15', 'Ramesh Verma', 'Sunita Verma', 'Vikas Verma', 'Married', 'B+', 'Hindu', 'General', '2024-06-01', 'Accountant', 'Finance', 'asha@example.com', '9800000000', 'Mumbai',
    'ABCDE1234F', '', '100000000001', '2024-06-01', '1000000001', '2024-06-01', 'HDFC Bank', '50100000000001', 'HDFC0000001', 12000, 0, 4800, 1600, 1250, 3350, 0, 'Y', 'Y', 'Y', 'new',
    'Vikas Verma', 'Spouse', '1990-01-20', 100
  ]]));
});

// Full employee master (opens in Excel), incl. personal, statutory and nominee details.
scoped.get('/employees/export.csv', wrap(async (req, res) => {
  const emps = (await store.list('employees', (e) => e.companyId === req.company.id))
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  const maxNom = Math.max(1, ...emps.map((e) => (e.nominees || []).length));
  const gender = { M: 'Male', F: 'Female', O: 'Other' };
  const header = ['Emp Code', 'Name', 'Gender', 'Date of Birth', "Father's Name", "Mother's Name", "Spouse's Name", 'Marital Status', 'Blood Group', 'Religion', 'Category',
    'Mobile', 'Email', 'Current Address', 'Permanent Address', 'Aadhaar', 'PAN', 'Designation', 'Department', 'Location', 'Date of Joining', 'Exit Date', 'Exit Reason',
    'PF Applicable', 'UAN', 'PF Member ID', 'PF Joining Date', 'ESI Applicable', 'ESI IP No', 'ESI Joining Date',
    'Bank', 'Account No', 'IFSC', ...engine.FIXED_COMPONENTS.map((c) => c.label), 'Monthly Gross'];
  for (let i = 1; i <= maxNom; i++) header.push(`Nominee ${i} Name`, `Nominee ${i} Relationship`, `Nominee ${i} DOB`, `Nominee ${i} Share %`, `Nominee ${i} Mobile`, `Nominee ${i} Address`);
  const yn = (b) => (b ? 'Y' : 'N');
  const rows = emps.map((e) => {
    const row = [e.code, e.name, gender[e.gender] || e.gender || '', e.dob, e.fatherName, e.motherName, e.spouseName, e.maritalStatus, e.bloodGroup, e.religion, e.category,
      e.phone, e.email, e.address, e.permanentAddress || e.address, e.aadhaar, e.pan, e.designation, e.department, e.location, e.doj, e.exitDate, e.exitReason,
      yn(e.pfApplicable), e.uan, e.pfNumber, e.pfApplicable ? (e.pfJoinDate || e.doj) : '', yn(e.esiApplicable), e.esiNumber, e.esiApplicable ? (e.esiJoinDate || e.doj) : '',
      e.bankName, e.bankAccount, e.bankIfsc, ...engine.FIXED_COMPONENTS.map((c) => (e.salary || {})[c.key] || 0), engine.monthlyFixedGross(e)];
    for (let i = 0; i < maxNom; i++) {
      const n = (e.nominees || [])[i] || {};
      row.push(n.name, n.relationship, n.dob, n.sharePercent ?? '', n.phone, n.address);
    }
    return row;
  });
  const name = `${(req.company.name || 'company').replace(/[^\w]+/g, '_')}_Employee_Master.csv`;
  res.type('text/csv').attachment(name).send('\ufeff' + reports.toCsv(header, rows));
}));

scoped.post('/employees/import', wrap(async (req, res) => {
  const rows = parseCsv(String((req.body || {}).csv || ''));
  if (rows.length < 2) throw bad('CSV needs a header row and at least one employee.');
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/[^a-z]/g, ''));
  const colIndex = {};
  IMPORT_COLUMNS.forEach((c) => { const i = header.indexOf(c.toLowerCase()); if (i !== -1) colIndex[c] = i; });
  if (colIndex.code === undefined || colIndex.name === undefined) throw bad('CSV must include "code" and "name" columns.');
  const existing = await store.list('employees', (e) => e.companyId === req.company.id);
  const seen = new Set(existing.map((e) => e.code.toLowerCase()));
  const created = [], errors = [];
  rows.slice(1).forEach((r, idx) => {
    const get = (c) => (colIndex[c] !== undefined ? (r[colIndex[c]] || '').trim() : undefined);
    try {
      const raw = { salary: {} };
      for (const c of IMPORT_COLUMNS) {
        const v = get(c);
        if (v === undefined) continue;
        if (engine.FIXED_COMPONENTS.some((f) => f.key === c)) { if (v !== '') raw.salary[c] = v; }
        else raw[c] = IMPORT_DATES.includes(c) ? normDate(v) : v;
      }
      const nominee = { name: raw.nomineeName, relationship: raw.nomineeRelation, dob: raw.nomineeDob, sharePercent: raw.nomineeShare === undefined || raw.nomineeShare === '' ? (raw.nomineeName ? 100 : 0) : raw.nomineeShare };
      for (const k of ['nomineeName', 'nomineeRelation', 'nomineeDob', 'nomineeShare']) delete raw[k];
      if (nominee.name) raw.nominees = [nominee];
      if (raw.gender) raw.gender = /^f/i.test(raw.gender) ? 'F' : /^o/i.test(raw.gender) ? 'O' : 'M';
      for (const k of ['pfApplicable', 'esiApplicable', 'ptApplicable']) if (raw[k] === '') delete raw[k];
      const salaryIn = raw.salary;
      const e = { ...EMP_DEFAULTS, ...cleanEmployee(raw), companyId: req.company.id };
      if (!e.code || !e.name || !e.doj) throw new Error('code, name and doj are required');
      if (Object.values(salaryIn).some((v) => Number(v))) {
        if (!auth.canEditSalary(req.user)) throw new Error('salary columns need a login with salary rights — remove them or ask the master');
        const sal = {};
        for (const c of engine.FIXED_COMPONENTS) sal[c.key] = Math.max(0, Math.round(Number(salaryIn[c.key]) || 0));
        e.salaryRevisions = [{ id: store.newId(), effectiveFrom: e.doj, mode: 'manual', salary: sal, gross: engine.fixedTotal(sal), ctcAnnual: 0, note: 'Imported', by: req.user.name, at: store.now() }];
        applyCurrentSalary(e);
      }
      if (e.pfJoinDate && e.pfJoinDate < e.doj) throw new Error('pfJoinDate is before doj');
      if (e.esiJoinDate && e.esiJoinDate < e.doj) throw new Error('esiJoinDate is before doj');
      if (seen.has(e.code.toLowerCase())) throw new Error(`duplicate code ${e.code}`);
      seen.add(e.code.toLowerCase());
      created.push(e);
    } catch (err) {
      errors.push(`Row ${idx + 2}: ${err.message}`);
    }
  });
  const saved = created.length ? await store.insertMany('employees', created) : [];
  res.json({ imported: saved.length, errors });
}));

// ---------------------------------------------------------------- leave
const leaveTypesOf = (company) => company.leaveTypes || DEFAULT_LEAVE_TYPES;

function isOff(company, holidays, iso) {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return (company.weeklyOffs || []).includes(dow) || holidays.some((h) => h.date === iso);
}

// Working days of a leave that fall within [from, to].
function leaveDaysBetween(leave, company, holidays, from, to) {
  const start = leave.from > from ? leave.from : from;
  const end = leave.to < to ? leave.to : to;
  if (start > end) return 0;
  if (leave.halfDay) return leave.from >= from && leave.from <= to && !isOff(company, holidays, leave.from) ? 0.5 : 0;
  let n = 0;
  for (let d = new Date(`${start}T00:00:00Z`); d.toISOString().slice(0, 10) <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    if (!isOff(company, holidays, d.toISOString().slice(0, 10))) n++;
  }
  return n;
}

async function leaveBalances(company, emp, year) {
  const holidays = await store.list('holidays', (h) => h.companyId === company.id);
  const leaves = await store.list('leaves', (l) => l.companyId === company.id && l.employeeId === emp.id && l.status === 'approved');
  const from = `${year}-01-01`, to = `${year}-12-31`;
  return leaveTypesOf(company).map((t) => {
    let quota = t.quota;
    if (emp.doj && emp.doj.slice(0, 4) === String(year)) {
      const monthsLeft = 12 - Number(emp.doj.slice(5, 7)) + 1;
      quota = Math.round((t.quota * monthsLeft / 12) * 2) / 2;
    }
    const opening = Number((emp.leaveOpening || {})[t.code]) || 0;
    const used = leaves.filter((l) => l.type === t.code).reduce((s, l) => s + leaveDaysBetween(l, company, holidays, from, to), 0);
    return { code: t.code, name: t.name, paid: t.paid, opening, quota, used, balance: t.paid ? opening + quota - used : null };
  });
}

scoped.get('/leaves', wrap(async (req, res) => {
  const holidays = await store.list('holidays', (h) => h.companyId === req.company.id);
  const leaves = await store.list('leaves', (l) => l.companyId === req.company.id);
  res.json(leaves.map((l) => ({ ...l, days: leaveDaysBetween(l, req.company, holidays, l.from, l.to) })).sort((a, b) => b.from.localeCompare(a.from)));
}));

scoped.get('/employees/:id/leave-balance', wrap(async (req, res) => {
  const emp = await store.get('employees', req.params.id);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  res.json(await leaveBalances(req.company, emp, Number(req.query.year) || new Date().getFullYear()));
}));

scoped.post('/leaves', wrap(async (req, res) => {
  const { employeeId, type, from, to, halfDay, reason } = req.body || {};
  const emp = await store.get('employees', employeeId);
  if (!emp || emp.companyId !== req.company.id) throw bad('Choose an employee.');
  if (!leaveTypesOf(req.company).some((t) => t.code === type)) throw bad('Choose a leave type.');
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '') || to < from) throw bad('Enter a valid date range.');
  if (from.slice(0, 4) !== to.slice(0, 4)) throw bad('Split leave that crosses a calendar year into two applications.');
  res.json(await store.insert('leaves', { companyId: req.company.id, employeeId, type, from, to: halfDay ? from : to, halfDay: !!halfDay, reason: reason || '', status: 'pending', createdBy: req.user.name }));
}));

scoped.post('/leaves/:id/:action(approve|reject|cancel)', wrap(async (req, res) => {
  const leave = await store.get('leaves', req.params.id);
  if (!leave || leave.companyId !== req.company.id) throw notFound();
  const status = { approve: 'approved', reject: 'rejected', cancel: 'cancelled' }[req.params.action];
  if (status === 'approved') {
    const type = leaveTypesOf(req.company).find((t) => t.code === leave.type);
    const emp = await store.get('employees', leave.employeeId);
    if (type && type.paid && !(req.body || {}).force) {
      const holidays = await store.list('holidays', (h) => h.companyId === req.company.id);
      const days = leaveDaysBetween(leave, req.company, holidays, leave.from, leave.to);
      const bal = (await leaveBalances(req.company, emp, Number(leave.from.slice(0, 4)))).find((b) => b.code === leave.type);
      if (bal && days > bal.balance) throw bad(`Only ${bal.balance} ${leave.type} left but ${days} day(s) requested. Approve anyway, or change it to LWP.`);
    }
    const locked = await lockedMonth(req.company.id, leave.from, leave.to);
    if (locked) throw bad(`Payroll for ${locked} is finalized — reopen it before approving leave in that month.`);
  }
  res.json(await store.update('leaves', leave.id, { status, decidedAt: store.now(), decidedBy: req.user.name, remark: (req.body || {}).remark || '' }));
}));

scoped.delete('/leaves/:id', wrap(async (req, res) => {
  const leave = await store.get('leaves', req.params.id);
  if (!leave || leave.companyId !== req.company.id) throw notFound();
  if (leave.status === 'approved' && await lockedMonth(req.company.id, leave.from, leave.to)) throw bad('That month\'s payroll is finalized.');
  await store.remove('leaves', leave.id);
  res.json({ ok: true });
}));

async function lockedMonth(companyId, from, to) {
  const runs = await store.list('runs', (r) => r.companyId === companyId && r.status === 'finalized');
  const hit = runs.find((r) => from.slice(0, 7) <= r.month && to.slice(0, 7) >= r.month);
  return hit ? hit.month : null;
}

// ---------------------------------------------------------------- generic HR collections
function crud(name, { required = [], defaults = {}, clean = (x) => x } = {}) {
  scoped.get(`/${name}`, wrap(async (req, res) => {
    res.json(await store.list(name, (r) => r.companyId === req.company.id));
  }));
  scoped.post(`/${name}`, wrap(async (req, res) => {
    const body = clean({ ...defaults, ...(req.body || {}) });
    for (const f of required) if (!String(body[f] ?? '').trim()) throw bad(`${f} is required.`);
    delete body.id;
    res.json(await store.insert(name, { ...body, companyId: req.company.id, createdBy: req.user.name, createdByRole: req.user.role }));
  }));
  scoped.put(`/${name}/:id`, wrap(async (req, res) => {
    const cur = await store.get(name, req.params.id);
    if (!cur || cur.companyId !== req.company.id) throw notFound();
    const patch = clean({ ...(req.body || {}) });
    delete patch.id; delete patch.companyId;
    res.json(await store.update(name, cur.id, { ...cur, ...patch }));
  }));
  scoped.delete(`/${name}/:id`, wrap(async (req, res) => {
    const cur = await store.get(name, req.params.id);
    if (!cur || cur.companyId !== req.company.id) throw notFound();
    await store.remove(name, cur.id);
    res.json({ ok: true });
  }));
}

crud('holidays', { required: ['date', 'name'] });
crud('announcements', { required: ['title'], defaults: { pinned: false, body: '' } });
crud('tickets', {
  required: ['subject'],
  defaults: { status: 'open', priority: 'medium', category: 'Payroll', comments: [] },
  clean: (t) => { delete t.comments; return t; }
});
scoped.post('/tickets/:id/comments', wrap(async (req, res) => {
  const cur = await store.get('tickets', req.params.id);
  if (!cur || cur.companyId !== req.company.id) throw notFound();
  const text = String((req.body || {}).text || '').trim();
  if (!text) throw bad('Write a reply first.');
  const comment = { at: store.now(), by: `${req.user.name}${req.user.role === 'client' ? ' (client)' : ''}`, text };
  res.json(await store.update('tickets', cur.id, { ...cur, comments: [...(cur.comments || []), comment] }));
}));

crud('loans', {
  required: ['employeeId', 'amount', 'emi', 'startMonth'],
  defaults: { type: 'Loan', recoveries: [] },
  clean: (l) => {
    delete l.recoveries;
    for (const k of ['amount', 'emi']) if (k in l) { l[k] = Number(l[k]) || 0; if (l[k] <= 0) throw bad(`${k} must be more than 0.`); }
    if (l.startMonth && !MONTH_RE.test(l.startMonth)) throw bad('Start month must be YYYY-MM.');
    return l;
  }
});

const loanRecovered = (loan, exceptRunId) => (loan.recoveries || []).filter((r) => r.runId !== exceptRunId).reduce((s, r) => s + r.amount, 0);

// ---------------------------------------------------------------- reimbursement claims
// Employees upload a receipt / UPI screenshot. The browser reads its text
// (OCR) and the server suggests amount, date, vendor and category — using what
// it has learned from earlier approved claims. Approved claims are paid with
// the next payroll (or marked paid directly) and exported for the accountant.
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const claimNo = (n) => `RB-${String(n).padStart(4, '0')}`;

function decodeImage(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw bad('Attach the receipt as a JPG or PNG image.');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_IMAGE_BYTES) throw bad('That image is too large (max 4 MB).');
  return { mime: m[1], buf };
}

const companyMemory = (cid) => store.list('expenseMemory', (m) => m.companyId === cid);

// Checks that block a claim (same screenshot / same transaction already claimed),
// and checks that only warn (possible duplicate, over the monthly limit, old bill).
async function claimChecks(company, emp, data, selfId) {
  const claims = await store.list('claims', (c) => c.companyId === company.id && c.id !== selfId && c.status !== 'rejected');
  const blocks = [], warnings = [];
  const hashes = [data.imageHash, data.fileHash].filter(Boolean);
  if (hashes.length) {
    const same = claims.find((c) => hashes.some((x) => x === c.imageHash || x === c.fileHash));
    if (same) blocks.push(`This exact screenshot was already submitted in ${same.claimNo} (${same.employeeName}, ${same.expenseDate || 'no date'}).`);
  }
  if (data.upiRef) {
    const same = claims.find((c) => c.upiRef && c.upiRef === data.upiRef);
    if (same) blocks.push(`Transaction ${data.upiRef} is already claimed in ${same.claimNo}.`);
  }
  if (data.amount && data.expenseDate && data.merchantKey) {
    const same = claims.find((c) => c.merchantKey === data.merchantKey && Number(c.amount) === Number(data.amount) && c.expenseDate === data.expenseDate);
    if (same) warnings.push(`Possible duplicate of ${same.claimNo}: same vendor, amount and date.`);
  }
  if (data.expenseDate) {
    const today = new Date().toISOString().slice(0, 10);
    if (data.expenseDate > today) blocks.push('The expense date is in the future.');
    else if ((Date.parse(today) - Date.parse(data.expenseDate)) / 86400000 > 90) warnings.push('Bill is more than 90 days old.');
  }
  const limit = Number(emp.reimbursementLimit) || 0;
  if (limit && data.amount && data.expenseDate) {
    const month = data.expenseDate.slice(0, 7);
    const used = claims.filter((c) => c.employeeId === emp.id && (c.expenseDate || '').startsWith(month)).reduce((s, c) => s + Number(c.amount || 0), 0);
    if (used + Number(data.amount) > limit) warnings.push(`Over the monthly limit of ₹${limit.toLocaleString('en-IN')} (₹${(used + Number(data.amount)).toLocaleString('en-IN')} claimed for ${month}).`);
  }
  return { blocks, warnings };
}

function cleanClaimFields(body) {
  const f = {};
  if ('amount' in body) { f.amount = Math.round((Number(body.amount) || 0) * 100) / 100; if (f.amount <= 0) throw bad('Enter the amount.'); }
  if ('expenseDate' in body) { f.expenseDate = String(body.expenseDate || ''); if (!DATE_RE.test(f.expenseDate)) throw bad('Enter the expense date.'); }
  if ('category' in body) { f.category = expenses.CATEGORY_KEYS.includes(body.category) ? body.category : 'other'; }
  for (const k of ['merchant', 'purpose', 'gstin', 'upiRef', 'notes']) if (k in body) f[k] = String(body[k] || '').trim().slice(0, 300);
  if (f.gstin) f.gstin = f.gstin.toUpperCase();
  if ('merchant' in f) f.merchantKey = expenses.merchantKey(f.merchant);
  return f;
}

async function analyseFor(req, employeeId) {
  const { ocrText, imageHash } = req.body || {};
  const emp = await store.get('employees', employeeId);
  if (!emp || emp.companyId !== req.company.id) throw bad('Choose an employee.');
  const a = expenses.analyse(ocrText, await companyMemory(req.company.id), emp.id);
  const checks = await claimChecks(req.company, emp, { imageHash, upiRef: a.upiRef, amount: a.amount, expenseDate: a.date, merchantKey: a.merchantKey });
  return { ...a, ...checks };
}

async function createClaim(req, employeeId) {
  const body = req.body || {};
  const emp = await store.get('employees', employeeId);
  if (!emp || emp.companyId !== req.company.id) throw bad('Choose an employee.');
  if (!emp.reimbursementAllowed) throw bad(`Reimbursement claims are not enabled for ${emp.name}.`);
  const fields = cleanClaimFields({ category: 'other', ...body });
  for (const k of ['amount', 'expenseDate']) if (!fields[k]) throw bad(k === 'amount' ? 'Enter the amount.' : 'Enter the expense date.');
  const imageHash = /^[a-f0-9]{64}$/.test(body.imageHash || '') ? body.imageHash : null;
  const ocrText = String(body.ocrText || '').slice(0, 20000);
  const suggestion = expenses.analyse(ocrText, await companyMemory(req.company.id), emp.id);
  // imageHash: of the original file (from the browser); fileHash: of the bytes uploaded.
  const { mime, buf } = decodeImage(body.image);
  const fileHash = require('crypto').createHash('sha256').update(buf).digest('hex');
  const checks = await claimChecks(req.company, emp, { ...fields, imageHash, fileHash });
  if (checks.blocks.length) throw bad(checks.blocks.join(' '));
  const fileId = await store.putFile(mime, buf);
  return store.insertWith('claims', (records) => {
    const n = records.filter((c) => c.companyId === req.company.id).reduce((m, c) => Math.max(m, c.seq || 0), 0) + 1;
    return {
      companyId: req.company.id, seq: n, claimNo: claimNo(n), employeeId: emp.id, employeeName: emp.name, employeeCode: emp.code,
      ...fields, fileId, imageHash: imageHash || fileHash, fileHash, ocrText, status: 'submitted', warnings: checks.warnings,
      suggestion: { amount: suggestion.amount, date: suggestion.date, merchant: suggestion.merchant, category: suggestion.category, source: suggestion.source, confidence: suggestion.confidence },
      submittedBy: req.user.name, submittedByRole: req.user.role
    };
  });
}

const publicClaim = (c) => { const { ocrText, ...rest } = c; return { ...rest, categoryLabel: expenses.categoryOf(c.category).label, ledger: expenses.categoryOf(c.category).ledger }; };

scoped.get('/claims/meta', (req, res) => res.json({ categories: expenses.CATEGORIES, checks: CLAIM_CHECKS, canApprove: req.user.role === 'master' || req.user.role === 'staff' }));

scoped.post('/claims/analyse', wrap(async (req, res) => res.json(await analyseFor(req, (req.body || {}).employeeId))));

scoped.get('/claims', wrap(async (req, res) => {
  const { status, from, to } = req.query;
  const list = await store.list('claims', (c) => c.companyId === req.company.id &&
    (!status || status === 'all' || c.status === status) && (!from || (c.expenseDate || '') >= from) && (!to || (c.expenseDate || '') <= to));
  res.json(list.sort((a, b) => (b.seq || 0) - (a.seq || 0)).map(publicClaim));
}));

scoped.get('/claims/:id/ocr', wrap(async (req, res) => {
  const c = await store.get('claims', req.params.id);
  if (!c || c.companyId !== req.company.id) throw notFound();
  res.json({ ocrText: c.ocrText || '' });
}));

scoped.post('/claims', wrap(async (req, res) => {
  res.json(publicClaim(await createClaim(req, (req.body || {}).employeeId)));
}));

async function loadClaim(req) {
  const c = await store.get('claims', req.params.id);
  if (!c || c.companyId !== req.company.id) throw notFound('Claim not found');
  return c;
}

// Claims are approved only by the master or staff, and only after the
// approver confirms each check against the bill / screenshot.
const CLAIM_CHECKS = [
  { key: 'billSeen', label: 'I opened the bill / screenshot and it is clear and readable' },
  { key: 'amountMatches', label: 'The amount matches the bill' },
  { key: 'detailsMatch', label: 'The date, vendor and payment details match the bill' },
  { key: 'genuine', label: 'It is a genuine business expense, within policy, and not claimed before' }
];

scoped.post('/claims/:id/approve', wrap(async (req, res) => {
  const c = await loadClaim(req);
  if (!['submitted', 'approved'].includes(c.status)) throw bad(`This claim is already ${c.status}.`);
  const body = req.body || {};
  let checks = c.checks || null;
  if (c.status === 'submitted') {
    const ticked = body.checks || {};
    const missing = CLAIM_CHECKS.filter((k) => ticked[k.key] !== true);
    if (missing.length) throw bad(`Check the bill before approving — not confirmed yet: ${missing.map((k) => k.label.replace(/^I opened/, 'opened')).join('; ')}.`);
    if ((c.warnings || []).length && ticked.warningsSeen !== true) throw bad(`This claim has warnings (${c.warnings.join(' ')}) — confirm you have looked into them.`);
    checks = { items: CLAIM_CHECKS.map((k) => k.label), warningsSeen: (c.warnings || []).length ? c.warnings : [], by: req.user.name, role: req.user.role, at: store.now() };
  }
  const fields = cleanClaimFields(body);
  const next = { ...c, ...fields, status: 'approved', checks, approvedBy: c.status === 'approved' ? c.approvedBy : req.user.name, approvedAt: c.status === 'approved' ? c.approvedAt : store.now(), remark: body.remark || '' };
  if (!next.amount || !next.expenseDate) throw bad('Amount and expense date are needed to approve.');
  const saved = await store.update('claims', c.id, next);
  // Learn: vendor → category / purpose, so next month it is recognised.
  await store.transform('expenseMemory', (records) => {
    const mine = records.filter((m) => m.companyId === req.company.id);
    const learned = expenses.learn(mine.map((m) => ({ ...m })), saved);
    const others = records.filter((m) => m.companyId !== req.company.id);
    records.splice(0, records.length, ...others, ...learned.map((m) => ({ ...m, companyId: req.company.id, id: m.id || store.newId() })));
  });
  res.json(publicClaim(saved));
}));

scoped.post('/claims/:id/reject', wrap(async (req, res) => {
  const c = await loadClaim(req);
  if (c.status === 'paid') throw bad('This claim has already been paid.');
  if (!String((req.body || {}).remark || '').trim()) throw bad('Write the reason for rejecting in the remark, so the employee knows what to fix.');
  res.json(publicClaim(await store.update('claims', c.id, { status: 'rejected', rejectedBy: req.user.name, rejectedAt: store.now(), remark: (req.body || {}).remark || '' })));
}));

scoped.post('/claims/:id/mark-paid', wrap(async (req, res) => {
  const c = await loadClaim(req);
  if (c.status !== 'approved') throw bad('Only approved, unpaid claims can be marked paid.');
  const date = DATE_RE.test((req.body || {}).date || '') ? req.body.date : new Date().toISOString().slice(0, 10);
  res.json(publicClaim(await store.update('claims', c.id, { status: 'paid', paidVia: 'direct', paidOn: date, paidMonth: date.slice(0, 7), paidBy: req.user.name })));
}));

scoped.post('/claims/:id/undo', wrap(async (req, res) => {
  const c = await loadClaim(req);
  if (c.status === 'paid' && c.paidVia === 'payroll') throw bad(`Paid with the ${c.paidMonth} payroll — reopen that payroll first.`);
  res.json(publicClaim(await store.update('claims', c.id, (cur) => {
    const { approvedBy, approvedAt, rejectedBy, rejectedAt, paidVia, paidOn, paidMonth, paidBy, checks, ...rest } = cur;
    return { ...rest, status: 'submitted' };
  })));
}));

scoped.delete('/claims/:id', wrap(async (req, res) => {
  const c = await loadClaim(req);
  if (c.status === 'paid') throw bad('A paid claim cannot be deleted.');
  await store.remove('claims', c.id);
  if (c.fileId) await store.deleteFile(c.fileId);
  res.json({ ok: true });
}));

// Receipt image (staff/client: any claim of the company; employee: own claims only).
scoped.get('/files/:fid', wrap(async (req, res) => {
  const claim = (await store.list('claims', (c) => c.companyId === req.company.id && c.fileId === req.params.fid))[0];
  if (!claim || (req.user.role === 'employee' && claim.employeeId !== req.user.employeeId)) throw notFound();
  const file = await store.getFile(req.params.fid);
  if (!file) throw notFound();
  res.set('Cache-Control', 'private, max-age=86400').type(file.mime).send(file.data);
}));

function claimsForExport(list, q) {
  const statuses = q.status === 'all' ? null : (q.status ? [q.status] : ['approved', 'paid']);
  return list.filter((c) => (!statuses || statuses.includes(c.status)) && (!q.from || (c.expenseDate || '') >= q.from) && (!q.to || (c.expenseDate || '') <= q.to))
    .sort((a, b) => (a.expenseDate || '').localeCompare(b.expenseDate || '') || a.seq - b.seq);
}

// Sheet for the accountant: one row per claim + totals by ledger.
scoped.get('/claims/export.csv', wrap(async (req, res) => {
  const emps = new Map((await store.list('employees', (e) => e.companyId === req.company.id)).map((e) => [e.id, e]));
  const list = claimsForExport(await store.list('claims', (c) => c.companyId === req.company.id), req.query);
  const dmy = (iso) => (iso ? iso.slice(0, 10).split('-').reverse().join('-') : '');
  const rows = list.map((c) => {
    const e = emps.get(c.employeeId) || {};
    const cat = expenses.categoryOf(c.category);
    return [c.claimNo, dmy(c.expenseDate), c.employeeCode || e.code, c.employeeName || e.name, e.department || '', c.merchant, c.gstin, cat.label, cat.ledger, c.purpose,
      Number(c.amount).toFixed(2), c.status, c.approvedBy || '', dmy(c.approvedAt), c.paidVia === 'payroll' ? `With ${c.paidMonth} salary` : c.paidVia === 'direct' ? `Paid directly ${dmy(c.paidOn)}` : '', c.upiRef || ''];
  });
  const total = list.reduce((s, c) => s + Number(c.amount), 0);
  rows.push([], ['', '', '', '', '', '', '', '', 'TOTAL', '', total.toFixed(2)], [], ['Summary by expense ledger']);
  const byLedger = {};
  for (const c of list) { const l = expenses.categoryOf(c.category).ledger; byLedger[l] = (byLedger[l] || 0) + Number(c.amount); }
  for (const [l, amt] of Object.entries(byLedger).sort()) rows.push(['', '', '', '', '', '', '', '', l, '', amt.toFixed(2)]);
  const header = ['Claim No', 'Expense Date', 'Emp Code', 'Employee Name', 'Department', 'Vendor / Paid To', 'Vendor GSTIN', 'Nature of Expense', 'Expense Ledger', 'Purpose',
    'Amount (Rs)', 'Status', 'Approved By', 'Approved On', 'Payment', 'UPI / Txn Ref'];
  const period = `${req.query.from || 'start'}_to_${req.query.to || 'date'}`;
  res.type('text/csv').attachment(`${(req.company.name || 'company').replace(/[^\w]+/g, '_')}_Reimbursements_${period}.csv`).send('﻿' + reports.toCsv(header, rows));
}));

// All receipts in one PDF (one page per claim) — the accountant's supporting documents.
scoped.get('/claims/receipts.pdf', wrap(async (req, res) => {
  const list = claimsForExport(await store.list('claims', (c) => c.companyId === req.company.id), req.query);
  const items = [];
  for (const c of list) items.push({ claim: { ...c, categoryLabel: expenses.categoryOf(c.category).label, ledger: expenses.categoryOf(c.category).ledger }, file: c.fileId ? await store.getFile(c.fileId) : null });
  const buf = await pdf.receiptsPdf(req.company, items, { from: req.query.from, to: req.query.to });
  res.type('application/pdf').set('Content-Disposition', `inline; filename="Receipts_${req.query.from || ''}_${req.query.to || ''}.pdf"`).send(buf);
}));

// ---- employee self-service (role "employee": only these routes) ----
async function myEmployee(req) {
  const emp = await store.get('employees', req.user.employeeId);
  if (!emp || emp.companyId !== req.company.id) throw notFound('Your employee record was not found. Contact HR.');
  return emp;
}

scoped.get('/my/info', wrap(async (req, res) => {
  const emp = await myEmployee(req);
  const month = new Date().toISOString().slice(0, 7);
  const claims = await store.list('claims', (c) => c.employeeId === emp.id);
  res.json({
    name: emp.name, code: emp.code, companyName: req.company.name, reimbursementAllowed: !!emp.reimbursementAllowed,
    reimbursementLimit: Number(emp.reimbursementLimit) || 0,
    claimedThisMonth: claims.filter((c) => c.status !== 'rejected' && (c.expenseDate || '').startsWith(month)).reduce((s, c) => s + Number(c.amount), 0),
    categories: expenses.CATEGORIES
  });
}));

scoped.get('/my/claims', wrap(async (req, res) => {
  const emp = await myEmployee(req);
  res.json((await store.list('claims', (c) => c.employeeId === emp.id)).sort((a, b) => b.seq - a.seq).map(publicClaim));
}));

scoped.post('/my/claims/analyse', wrap(async (req, res) => {
  const emp = await myEmployee(req);
  res.json(await analyseFor(req, emp.id));
}));

scoped.post('/my/claims', wrap(async (req, res) => {
  const emp = await myEmployee(req);
  res.json(publicClaim(await createClaim(req, emp.id)));
}));

scoped.delete('/my/claims/:id', wrap(async (req, res) => {
  const emp = await myEmployee(req);
  const c = await store.get('claims', req.params.id);
  if (!c || c.employeeId !== emp.id) throw notFound();
  if (c.status !== 'submitted') throw bad('Only claims that are still waiting for approval can be withdrawn.');
  await store.remove('claims', c.id);
  if (c.fileId) await store.deleteFile(c.fileId);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- payroll runs
function sumTotals(rows) {
  const t = { employees: rows.length, gross: 0, net: 0, deductions: 0, pfEmployee: 0, vpf: 0, esiEmployee: 0, pt: 0, lwfEmployee: 0, tds: 0, tds192: 0, tds194j: 0, gst: 0, consultants: 0, reimbursement: 0, loan: 0, gratuity: 0, recurring: 0, other: 0, epfWages: 0, eps: 0, employerEpf: 0, edli: 0, esiEmployer: 0, lwfEmployer: 0, employerCost: 0 };
  for (const { result: x } of rows) {
    t.gross += x.gross; t.net += x.net; t.deductions += x.totalDeductions;
    t.pfEmployee += x.deductions.pf; t.vpf += x.deductions.vpf; t.esiEmployee += x.deductions.esi; t.pt += x.deductions.pt;
    t.lwfEmployee += x.deductions.lwf; t.tds += x.deductions.tds; t.loan += x.deductions.loan; t.other += x.deductions.other;
    t.gratuity += x.deductions.gratuity || 0; t.recurring += x.deductions.recurring || 0;
    if (x.kind === 'consultant') { t.tds194j += x.tds; t.gst += x.gst || 0; t.consultants += 1; } else t.tds192 += x.deductions.tds;
    t.reimbursement += x.earnings.reimbursement || 0;
    t.epfWages += x.pf.epfWages; t.eps += x.pf.eps; t.employerEpf += x.pf.employerEpf; t.edli += x.pf.edli;
    t.esiEmployer += x.esi.employer; t.lwfEmployer += x.lwf.employer; t.employerCost += x.employerCost;
  }
  return t;
}

// Recompute a draft run against current masters: adds new joiners, drops
// those no longer on rolls, refreshes auto LOP (from approved unpaid leave)
// and auto loan EMIs unless the user has overridden them.
async function recomputeRun(run, company) {
  const monthEndIso = engine.monthEnd(run.month);
  const claims = await store.list('claims', (c) => c.companyId === company.id && c.status === 'approved' && (c.expenseDate || '') <= monthEndIso);
  // Everyone on the rolls, plus anyone (e.g. already left) with approved claims to pay.
  const withClaims = new Set(claims.map((c) => c.employeeId));
  const employees = await store.list('employees', (e) => e.companyId === company.id && (engine.isOnRolls(e, run.month) || withClaims.has(e.id)));
  const holidays = await store.list('holidays', (h) => h.companyId === company.id);
  const leaves = await store.list('leaves', (l) => l.companyId === company.id && l.status === 'approved');
  const loans = await store.list('loans', (l) => l.companyId === company.id);
  const unpaid = new Set(leaveTypesOf(company).filter((t) => !t.paid).map((t) => t.code));
  const from = engine.monthStart(run.month), to = engine.monthEnd(run.month);
  const prevRows = new Map((run.rows || []).map((r) => [r.employeeId, r]));
  const limits = await limitsForMonth(run.month);
  const finalized = (await store.list('runs', (r) => r.companyId === company.id && r.status === 'finalized' && r.id !== run.id))
    .sort((a, b) => a.month.localeCompare(b.month));

  const rows = employees
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }))
    .map((emp) => {
      const prev = prevRows.get(emp.id) || { input: {} };
      const input = { ...prev.input };
      if (!input.lopManual) {
        input.lopDays = leaves.filter((l) => l.employeeId === emp.id && unpaid.has(l.type))
          .reduce((s, l) => s + leaveDaysBetween(l, company, holidays, from, to), 0);
      }
      const onRolls = engine.isOnRolls(emp, run.month);
      if (!input.loanManual && !onRolls) input.loanRecovery = 0; // only claims are paid to someone not on the rolls
      else if (!input.loanManual) {
        input.loanRecovery = loans
          .filter((l) => l.employeeId === emp.id && l.startMonth <= run.month)
          .reduce((s, l) => s + Math.max(0, Math.min(l.emi, l.amount - loanRecovered(l, run.id))), 0);
      }
      // Approved, unpaid reimbursement claims are paid with this payroll.
      const myClaims = claims.filter((c) => c.employeeId === emp.id);
      const claimIds = input.reimbManual ? [] : myClaims.map((c) => c.id);
      if (!input.reimbManual) input.reimbursement = Math.round(myClaims.reduce((s, c) => s + Number(c.amount || 0), 0));
      // Back-dated salary revisions: pay the difference for months already paid.
      const arrearsDetail = salaryArrears(emp, company, run.month, finalized);
      if (!input.arrearsManual) {
        if (arrearsDetail.length) {
          input.arrears = arrearsDetail.reduce((s, d) => s + d.basicDa, 0);
          input.arrearsOther = arrearsDetail.reduce((s, d) => s + d.other, 0);
          input.arrearsAuto = true;
        } else if (input.arrearsAuto) { input.arrears = 0; input.arrearsOther = 0; delete input.arrearsAuto; }
      }
      // Consultants: fees and TDS already paid this tax year (₹50,000 threshold, Sec 393(1)).
      let fy;
      if (engine.isConsultant(emp)) {
        fy = { base: 0, tds: 0 };
        const fyFrom = engine.fyStart(run.month);
        for (const F of finalized) {
          if (F.month < fyFrom || F.month >= run.month) continue;
          const r = F.rows.find((x) => x.employeeId === emp.id);
          if (r && r.result.kind === 'consultant') { fy.base += r.result.consultancy.base; fy.tds += r.result.tds; }
        }
      }
      const result = engine.computeEmployeePay(emp, company, run.month, input, limits, fy);
      if (!onRolls) result.warnings.unshift('Not on the rolls this month — only approved reimbursements are paid.');
      return { employeeId: emp.id, input, emp, claimIds, arrearsDetail, offRolls: !onRolls || undefined, result };
    });
  return { ...run, rows, limits, totals: sumTotals(rows), challan: engine.pfChallan(rows, limits), esiSummary: engine.esiSummary(rows) };
}

/**
 * Arrears for an employee whose salary was revised with an earlier effective
 * date: for each finalized month since the revision, the fixed pay now due
 * (same paid days) minus what was paid then and any arrears paid since.
 * Returns [{ month, basicDa, other }] with amounts > 0.
 */
function salaryArrears(emp, company, month, finalizedRuns) {
  const revs = engine.revisionsOf(emp);
  if (revs.length < 2) return [];
  const since = revs[1].effectiveFrom.slice(0, 7);
  const out = [];
  for (const F of finalizedRuns) {
    if (F.month < since || F.month >= month) continue;
    const old = F.rows.find((r) => r.employeeId === emp.id);
    if (!old) continue;
    const fresh = engine.computeEmployeePay(emp, company, F.month, { lopDays: old.result.lopDays }).earnings;
    const was = old.result.earnings;
    const bd = (x) => (x.basic || 0) + (x.da || 0);
    const oth = (x) => engine.FIXED_COMPONENTS.filter((c) => c.key !== 'basic' && c.key !== 'da' && !engine.isRecovered(c.key)).reduce((s, c) => s + (x[c.key] || 0), 0);
    let basicDa = bd(fresh) - bd(was), other = oth(fresh) - oth(was);
    // Less arrears for that month already paid in later payrolls.
    for (const G of finalizedRuns) {
      if (G.month <= F.month) continue;
      const row = G.rows.find((r) => r.employeeId === emp.id);
      for (const d of (row && row.arrearsDetail) || []) if (d.month === F.month) { basicDa -= d.basicDa; other -= d.other; }
    }
    if (basicDa > 0 || other > 0) out.push({ month: F.month, basicDa: Math.max(0, basicDa), other: Math.max(0, other) });
  }
  return out;
}

async function loadRun(req) {
  const run = await store.get('runs', req.params.rid);
  if (!run || run.companyId !== req.company.id) throw notFound('Payroll run not found');
  return run;
}

scoped.get('/runs', wrap(async (req, res) => {
  const runs = await store.list('runs', (r) => r.companyId === req.company.id);
  res.json(runs.map(({ rows, ...r }) => r).sort((a, b) => b.month.localeCompare(a.month)));
}));

scoped.post('/runs', wrap(async (req, res) => {
  const { month } = req.body || {};
  if (!MONTH_RE.test(month || '')) throw bad('Choose a month.');
  const exists = await store.list('runs', (r) => r.companyId === req.company.id && r.month === month);
  if (exists.length) throw bad(`A payroll for ${month} already exists.`);
  const run = await recomputeRun({ companyId: req.company.id, month, status: 'draft', rows: [] }, req.company);
  if (!run.rows.length) throw bad('No employees are on the rolls for that month.');
  res.json(await store.insert('runs', run));
}));

scoped.get('/runs/:rid', wrap(async (req, res) => {
  let run = await loadRun(req);
  if (run.status === 'draft') run = await store.update('runs', run.id, await recomputeRun(run, req.company));
  res.json(run);
}));

const INPUT_KEYS = ['lopDays', 'overtime', 'incentive', 'bonus', 'arrears', 'arrearsOther', 'reimbursement', 'otherDeduction', 'loanRecovery', 'tdsOverride'];

scoped.put('/runs/:rid', wrap(async (req, res) => {
  const run = await loadRun(req);
  if (run.status !== 'draft') throw bad('This payroll is finalized. Reopen it to make changes.');
  const updates = (req.body || {}).inputs || {};
  const rows = run.rows.map((r) => {
    const u = updates[r.employeeId];
    if (!u) return r;
    const input = { ...r.input };
    for (const k of INPUT_KEYS) {
      if (!(k in u)) continue;
      if (k === 'tdsOverride') input[k] = u[k] === '' || u[k] === null ? '' : Math.max(0, Number(u[k]) || 0);
      else input[k] = Math.max(0, Number(u[k]) || 0);
      if (k === 'lopDays') input.lopManual = true;
      if (k === 'loanRecovery') input.loanManual = true;
      if (k === 'reimbursement') input.reimbManual = true;
      if (k === 'arrears' || k === 'arrearsOther') input.arrearsManual = true;
    }
    if (u.resetAuto) { delete input.lopManual; delete input.loanManual; delete input.reimbManual; delete input.arrearsManual; }
    return { ...r, input };
  });
  res.json(await store.update('runs', run.id, await recomputeRun({ ...run, rows }, req.company)));
}));

scoped.post('/runs/:rid/finalize', wrap(async (req, res) => {
  let run = await loadRun(req);
  if (run.status !== 'draft') throw bad('Already finalized.');
  run = await recomputeRun(run, req.company);
  const negative = run.rows.filter((r) => r.result.net < 0);
  if (negative.length) throw bad(`Net pay is negative for ${negative.map((r) => r.emp.name).join(', ')}.`);
  // Record loan recoveries against each loan, oldest first.
  const loans = await store.list('loans', (l) => l.companyId === req.company.id);
  for (const row of run.rows) {
    let left = row.result.deductions.loan;
    for (const loan of loans.filter((l) => l.employeeId === row.employeeId && l.startMonth <= run.month).sort((a, b) => a.startMonth.localeCompare(b.startMonth))) {
      if (left <= 0) break;
      const take = Math.min(left, loan.amount - loanRecovered(loan, run.id));
      if (take <= 0) continue;
      left -= take;
      await store.update('loans', loan.id, (cur) => ({ ...cur, recoveries: [...(cur.recoveries || []).filter((x) => x.runId !== run.id), { runId: run.id, month: run.month, amount: take }] }));
    }
  }
  // Mark the reimbursement claims included in this payroll as paid.
  for (const row of run.rows) {
    for (const id of row.claimIds || []) {
      await store.update('claims', id, (cur) => (cur.status === 'approved' ? { ...cur, status: 'paid', paidVia: 'payroll', paidRunId: run.id, paidMonth: run.month, paidOn: store.now().slice(0, 10) } : cur));
    }
  }
  res.json(await store.update('runs', run.id, { ...run, status: 'finalized', finalizedAt: store.now() }));
}));

// Payment date and bank UTR / reference per person, for the payslip / fee statement.
// Can be filled in after the payroll is finalized (the transfer happens later).
scoped.put('/runs/:rid/payment', wrap(async (req, res) => {
  const run = await loadRun(req);
  const b = req.body || {};
  const date = String(b.date || '').trim();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad('Payment date looks wrong.');
  const ids = new Set(run.rows.map((r) => r.employeeId));
  const refs = {};
  for (const [id, v] of Object.entries(b.refs || {})) {
    const ref = String(v || '').trim().slice(0, 40);
    if (ids.has(id) && ref) refs[id] = ref;
  }
  const payment = { date, refs, by: req.user.name, at: store.now() };
  res.json(await store.update('runs', run.id, { ...run, payment }));
}));

scoped.post('/runs/:rid/reopen', wrap(async (req, res) => {
  const run = await loadRun(req);
  if (run.status !== 'finalized') throw bad('Only a finalized payroll can be reopened.');
  const loans = await store.list('loans', (l) => l.companyId === req.company.id && (l.recoveries || []).some((x) => x.runId === run.id));
  for (const loan of loans) await store.update('loans', loan.id, (cur) => ({ ...cur, recoveries: cur.recoveries.filter((x) => x.runId !== run.id) }));
  for (const c of await store.list('claims', (x) => x.paidRunId === run.id)) {
    await store.update('claims', c.id, (cur) => { const { paidVia, paidRunId, paidMonth, paidOn, ...rest } = cur; return { ...rest, status: 'approved' }; });
  }
  res.json(await store.update('runs', run.id, { ...run, status: 'draft', finalizedAt: null }));
}));

scoped.delete('/runs/:rid', wrap(async (req, res) => {
  const run = await loadRun(req);
  if (run.status !== 'draft') throw bad('Reopen the payroll before deleting it.');
  await store.remove('runs', run.id);
  res.json({ ok: true });
}));

// ---- exports
const fileBase = (company, run, kind) => `${(company.name || 'company').replace(/[^\w]+/g, '_')}_${run.month}_${kind}`;

async function runForExport(req) {
  const run = await loadRun(req);
  return run.status === 'draft' ? recomputeRun(run, req.company) : run;
}

const EXPORTS = {
  'ecr.txt': ['text/plain', (run) => reports.buildEcr(run), 'ECR'],
  'esic.csv': ['text/csv', (run) => reports.buildEsicCsv(run), 'ESIC'],
  'register.csv': ['text/csv', (run) => reports.buildRegisterCsv(run), 'Salary_Register'],
  'consultants.csv': ['text/csv', (run) => reports.buildConsultantCsv(run), 'Consultancy_Register'],
  'bank.csv': ['text/csv', (run, c) => reports.buildBankCsv(run, c), 'Bank_Transfer'],
  'pt.csv': ['text/csv', (run) => reports.buildPtCsv(run), 'Professional_Tax'],
  'tds.csv': ['text/csv', (run) => reports.buildTdsCsv(run), 'TDS']
};

scoped.get('/runs/:rid/export/:file', wrap(async (req, res) => {
  const def = EXPORTS[req.params.file];
  if (!def) throw notFound();
  const run = await runForExport(req);
  const ext = req.params.file.split('.').pop();
  res.type(def[0]).attachment(`${fileBase(req.company, run, def[2])}.${ext}`).send(def[1](run, req.company));
}));

// ?employee=<id>[,<id>…] picks people; ?download=1 saves instead of opening.
const pickRows = (run, q) => {
  if (!q.employee) return run.rows;
  const ids = new Set(String(q.employee).split(','));
  return run.rows.filter((r) => ids.has(r.employeeId));
};
const payslipName = (emp, month) => `${engine.isConsultant(emp) ? 'Fee_Statement' : 'Payslip'}_${emp.code}_${String(emp.name || '').replace(/[^A-Za-z0-9]+/g, '_')}_${month}.pdf`;

scoped.get('/runs/:rid/payslips.pdf', wrap(async (req, res) => {
  const run = await runForExport(req);
  const picked = pickRows(run, req.query);
  if (!picked.length) throw notFound('No such employee in this payroll.');
  const rows = await payslipRows(req.company, run, picked);
  const buf = await pdf.payslipsPdf(req.company, run, rows);
  const name = rows.length === 1 ? payslipName(rows[0].emp, run.month) : `${fileBase(req.company, run, 'Payslips')}.pdf`;
  res.type('application/pdf').set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`).send(buf);
}));

// One PDF per employee, in a ZIP — ready to forward individually.
scoped.get('/runs/:rid/payslips.zip', wrap(async (req, res) => {
  const run = await runForExport(req);
  const picked = pickRows(run, req.query);
  if (!picked.length) throw notFound('No such employee in this payroll.');
  const rows = await payslipRows(req.company, run, picked);
  const files = [];
  for (const row of rows) files.push({ name: payslipName(row.emp, run.month), data: await pdf.payslipsPdf(req.company, run, [row]) });
  audit(req, `downloaded ${files.length} payslips for ${run.month} (ZIP)`);
  res.type('application/zip').set('Content-Disposition', `attachment; filename="${fileBase(req.company, run, 'Payslips')}.zip"`).send(zip(files));
}));

// Employee login: own payslips from finalized payrolls.
scoped.get('/my/payslips', wrap(async (req, res) => {
  const emp = await myEmployee(req);
  const runs = await store.list('runs', (r) => r.companyId === req.company.id && r.status === 'finalized' && r.rows.some((x) => x.employeeId === emp.id));
  res.json(runs.sort((a, b) => b.month.localeCompare(a.month)).map((r) => {
    const x = r.rows.find((y) => y.employeeId === emp.id).result;
    return { runId: r.id, month: r.month, gross: x.gross, deductions: x.totalDeductions, net: x.net };
  }));
}));

scoped.get('/my/payslips/:file', wrap(async (req, res) => {
  const emp = await myEmployee(req);
  const runId = req.params.file.replace(/\.pdf$/, '');
  const run = await store.get('runs', runId);
  if (!run || run.companyId !== req.company.id || run.status !== 'finalized') throw notFound();
  const row = run.rows.find((r) => r.employeeId === emp.id);
  if (!row) throw notFound();
  const rows = await payslipRows(req.company, run, [row]);
  const buf = await pdf.payslipsPdf(req.company, run, rows);
  res.type('application/pdf').set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${payslipName(row.emp, run.month)}"`).send(buf);
}));

// Payslip extras: claim lines, today's employee details, attendance.
async function payslipRows(company, run, picked) {
  const rows = await withClaimLines(company, picked);
  const employees = new Map((await store.list('employees', (e) => e.companyId === company.id)).map((e) => [e.id, e]));
  const holidays = await store.list('holidays', (h) => h.companyId === company.id);
  const from = engine.monthStart(run.month), to = engine.monthEnd(run.month);
  return rows.map((r) => {
    // Personal details may have been filled in after the payroll was run.
    const cur = employees.get(r.employeeId) || {};
    const emp = { ...cur, ...r.emp };
    for (const [k, v] of Object.entries(cur)) if ((emp[k] === undefined || emp[k] === '' || emp[k] === null) && v) emp[k] = v;
    const start = emp.doj && emp.doj > from ? emp.doj : from;
    const end = emp.exitDate && emp.exitDate < to ? emp.exitDate : to;
    let weeklyOffs = 0, hols = 0;
    for (let d = new Date(`${start}T00:00:00Z`); d.toISOString().slice(0, 10) <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      const iso = d.toISOString().slice(0, 10);
      if ((company.weeklyOffs || []).includes(d.getUTCDay())) weeklyOffs++;
      else if (holidays.some((h) => h.date === iso)) hols++;
    }
    const x = r.result;
    const attendance = { daysInMonth: x.daysInMonth, onRolls: x.onRollsDays, weeklyOffs, holidays: hols, workingDays: Math.max(0, x.onRollsDays - weeklyOffs - hols), lop: x.lopDays, paidDays: x.paidDays };
    const pay = run.payment || {};
    const payment = { date: pay.date || '', ref: (pay.refs || {})[r.employeeId] || '' };
    return { ...r, emp, attendance, billedFrom: start, billedTo: end, payment };
  });
}

// Each claim paid with this salary appears on the payslip.
async function withClaimLines(company, picked) {
  const claims = new Map((await store.list('claims', (c) => c.companyId === company.id)).map((c) => [c.id, c]));
  const rows = picked.map((r) => ({ ...r, claims: (r.claimIds || []).map((id) => claims.get(id)).filter(Boolean)
    .map((c) => ({ label: `${c.claimNo} · ${expenses.categoryOf(c.category).label}${c.merchant ? ` · ${c.merchant}` : ''} (${String(c.expenseDate || '').split('-').reverse().join('-')})`, amount: Number(c.amount) })) }));
  // Claim amounts carry paise; payroll pays whole rupees, so balance the last line.
  for (const r of rows) {
    const diff = (r.result.earnings.reimbursement || 0) - r.claims.reduce((s, c) => s + c.amount, 0);
    if (r.claims.length && Math.abs(diff) > 0.001) r.claims.push({ label: 'Rounding off', amount: Math.round(diff * 100) / 100 });
  }
  return rows;
}

// ---------------------------------------------------------------- email payslips to everyone
// Checks first, then sends one email per employee in the background. Progress
// and results are saved on the run, so a page refresh or a re-send is safe.
const PAYSLIP_PASSWORDS = {
  none: { label: 'No password' },
  pan: { label: 'PAN in capitals (e.g. ABCDE1234F)', of: (e) => (/^[A-Z]{5}\d{4}[A-Z]$/.test((e.pan || '').toUpperCase()) ? e.pan.toUpperCase() : null), missing: 'PAN missing — needed as the PDF password' },
  dob: { label: 'Date of birth as DDMMYYYY (e.g. 05091990)', of: (e) => (DATE_RE.test(e.dob || '') ? e.dob.split('-').reverse().join('') : null), missing: 'Date of birth missing — needed as the PDF password' }
};
const payslipJobs = new Map();

async function payslipCheck(req, run, { password = 'none', resend = false } = {}) {
  const employees = new Map((await store.list('employees', (e) => e.companyId === req.company.id)).map((e) => [e.id, e]));
  const sent = run.payslipEmails || {};
  const emailCount = {};
  for (const row of run.rows) {
    const e = employees.get(row.employeeId) || row.emp;
    const em = String(e.email || '').trim().toLowerCase();
    if (em) emailCount[em] = (emailCount[em] || 0) + 1;
  }
  const rows = run.rows.map((row) => {
    const e = employees.get(row.employeeId) || row.emp;
    const email = String(e.email || '').trim();
    const reasons = [], notes = [];
    if (!email) reasons.push('No email in employee details');
    else if (!EMAIL_RE.test(email)) reasons.push(`Email "${email}" looks wrong`);
    else if (emailCount[email.toLowerCase()] > 1) reasons.push(`Same email as another employee (${email}) — fix before sending`);
    if (row.result.net <= 0) reasons.push('Net pay is zero or less');
    const pw = PAYSLIP_PASSWORDS[password];
    if (pw && pw.of && !pw.of(e)) reasons.push(pw.missing);
    const last = sent[row.employeeId];
    if (last && last.ok && !resend) reasons.push(`Already emailed on ${last.at.slice(0, 10).split('-').reverse().join('-')}`);
    if (last && !last.ok) notes.push(`Last attempt failed: ${last.error}`);
    if (row.result.warnings.length) notes.push(...row.result.warnings);
    return { employeeId: row.employeeId, code: e.code, name: e.name, email, net: row.result.net, ready: !reasons.length, reasons, notes, last: last || null };
  });
  return {
    month: run.month, status: run.status, finalized: run.status === 'finalized', emailConfigured: docs.emailConfigured(),
    password, passwords: Object.entries(PAYSLIP_PASSWORDS).map(([k, v]) => ({ key: k, label: v.label })),
    ready: rows.filter((r) => r.ready).length, skipped: rows.filter((r) => !r.ready).length, rows,
    job: payslipJobs.get(run.id) || null
  };
}

scoped.get('/runs/:rid/payslip-email', wrap(async (req, res) => {
  const run = await loadRun(req);
  res.json(await payslipCheck(req, run, { password: req.query.password || req.company.payslipPassword || 'none', resend: req.query.resend === '1' }));
}));

scoped.post('/runs/:rid/payslip-email', wrap(async (req, res) => {
  const run = await loadRun(req);
  const b = req.body || {};
  if (run.status !== 'finalized') throw bad('Finalize the payroll before emailing payslips, so nobody gets a draft.');
  if (!docs.emailConfigured()) throw bad('Email sending is not set up yet (Brevo key on the server) — see the setup steps in the README.');
  const job = payslipJobs.get(run.id);
  if (job && job.running) throw bad('Payslips for this month are already being sent.');
  const password = PAYSLIP_PASSWORDS[b.password] ? b.password : 'none';
  const check = await payslipCheck(req, run, { password, resend: !!b.resend });
  const chosen = Array.isArray(b.employeeIds) ? new Set(b.employeeIds) : null;
  const targets = check.rows.filter((r) => r.ready && (!chosen || chosen.has(r.employeeId)));
  if (!targets.length) throw bad('Nobody is ready to receive a payslip — see the reasons in the list.');
  await store.update('companies', req.company.id, (c) => ({ ...c, payslipPassword: password }));
  const company = req.company;
  const month = pdf.monthLabel(run.month);
  const subject = String(b.subject || `Payslip for ${month} — ${company.name}`).slice(0, 200);
  const message = String(b.message || '').slice(0, 3000);
  const state = { running: true, total: targets.length, done: 0, sent: 0, failed: 0, startedAt: store.now(), by: req.user.name };
  payslipJobs.set(run.id, state);
  audit(req, `started emailing ${targets.length} payslips for ${run.month}`);
  res.json(state);

  // Runs after the response; one email at a time keeps within the provider's limits.
  (async () => {
    const employees = new Map((await store.list('employees', (e) => e.companyId === company.id)).map((e) => [e.id, e]));
    for (const t of targets) {
      const row = run.rows.find((r) => r.employeeId === t.employeeId);
      const emp = employees.get(t.employeeId) || row.emp;
      let result;
      try {
        const [withClaims] = await payslipRows(company, run, [row]);
        const pw = PAYSLIP_PASSWORDS[password].of ? PAYSLIP_PASSWORDS[password].of(emp) : null;
        const buffer = await pdf.payslipsPdf(company, run, [withClaims], { password: pw });
        const text = `${message ? `${message.replace(/\{name\}/g, emp.name)}\n\n` : `Dear ${emp.name},\n\nPlease find attached your ${engine.isConsultant(emp) ? 'fee statement (professional fees)' : 'payslip'} for ${month}.\n\n`}` +
          (pw ? `The PDF is protected: open it with ${password === 'pan' ? 'your PAN in capital letters' : 'your date of birth as DDMMYYYY'}.\n\n` : '') +
          `Regards,\n${company.signatory || 'HR'}\n${company.name}`;
        await docs.sendEmail({ to: t.email, toName: emp.name, replyTo: company.email || undefined, subject, text,
          attachments: [{ name: `${engine.isConsultant(emp) ? 'Fee_Statement' : 'Payslip'}_${emp.code}_${run.month}.pdf`, buffer }] });
        result = { ok: true, at: store.now(), to: t.email, by: state.by };
        state.sent++;
      } catch (err) {
        result = { ok: false, at: store.now(), to: t.email, error: err.message, by: state.by };
        state.failed++;
      }
      state.done++;
      await store.update('runs', run.id, (cur) => ({ ...cur, payslipEmails: { ...(cur.payslipEmails || {}), [t.employeeId]: result } }));
      await new Promise((r) => setTimeout(r, Number(process.env.PAYSLIP_EMAIL_GAP_MS ?? 150)));
    }
    state.running = false;
    state.finishedAt = store.now();
    await store.append('audit', { at: store.now(), userId: null, username: state.by, role: '', action: `emailed payslips for ${run.month}: ${state.sent} sent, ${state.failed} failed`, ip: '' }, 20000);
  })().catch((err) => { state.running = false; state.error = err.message; });
}));

// ---------------------------------------------------------------- letters & F&F
scoped.get('/letters/:type/:eid.pdf', wrap(async (req, res) => {
  const emp = await store.get('employees', req.params.eid);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  if (!pdf.DEFAULT_TEMPLATES[req.params.type]) throw notFound('Unknown letter');
  const buf = await pdf.letterPdf(req.company, applyCurrentSalary(emp), req.params.type, await salaryOpts(req.company, emp));
  res.type('application/pdf').set('Content-Disposition', `inline; filename="${req.params.type}_${emp.code}.pdf"`).send(buf);
}));

async function computeFnf(req) {
  const emp = await store.get('employees', req.params.eid);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  const q = { ...req.query, ...(req.body || {}) };
  const lwd = q.lastWorkingDay || emp.exitDate;
  if (!DATE_RE.test(lwd || '')) throw bad('Set the last working day.');
  let elBalance = q.elBalance;
  if (elBalance === undefined || elBalance === '') {
    const bal = (await leaveBalances(req.company, emp, Number(lwd.slice(0, 4)))).find((b) => b.code === 'EL');
    elBalance = bal ? Math.max(0, bal.balance) : 0;
  }
  const loans = await store.list('loans', (l) => l.employeeId === emp.id);
  const loanOutstanding = loans.reduce((s, l) => s + Math.max(0, l.amount - loanRecovered(l)), 0);
  emp.salary = engine.salaryOn(applyCurrentSalary(emp), lwd);
  const result = engine.fullAndFinal({ emp, lastWorkingDay: lwd, elBalance, noticeShortfallDays: q.noticeShortfallDays, otherPayable: q.otherPayable, otherRecoverable: q.otherRecoverable, loanOutstanding });
  return { emp, lwd, result: { ...result, elBalance: Number(elBalance) } };
}

scoped.get('/fnf/:eid.pdf', wrap(async (req, res) => {
  const { emp, lwd, result } = await computeFnf(req);
  res.type('application/pdf').set('Content-Disposition', `inline; filename="FnF_${emp.code}.pdf"`).send(await pdf.fnfPdf(req.company, emp, result, lwd));
}));
scoped.get('/fnf/:eid', wrap(async (req, res) => { const { result } = await computeFnf(req); res.json(result); }));

// ---------------------------------------------------------------- joining / exit documents
function docTitle(company, key) {
  if (docs.DOC_TITLES[key]) return docs.DOC_TITLES[key];
  const t = (company.letterTemplates && company.letterTemplates[key]) || pdf.DEFAULT_TEMPLATES[key];
  return t ? t.title : key;
}

// ---------------------------------------------------------------- employee documents on file
const FILE_MIMES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_FILE = 10 * 1024 * 1024;
const fileTypeOf = (key) => docs.FILE_TYPES.find((t) => t.key === key) || docs.FILE_TYPES[docs.FILE_TYPES.length - 1];

async function employeeOf(req, id) {
  const emp = await store.get('employees', id);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  return emp;
}

scoped.get('/employees/:eid/files', wrap(async (req, res) => {
  await employeeOf(req, req.params.eid);
  const list = await store.list('empDocs', (d) => d.employeeId === req.params.eid);
  res.json(list.sort((a, b) => (b.at || '').localeCompare(a.at || '')));
}));

scoped.post('/employees/:eid/files', wrap(async (req, res) => {
  const emp = await employeeOf(req, req.params.eid);
  const b = req.body || {};
  const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(String(b.data || ''));
  if (!m || !FILE_MIMES[m[1]]) throw bad('Upload a PDF or an image (JPG / PNG / WEBP).');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) throw bad('The file is empty.');
  if (buf.length > MAX_FILE) throw bad('The file is larger than 10 MB. Please scan at a lower resolution.');
  // Check the content really is what it claims to be.
  const sig = buf.subarray(0, 12).toString('latin1');
  const ok = { 'application/pdf': sig.startsWith('%PDF'), 'image/jpeg': buf[0] === 0xff && buf[1] === 0xd8, 'image/png': sig.startsWith('\x89PNG'), 'image/webp': sig.startsWith('RIFF') && sig.slice(8, 12) === 'WEBP' }[m[1]];
  if (!ok) throw bad('That file does not look like a real PDF or image.');
  const type = fileTypeOf(b.type);
  const stage = ['joining', 'exit', 'other'].includes(b.stage) ? b.stage : type.stage;
  const ext = FILE_MIMES[m[1]];
  const base = `${type.key === 'other' && b.note ? String(b.note) : type.label}`.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'document';
  const fileId = await store.putFile(m[1], buf);
  const rec = await store.insert('empDocs', {
    companyId: req.company.id, employeeId: emp.id, type: type.key, label: type.key === 'other' && b.note ? String(b.note).slice(0, 80) : type.label,
    stage, note: String(b.note || '').slice(0, 300), fileId, mime: m[1], size: buf.length,
    fileName: `${emp.code}_${base}.${ext}`, originalName: String(b.fileName || '').slice(0, 120), by: req.user.name, at: store.now()
  });
  audit(req, `uploaded ${rec.label} for ${emp.name} (${emp.code})`);
  res.json(rec);
}));

scoped.get('/employees/:eid/files/:did', wrap(async (req, res) => {
  const d = await store.get('empDocs', req.params.did);
  if (!d || d.employeeId !== req.params.eid || d.companyId !== req.company.id) throw notFound();
  const f = await store.getFile(d.fileId);
  if (!f) throw notFound();
  res.set('Cache-Control', 'private, no-store').type(d.mime)
    .set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${d.fileName}"`).send(f.data);
}));

scoped.delete('/employees/:eid/files/:did', wrap(async (req, res) => {
  const d = await store.get('empDocs', req.params.did);
  if (!d || d.employeeId !== req.params.eid || d.companyId !== req.company.id) throw notFound();
  await store.remove('empDocs', d.id);
  // Keep the file if a download link already sent still points to it.
  const shared = (await store.list('docShares')).some((s) => s.files.some((f) => f.fileId === d.fileId));
  if (!shared) await store.deleteFile(d.fileId);
  audit(req, `deleted ${d.label} of employee ${d.employeeId}`);
  res.json({ ok: true });
}));

// All documents on file (optionally one stage) as a ZIP, in folders by stage.
scoped.get('/employees/:eid/files.zip', wrap(async (req, res) => {
  const emp = await employeeOf(req, req.params.eid);
  const stage = req.query.stage;
  const list = await store.list('empDocs', (d) => d.employeeId === emp.id && (!stage || d.stage === stage));
  if (!list.length) throw bad('No documents on file yet.');
  const STAGE = { joining: 'Joining', exit: 'Exit', other: 'Other' };
  const files = [];
  for (const d of list) {
    const f = await store.getFile(d.fileId);
    if (f) files.push({ name: `${STAGE[d.stage] || 'Other'}/${d.fileName}`, data: f.data });
  }
  const buf = zip(files);
  audit(req, `downloaded documents of ${emp.name} (${emp.code})`);
  res.type('application/zip').set('Content-Disposition', `attachment; filename="${emp.code}_${emp.name.replace(/[^A-Za-z0-9]+/g, '_')}_documents${stage ? `_${stage}` : ''}.zip"`).send(buf);
}));

scoped.get('/employees/:eid/salary-structure.pdf', wrap(async (req, res) => {
  const emp = applyCurrentSalary(await employeeOf(req, req.params.eid));
  const buf = await pdf.salaryStructurePdf(req.company, emp, await salaryOpts(req.company, emp), currentRevisionDate(emp));
  res.type('application/pdf').set('Content-Disposition', `inline; filename="Salary_Structure_${emp.code}.pdf"`).send(buf);
}));

function currentRevisionDate(emp) {
  let cur = null;
  for (const r of engine.revisionsOf(emp)) if (r.effectiveFrom <= today()) cur = r;
  return cur ? cur.effectiveFrom : emp.doj;
}

// What can be picked under "Choose documents".
async function customDocChoices(company, emp) {
  const letters = Object.keys(pdf.DEFAULT_TEMPLATES).map((k) => ({ key: k, title: docTitle(company, k) }));
  const uploads = (await store.list('empDocs', (d) => d.employeeId === emp.id))
    .map((d) => ({ key: `upload:${d.id}`, title: `${d.label} (on file)`, upload: true, docId: d.id }));
  return [{ key: 'salary_structure', title: 'Salary Structure' }, ...letters, { key: 'fnf', title: docs.DOC_TITLES.fnf }, ...uploads];
}

scoped.get('/employees/:eid/documents', wrap(async (req, res) => {
  const emp = await store.get('employees', req.params.eid);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  const company = req.company;
  const packs = Object.fromEntries(Object.entries(docs.PACKS).map(([k, p]) => [k, { ...p, docs: p.docs.map((d) => ({ key: d, title: docTitle(company, d) })) }]));
  packs.custom.docs = await customDocChoices(company, emp);
  const subject = (pack) => `${company.name}: ${pack === 'exit' ? 'Exit documents' : 'Welcome — your joining documents'} (${emp.name})`;
  const message = (pack) => (pack === 'exit'
    ? `Dear ${emp.name},\n\nPlease find your exit documents from ${company.name} attached: relieving letter, experience certificate, exit undertaking and full & final settlement statement.\n\nPlease sign and return the exit undertaking.\n\nWe wish you all the best.\n\nRegards,\n${company.signatory || 'HR'}\n${company.name}`
    : `Dear ${emp.name},\n\nWelcome to ${company.name}! Please find your offer letter, appointment letter and non-disclosure agreement attached.\n\nPlease read them, sign where indicated and return a signed copy to HR.\n\nRegards,\n${company.signatory || 'HR'}\n${company.name}`);
  res.json({
    packs, emailConfigured: docs.emailConfigured(),
    to: emp.email || '', whatsapp: emp.phone || '', cc: company.docCc || '',
    subjects: { joining: subject('joining'), exit: subject('exit'), custom: `${company.name}: documents for ${emp.name}` },
    messages: { joining: message('joining'), exit: message('exit'), custom: `Dear ${emp.name},\n\nPlease find the requested documents attached.\n\nRegards,\n${company.signatory || 'HR'}\n${company.name}` },
    log: (emp.documentLog || []).slice().reverse()
  });
}));

scoped.post('/employees/:eid/documents/send', wrap(async (req, res) => {
  const b = req.body || {};
  const emp0 = await store.get('employees', req.params.eid);
  if (!emp0 || emp0.companyId !== req.company.id) throw notFound();
  const emp = applyCurrentSalary(emp0);
  const pack = docs.PACKS[b.pack];
  if (!pack) throw bad('Choose joining or exit documents.');
  const allowed = b.pack === 'custom' ? (await customDocChoices(req.company, emp)).map((d) => d.key) : pack.docs;
  const keys = (Array.isArray(b.docs) ? b.docs : allowed).filter((k) => allowed.includes(k));
  if (!keys.length) throw bad('Choose at least one document.');
  const to = String(b.to || '').trim();
  if (to && !EMAIL_RE.test(to)) throw bad('The employee email address looks wrong.');
  const cc = cleanEmails(b.cc, 'CC');
  if (b.whatsapp && !docs.waNumber(b.whatsapp)) throw bad('The WhatsApp number looks wrong — use a 10-digit mobile number.');
  if (b.pack === 'exit' && !emp.exitDate && keys.some((k) => k !== 'fnf')) throw bad('Set the employee\'s exit date first (Employees → open employee).');

  // Build the PDFs once and keep them, so the link always shows what was sent.
  const files = [];
  for (const key of keys) {
    let buffer, title, name, mime = 'application/pdf', fileId;
    if (key.startsWith('upload:')) {
      // A document kept on file: send it as it is.
      const d = await store.get('empDocs', key.slice(7));
      if (!d || d.employeeId !== emp.id) continue;
      const f = await store.getFile(d.fileId);
      if (!f) continue;
      buffer = f.data; mime = d.mime; fileId = d.fileId; title = d.label; name = d.fileName;
    } else {
      if (key === 'fnf') {
        const r = await computeFnf({ ...req, params: { ...req.params }, query: {}, body: b.fnf || {} });
        buffer = await pdf.fnfPdf(req.company, r.emp, r.result, r.lwd);
      } else if (key === 'salary_structure') {
        buffer = await pdf.salaryStructurePdf(req.company, emp, await salaryOpts(req.company, emp), currentRevisionDate(emp));
      } else buffer = await pdf.letterPdf(req.company, emp, key, await salaryOpts(req.company, emp));
      title = docTitle(req.company, key);
      name = `${title.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}_${emp.code}.pdf`;
      fileId = await store.putFile('application/pdf', buffer);
    }
    files.push({ key, title, name, buffer, mime, fileId });
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + 30 * 86400e3).toISOString();
  await store.insert('docShares', {
    token, companyId: req.company.id, companyName: req.company.name, employeeId: emp.id, employeeName: emp.name,
    pack: b.pack, packTitle: pack.title, files: files.map(({ buffer, ...f }) => f), expiresAt, createdBy: req.user.name
  });
  const origin = process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/$/, '') : `${req.protocol}://${req.get('host')}`;
  const link = `${origin}/d/${token}`;
  const subject = String(b.subject || `${req.company.name}: ${pack.title} (${emp.name})`).slice(0, 200);
  const message = String(b.message || '').slice(0, 5000);
  const text = `${message}\n\nDownload the documents (link valid for 30 days):\n${link}`;

  let emailSent = false, emailError = '';
  if (to && b.sendEmail !== false && docs.emailConfigured()) {
    try {
      await docs.sendEmail({ to, toName: emp.name, cc, replyTo: req.company.email || undefined, subject, text: message, attachments: files });
      emailSent = true;
    } catch (err) { emailError = err.message; }
  }
  const entry = {
    at: store.now(), pack: b.pack, docs: files.map((f) => f.title), to, cc, whatsapp: b.whatsapp ? docs.waNumber(b.whatsapp) : '',
    emailSent, by: req.user.name, link
  };
  await store.update('employees', emp.id, (cur) => ({ ...cur, documentLog: [...(cur.documentLog || []), entry].slice(-50) }));
  audit(req, `${pack.title.toLowerCase()} for ${emp.name} (${emp.code})${emailSent ? ` emailed to ${to}${cc ? ` cc ${cc}` : ''}` : ''}`);
  res.json({
    link, emailSent, emailError, emailConfigured: docs.emailConfigured(),
    mailtoUrl: to && !emailSent ? docs.mailtoUrl({ to, cc, subject, text }) : '',
    waUrl: b.whatsapp ? docs.waUrl(b.whatsapp, `${message.split('\n\nRegards')[0]}\n\nYour documents: ${link}`) : ''
  });
}));

// ---------------------------------------------------------------- dashboard
scoped.get('/dashboard', wrap(async (req, res) => {
  const cid = req.company.id;
  const today = new Date().toISOString().slice(0, 10);
  const [employees, runs, leaves, tickets, announcements, holidays, loans] = await Promise.all(
    ['employees', 'runs', 'leaves', 'tickets', 'announcements', 'holidays', 'loans'].map((n) => store.list(n, (r) => r.companyId === cid))
  );
  const active = employees.filter((e) => !e.exitDate || e.exitDate >= today);
  const lastRun = runs.filter((r) => r.status === 'finalized').sort((a, b) => b.month.localeCompare(a.month))[0];
  const draft = runs.find((r) => r.status === 'draft');

  // Statutory due dates for last month's payroll.
  const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1);
  const prevMonth = d.toISOString().slice(0, 7);
  const thisMonth = today.slice(0, 7);
  const dueDates = [
    { what: `TDS deposit (salary for ${prevMonth}) — Challan ITNS 281`, due: `${thisMonth}-07` },
    { what: `PF ECR + challan for ${prevMonth}`, due: `${thisMonth}-15` },
    { what: `ESI contribution for ${prevMonth}`, due: `${thisMonth}-15` },
    { what: 'Professional Tax — as per state rules', due: `${thisMonth}-${req.company.ptState === 'MH' ? engine.daysInMonth(thisMonth) : 15}` }
  ];
  res.json({
    counts: {
      employees: active.length,
      pfMembers: active.filter((e) => e.pfApplicable).length,
      esiMembers: active.filter((e) => e.esiApplicable).length,
      pendingLeaves: leaves.filter((l) => l.status === 'pending').length,
      claimsToApprove: (await store.list('claims', (c) => c.companyId === req.company.id && c.status === 'submitted')).length,
      openTickets: tickets.filter((t) => t.status === 'open' || t.status === 'in_progress').length,
      activeLoans: loans.filter((l) => l.amount - loanRecovered(l) > 0).length,
      monthlyCtc: active.reduce((s, e) => s + engine.monthlyFixedGross(e), 0)
    },
    lastRun: lastRun ? { id: lastRun.id, month: lastRun.month, totals: lastRun.totals, challan: lastRun.challan, esiSummary: lastRun.esiSummary } : null,
    draftRun: draft ? { id: draft.id, month: draft.month } : null,
    dueDates,
    upcomingHolidays: holidays.filter((h) => h.date >= today).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 5),
    announcements: announcements.sort((a, b) => (b.pinned - a.pinned) || b.createdAt.localeCompare(a.createdAt)).slice(0, 5),
    birthdays: active.filter((e) => e.dob && e.dob.slice(5, 7) === today.slice(5, 7)).map((e) => ({ name: e.name, date: e.dob.slice(5) })),
    anniversaries: active.filter((e) => e.doj && e.doj.slice(5, 7) === today.slice(5, 7) && e.doj.slice(0, 4) < today.slice(0, 4)).map((e) => ({ name: e.name, years: Number(today.slice(0, 4)) - Number(e.doj.slice(0, 4)) }))
  });
}));

// ---------------------------------------------------------------- errors
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (!(err instanceof HttpError)) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong on the server.' });
});

async function start(port = PORT) {
  // Hosts like Render wipe local files on every restart — never run there without a database.
  if ((process.env.RENDER || process.env.NODE_ENV === 'production') && !db.isEnabled()) {
    throw new Error('DATABASE_URL is not set. Add your Supabase connection string, otherwise all data would be lost on restart.');
  }
  if (db.isEnabled()) {
    try { await db.ensureSchema(); } catch (err) {
      throw new Error(`Cannot reach the database (${err.message}). If you use Supabase's free plan, the project may be paused after a week without use: open supabase.com, select the project and click "Restore project", then redeploy.`);
    }
  }
  await auth.bootstrapMaster();
  await auth.getSecret();
  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      console.log(`Payroll app running at http://localhost:${server.address().port} (storage: ${store.usingDatabase ? 'Postgres' : 'local JSON files'})`);
      resolve(server);
    });
  });
}

if (require.main === module) {
  start().catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { app, start };
