// Multi-company payroll, statutory compliance (PF/ESI/PT/LWF/TDS) and HR desk.
// Run with: npm run payroll   (default http://localhost:4322)
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const store = require('./store');
const engine = require('./engine');
const reports = require('./reports');
const pdf = require('./pdf');

const app = express();
const PORT = process.env.PAYROLL_PORT || 4322;

// ---- Login gate (same approach as the billing app) ----
const AUTH_USER = process.env.PAYROLL_USERNAME || process.env.BILLING_USERNAME || 'admin';
const AUTH_PASS = process.env.PAYROLL_PASSWORD || process.env.BILLING_PASSWORD || 'changeme';
if (!process.env.PAYROLL_PASSWORD && !process.env.BILLING_PASSWORD) {
  console.warn('WARNING: PAYROLL_PASSWORD is not set — using the insecure default "changeme". Set PAYROLL_USERNAME/PAYROLL_PASSWORD before deploying anywhere reachable off this machine.');
}
function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
app.use((req, res, next) => {
  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString();
    const i = decoded.indexOf(':');
    if (safeEqual(decoded.slice(0, i), AUTH_USER) && safeEqual(decoded.slice(i + 1), AUTH_PASS)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Payroll"');
  res.status(401).send('Authentication required.');
});

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);
const notFound = (what = 'Not found') => new HttpError(404, what);

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

app.get('/api/meta', (req, res) => {
  res.json({
    fixedComponents: engine.FIXED_COMPONENTS,
    variableEarnings: engine.VARIABLE_EARNINGS,
    ptStates: Object.entries(engine.PT_STATES).map(([code, s]) => ({ code, label: s.label })),
    letterTypes: Object.entries(pdf.DEFAULT_TEMPLATES).map(([key, t]) => ({ key, title: t.title })),
    defaultTemplates: pdf.DEFAULT_TEMPLATES,
    storage: store.usingDatabase ? 'postgres' : 'json'
  });
});

app.get('/api/companies', wrap(async (req, res) => {
  const companies = await store.list('companies');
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

app.post('/api/companies', wrap(async (req, res) => {
  const c = cleanCompany({ ...COMPANY_DEFAULTS, ...req.body });
  if (!c.name) throw bad('Company name is required.');
  res.json(await store.insert('companies', c));
}));

app.put('/api/companies/:id', wrap(async (req, res) => {
  const patch = cleanCompany(req.body || {});
  const updated = await store.update('companies', req.params.id, (cur) => ({ ...cur, ...patch }));
  if (!updated) throw notFound();
  res.json(updated);
}));

app.delete('/api/companies/:id', wrap(async (req, res) => {
  const id = req.params.id;
  if (!(await store.remove('companies', id))) throw notFound();
  for (const col of store.COLLECTIONS.filter((c) => c !== 'companies')) await store.removeWhere(col, (r) => r.companyId === id);
  res.json({ ok: true });
}));

// All /api/c/:cid/* routes are scoped to one company.
const scoped = express.Router({ mergeParams: true });
app.use('/api/c/:cid', wrap(async (req, res, next) => {
  const company = await store.get('companies', req.params.cid);
  if (!company) throw notFound('Company not found');
  req.company = { ...COMPANY_DEFAULTS, ...company };
  next();
}), scoped);

// ---------------------------------------------------------------- employees
const EMP_BOOL = ['pfApplicable', 'esiApplicable', 'ptApplicable', 'lwfApplicable', 'epsEligible', 'pfOnActual', 'esiContinueCover', 'disabled'];

function cleanEmployee(body) {
  const e = { ...body };
  delete e.id; delete e.companyId; delete e.createdAt; delete e.updatedAt;
  for (const k of ['code', 'name', 'pan', 'uan', 'esiNumber', 'aadhaar', 'bankAccount', 'bankIfsc']) if (k in e) e[k] = String(e[k] ?? '').trim();
  if (e.pan) e.pan = e.pan.toUpperCase();
  if (e.bankIfsc) e.bankIfsc = e.bankIfsc.toUpperCase();
  for (const k of ['dob', 'doj', 'exitDate']) {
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
  return e;
}

async function validateEmployee(companyId, e, selfId) {
  if (!e.name) throw bad('Employee name is required.');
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
const IMPORT_COLUMNS = ['code', 'name', 'gender', 'dob', 'doj', 'designation', 'department', 'email', 'phone', 'address', 'pan', 'aadhaar', 'uan', 'esiNumber', 'bankName', 'bankAccount', 'bankIfsc', ...engine.FIXED_COMPONENTS.map((c) => c.key), 'pfApplicable', 'esiApplicable', 'ptApplicable', 'taxRegime'];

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
    'E001', 'Asha Verma', 'F', '1992-04-15', '2024-06-01', 'Accountant', 'Finance', 'asha@example.com', '9800000000', 'Mumbai',
    'ABCDE1234F', '', '100000000001', '1000000001', 'HDFC Bank', '50100000000001', 'HDFC0000001', 12000, 0, 4800, 1600, 1250, 3350, 0, 'Y', 'Y', 'Y', 'new'
  ]]));
});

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
        else raw[c] = ['dob', 'doj'].includes(c) ? normDate(v) : v;
      }
      if (raw.gender) raw.gender = /^f/i.test(raw.gender) ? 'F' : /^o/i.test(raw.gender) ? 'O' : 'M';
      for (const k of ['pfApplicable', 'esiApplicable', 'ptApplicable']) if (raw[k] === '') delete raw[k];
      const e = { ...EMP_DEFAULTS, ...cleanEmployee(raw), companyId: req.company.id };
      if (!e.code || !e.name || !e.doj) throw new Error('code, name and doj are required');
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
  res.json(await store.insert('leaves', { companyId: req.company.id, employeeId, type, from, to: halfDay ? from : to, halfDay: !!halfDay, reason: reason || '', status: 'pending' }));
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
  res.json(await store.update('leaves', leave.id, { status, decidedAt: store.now(), remark: (req.body || {}).remark || '' }));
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
    res.json(await store.insert(name, { ...body, companyId: req.company.id }));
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
  const comment = { at: store.now(), by: (req.body || {}).by || 'HR', text };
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

if (require.main === module) {
  (async () => {
    if (db.isEnabled()) await db.ensureSchema();
    app.listen(PORT, () => console.log(`Payroll app running at http://localhost:${PORT}`));
  })();
}

module.exports = app;
