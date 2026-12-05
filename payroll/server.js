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
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});

const jsonSmall = express.json({ limit: '5mb' });
const jsonLarge = express.json({ limit: '100mb' });
app.use((req, res, next) => (req.path === '/api/restore' ? jsonLarge : jsonSmall)(req, res, next));
app.use(express.static(path.join(__dirname, 'public')));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);
const notFound = (what = 'Not found') => new HttpError(404, what);
const forbidden = (msg = 'You do not have permission to do that.') => new HttpError(403, msg);

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Health check for the host (no data, no login).
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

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
    variableEarnings: engine.VARIABLE_EARNINGS,
    ptStates: Object.entries(engine.PT_STATES).map(([code, s]) => ({ code, label: s.label })),
    employeeOptions: EMP_OPTIONS,
    letterTypes: Object.entries(pdf.DEFAULT_TEMPLATES).map(([key, t]) => ({ key, title: t.title })),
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
  return u;
}

async function assertMasterRemains(changingId, next) {
  const users = await store.list('users');
  const masters = users.map((u) => (u.id === changingId ? next : u)).filter((u) => u && u.role === 'master' && u.active !== false);
  if (!masters.length) throw bad('There must always be at least one active master login.');
}

function validateScope(u) {
  if (u.role === 'master') { u.allCompanies = true; u.companyIds = []; }
  if (u.role === 'client') {
    u.allCompanies = false;
    if (!u.companyIds || !u.companyIds.length) throw bad('Pick the company (or companies) this client can see.');
  }
  if (u.role === 'staff' && !u.allCompanies && (!u.companyIds || !u.companyIds.length)) throw bad('Give staff access to all companies or pick at least one.');
}

app.get('/api/users', masterOnly, wrap(async (req, res) => {
  res.json((await store.list('users')).map(auth.publicUser));
}));

app.post('/api/users', masterOnly, wrap(async (req, res) => {
  const u = { allCompanies: false, companyIds: [], active: true, ...cleanUserInput(req.body || {}, { creating: true }) };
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
  signatory: '', signatoryTitle: 'HR Manager'
};

app.get('/api/companies', wrap(async (req, res) => {
  const companies = (await store.list('companies')).filter((c) => auth.canAccessCompany(req.user, c.id));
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

// All /api/c/:cid/* routes are scoped to one company the user may access.
// Clients may read everything, and only change: record leave, raise tickets
// and reply to tickets. Reopening a finalized payroll is master-only.
const CLIENT_WRITES = [/^POST \/tickets$/, /^POST \/tickets\/[^/]+\/comments$/, /^POST \/leaves$/];
const MASTER_WRITES = [/^POST \/runs\/[^/]+\/reopen$/];
const scoped = express.Router({ mergeParams: true });
app.use('/api/c/:cid', wrap(async (req, res, next) => {
  if (!auth.canAccessCompany(req.user, req.params.cid)) throw notFound('Company not found');
  const company = await store.get('companies', req.params.cid);
  if (!company) throw notFound('Company not found');
  req.company = { ...COMPANY_DEFAULTS, ...company };
  if (req.method !== 'GET') {
    const sig = `${req.method} ${req.path}`;
    if (MASTER_WRITES.some((r) => r.test(sig)) && !auth.isMaster(req.user)) throw forbidden('Only the master login can reopen a finalized payroll.');
    if (req.user.role === 'client' && !CLIENT_WRITES.some((r) => r.test(sig))) throw forbidden('Your login can view this company but not change it.');
  }
  next();
}), scoped);

// ---------------------------------------------------------------- employees
const EMP_BOOL = ['pfApplicable', 'esiApplicable', 'ptApplicable', 'lwfApplicable', 'epsEligible', 'pfOnActual', 'esiContinueCover', 'disabled'];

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
  if (e.salary) {
    const s = {};
    for (const c of engine.FIXED_COMPONENTS) s[c.key] = Math.max(0, Number(e.salary[c.key]) || 0);
    e.salary = s;
  }
  if (e.leaveOpening) {
    const lo = {};
    for (const [k, v] of Object.entries(e.leaveOpening)) lo[k] = Number(v) || 0;
    e.leaveOpening = lo;
  }
  for (const k of ['vpfPercent', 'taxDeductions', 'ctcAnnual']) if (k in e) e[k] = Number(e[k]) || 0;
  for (const k of ['fatherName', 'motherName', 'spouseName']) if (k in e) e[k] = String(e[k] ?? '').trim();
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
  res.json(await store.list('employees', (e) => e.companyId === req.company.id));
}));

scoped.post('/employees', wrap(async (req, res) => {
  const e = { ...EMP_DEFAULTS, ...cleanEmployee(req.body || {}), companyId: req.company.id };
  await validateEmployee(req.company.id, e);
  res.json(await store.insert('employees', e));
}));

scoped.put('/employees/:id', wrap(async (req, res) => {
  const cur = await store.get('employees', req.params.id);
  if (!cur || cur.companyId !== req.company.id) throw notFound();
  const next = { ...cur, ...cleanEmployee(req.body || {}) };
  await validateEmployee(req.company.id, next, cur.id);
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
const IMPORT_COLUMNS = ['code', 'name', 'gender', 'dob', 'fatherName', 'motherName', 'spouseName', 'maritalStatus', 'bloodGroup', 'religion', 'category', 'doj', 'designation', 'department', 'email', 'phone', 'address', 'pan', 'aadhaar', 'uan', 'pfJoinDate', 'esiNumber', 'esiJoinDate', 'bankName', 'bankAccount', 'bankIfsc', ...engine.FIXED_COMPONENTS.map((c) => c.key), 'pfApplicable', 'esiApplicable', 'ptApplicable', 'taxRegime', 'nomineeName', 'nomineeRelation', 'nomineeDob', 'nomineeShare'];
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
    'Mobile', 'Email', 'Address', 'Aadhaar', 'PAN', 'Designation', 'Department', 'Location', 'Date of Joining', 'Exit Date', 'Exit Reason',
    'PF Applicable', 'UAN', 'PF Member ID', 'PF Joining Date', 'ESI Applicable', 'ESI IP No', 'ESI Joining Date',
    'Bank', 'Account No', 'IFSC', ...engine.FIXED_COMPONENTS.map((c) => c.label), 'Monthly Gross'];
  for (let i = 1; i <= maxNom; i++) header.push(`Nominee ${i} Name`, `Nominee ${i} Relationship`, `Nominee ${i} DOB`, `Nominee ${i} Share %`, `Nominee ${i} Mobile`, `Nominee ${i} Address`);
  const yn = (b) => (b ? 'Y' : 'N');
  const rows = emps.map((e) => {
    const row = [e.code, e.name, gender[e.gender] || e.gender || '', e.dob, e.fatherName, e.motherName, e.spouseName, e.maritalStatus, e.bloodGroup, e.religion, e.category,
      e.phone, e.email, e.address, e.aadhaar, e.pan, e.designation, e.department, e.location, e.doj, e.exitDate, e.exitReason,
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
        if (engine.FIXED_COMPONENTS.some((f) => f.key === c)) raw.salary[c] = v;
        else raw[c] = IMPORT_DATES.includes(c) ? normDate(v) : v;
      }
      const nominee = { name: raw.nomineeName, relationship: raw.nomineeRelation, dob: raw.nomineeDob, sharePercent: raw.nomineeShare === undefined || raw.nomineeShare === '' ? (raw.nomineeName ? 100 : 0) : raw.nomineeShare };
      for (const k of ['nomineeName', 'nomineeRelation', 'nomineeDob', 'nomineeShare']) delete raw[k];
      if (nominee.name) raw.nominees = [nominee];
      if (raw.gender) raw.gender = /^f/i.test(raw.gender) ? 'F' : /^o/i.test(raw.gender) ? 'O' : 'M';
      for (const k of ['pfApplicable', 'esiApplicable', 'ptApplicable']) if (raw[k] === '') delete raw[k];
      const e = { ...EMP_DEFAULTS, ...cleanEmployee(raw), companyId: req.company.id };
      if (!e.code || !e.name || !e.doj) throw new Error('code, name and doj are required');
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

// ---------------------------------------------------------------- payroll runs
function sumTotals(rows) {
  const t = { employees: rows.length, gross: 0, net: 0, deductions: 0, pfEmployee: 0, vpf: 0, esiEmployee: 0, pt: 0, lwfEmployee: 0, tds: 0, loan: 0, other: 0, epfWages: 0, eps: 0, employerEpf: 0, edli: 0, esiEmployer: 0, lwfEmployer: 0, employerCost: 0 };
  for (const { result: x } of rows) {
    t.gross += x.gross; t.net += x.net; t.deductions += x.totalDeductions;
    t.pfEmployee += x.deductions.pf; t.vpf += x.deductions.vpf; t.esiEmployee += x.deductions.esi; t.pt += x.deductions.pt;
    t.lwfEmployee += x.deductions.lwf; t.tds += x.deductions.tds; t.loan += x.deductions.loan; t.other += x.deductions.other;
    t.epfWages += x.pf.epfWages; t.eps += x.pf.eps; t.employerEpf += x.pf.employerEpf; t.edli += x.pf.edli;
    t.esiEmployer += x.esi.employer; t.lwfEmployer += x.lwf.employer; t.employerCost += x.employerCost;
  }
  return t;
}

// Recompute a draft run against current masters: adds new joiners, drops
// those no longer on rolls, refreshes auto LOP (from approved unpaid leave)
// and auto loan EMIs unless the user has overridden them.
async function recomputeRun(run, company) {
  const employees = await store.list('employees', (e) => e.companyId === company.id && engine.isOnRolls(e, run.month));
  const holidays = await store.list('holidays', (h) => h.companyId === company.id);
  const leaves = await store.list('leaves', (l) => l.companyId === company.id && l.status === 'approved');
  const loans = await store.list('loans', (l) => l.companyId === company.id);
  const unpaid = new Set(leaveTypesOf(company).filter((t) => !t.paid).map((t) => t.code));
  const from = engine.monthStart(run.month), to = engine.monthEnd(run.month);
  const prevRows = new Map((run.rows || []).map((r) => [r.employeeId, r]));

  const rows = employees
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }))
    .map((emp) => {
      const prev = prevRows.get(emp.id) || { input: {} };
      const input = { ...prev.input };
      if (!input.lopManual) {
        input.lopDays = leaves.filter((l) => l.employeeId === emp.id && unpaid.has(l.type))
          .reduce((s, l) => s + leaveDaysBetween(l, company, holidays, from, to), 0);
      }
      if (!input.loanManual) {
        input.loanRecovery = loans
          .filter((l) => l.employeeId === emp.id && l.startMonth <= run.month)
          .reduce((s, l) => s + Math.max(0, Math.min(l.emi, l.amount - loanRecovered(l, run.id))), 0);
      }
      return { employeeId: emp.id, input, emp, result: engine.computeEmployeePay(emp, company, run.month, input) };
    });
  return { ...run, rows, totals: sumTotals(rows), challan: engine.pfChallan(rows), esiSummary: engine.esiSummary(rows) };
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

const INPUT_KEYS = ['lopDays', 'overtime', 'incentive', 'bonus', 'arrears', 'reimbursement', 'otherDeduction', 'loanRecovery', 'tdsOverride'];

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
    }
    if (u.resetAuto) { delete input.lopManual; delete input.loanManual; }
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
  res.json(await store.update('runs', run.id, { ...run, status: 'finalized', finalizedAt: store.now() }));
}));

scoped.post('/runs/:rid/reopen', wrap(async (req, res) => {
  const run = await loadRun(req);
  if (run.status !== 'finalized') throw bad('Only a finalized payroll can be reopened.');
  const loans = await store.list('loans', (l) => l.companyId === req.company.id && (l.recoveries || []).some((x) => x.runId === run.id));
  for (const loan of loans) await store.update('loans', loan.id, (cur) => ({ ...cur, recoveries: cur.recoveries.filter((x) => x.runId !== run.id) }));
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

scoped.get('/runs/:rid/payslips.pdf', wrap(async (req, res) => {
  const run = await runForExport(req);
  const rows = req.query.employee ? run.rows.filter((r) => r.employeeId === req.query.employee) : run.rows;
  const buf = await pdf.payslipsPdf(req.company, run, rows);
  const name = rows.length === 1 ? `Payslip_${rows[0].emp.code}_${run.month}.pdf` : `${fileBase(req.company, run, 'Payslips')}.pdf`;
  res.type('application/pdf').set('Content-Disposition', `inline; filename="${name}"`).send(buf);
}));

// ---------------------------------------------------------------- letters & F&F
scoped.get('/letters/:type/:eid.pdf', wrap(async (req, res) => {
  const emp = await store.get('employees', req.params.eid);
  if (!emp || emp.companyId !== req.company.id) throw notFound();
  if (!pdf.DEFAULT_TEMPLATES[req.params.type]) throw notFound('Unknown letter');
  const buf = await pdf.letterPdf(req.company, emp, req.params.type);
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
  const result = engine.fullAndFinal({ emp, lastWorkingDay: lwd, elBalance, noticeShortfallDays: q.noticeShortfallDays, otherPayable: q.otherPayable, otherRecoverable: q.otherRecoverable, loanOutstanding });
  return { emp, lwd, result: { ...result, elBalance: Number(elBalance) } };
}

scoped.get('/fnf/:eid.pdf', wrap(async (req, res) => {
  const { emp, lwd, result } = await computeFnf(req);
  res.type('application/pdf').set('Content-Disposition', `inline; filename="FnF_${emp.code}.pdf"`).send(await pdf.fnfPdf(req.company, emp, result, lwd));
}));
scoped.get('/fnf/:eid', wrap(async (req, res) => { const { result } = await computeFnf(req); res.json(result); }));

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
  if (db.isEnabled()) await db.ensureSchema();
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
