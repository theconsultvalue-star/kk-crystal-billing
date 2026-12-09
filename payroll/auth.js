// Users, passwords, sessions and roles.
//
// Roles:
//   master — the owner. Everything, incl. users, companies, backups, audit log.
//   staff  — internal team. Runs payroll and the HR desk for the companies
//            assigned to them (or all companies). Cannot manage users, delete
//            companies, reopen a finalized payroll or restore backups.
//   client — a client company's login. Sees only their own company: can view
//            and download everything, record leave, raise/reply to tickets
//            and approve or reject expense claims.
//   employee — one employee of one company. Can only submit their own
//            reimbursement claims (receipt screenshots) and see their status.
const crypto = require('crypto');
const store = require('./store');

const ROLES = ['master', 'staff', 'client', 'employee'];
const SESSION_HOURS = Number(process.env.SESSION_HOURS) || 12;
const COOKIE = 'payroll_session';
const MIN_PASSWORD = 8;

// ---- password hashing (scrypt) ----
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const test = crypto.scryptSync(String(password), salt, 64);
  const known = Buffer.from(hash, 'hex');
  return known.length === test.length && crypto.timingSafeEqual(known, test);
}

function checkPasswordStrength(pw) {
  if (String(pw || '').length < MIN_PASSWORD) return `Password must be at least ${MIN_PASSWORD} characters.`;
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'Password must contain letters and numbers.';
  return null;
}

// ---- session signing secret: env var, else generated once and stored ----
let secret = null;
async function getSecret() {
  if (secret) return secret;
  if (process.env.SESSION_SECRET) return (secret = process.env.SESSION_SECRET);
  const rows = await store.list('secrets');
  let row = rows.find((r) => r.id === 'session');
  if (!row) row = await store.insert('secrets', { id: 'session', value: crypto.randomBytes(32).toString('hex') });
  return (secret = row.value);
}

const b64 = (s) => Buffer.from(s).toString('base64url');
async function sign(payload) {
  const body = b64(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', await getSecret()).update(body).digest('base64url');
  return `${body}.${mac}`;
}
async function unsign(token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const expect = crypto.createHmac('sha256', await getSecret()).update(body).digest('base64url');
  if (expect.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(mac))) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString()); } catch (e) { return null; }
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setSessionCookie(req, res, token, maxAgeSec) {
  const secure = req.secure ? '; Secure' : '';
  res.append('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
}

async function issueSession(req, res, user) {
  const token = await sign({ u: user.id, v: user.tokenVersion || 0, exp: Date.now() + SESSION_HOURS * 3600e3 });
  setSessionCookie(req, res, token, SESSION_HOURS * 3600);
}

function clearSession(req, res) {
  setSessionCookie(req, res, '', 0);
}

// ---- brute-force protection: 5 failures per IP+username → 15 min lock ----
const failures = new Map();
const LOCK_AFTER = 5, LOCK_MS = 15 * 60e3;
function loginBlocked(key) {
  const f = failures.get(key);
  if (!f) return false;
  if (f.until && f.until > Date.now()) return Math.ceil((f.until - Date.now()) / 60e3);
  if (f.until) failures.delete(key);
  return false;
}
function noteFailure(key) {
  const f = failures.get(key) || { n: 0 };
  f.n += 1;
  if (f.n >= LOCK_AFTER) { f.until = Date.now() + LOCK_MS; f.n = 0; }
  failures.set(key, f);
}
const noteSuccess = (key) => failures.delete(key);

// ---- users ----
const publicUser = (u) => u && ({
  id: u.id, username: u.username, name: u.name, role: u.role, email: u.email || '',
  allCompanies: u.role === 'master' || !!u.allCompanies, companyIds: u.companyIds || [], employeeId: u.employeeId || null,
  canEditSalary: canEditSalary(u),
  active: u.active !== false, mustChangePassword: !!u.mustChangePassword, lastLoginAt: u.lastLoginAt || null, createdAt: u.createdAt
});

async function findByUsername(username) {
  const users = await store.list('users');
  return users.find((u) => u.username === String(username || '').trim().toLowerCase()) || null;
}

// Create the first master login from env vars when there are no users yet.
async function bootstrapMaster() {
  const users = await store.list('users');
  if (users.length) return;
  const username = (process.env.MASTER_USERNAME || 'admin').toLowerCase();
  let password = process.env.MASTER_PASSWORD;
  if (!password) {
    if (store.usingDatabase) {
      throw new Error('MASTER_PASSWORD must be set to create the first master login on a hosted deployment.');
    }
    password = 'changeme1';
    console.warn(`WARNING: no users yet — created master "${username}" with password "changeme1". You will be asked to change it at first login.`);
  }
  await store.insert('users', {
    username, name: process.env.MASTER_NAME || 'Master Admin', role: 'master', allCompanies: true, companyIds: [],
    active: true, passwordHash: hashPassword(password), tokenVersion: 0, mustChangePassword: !process.env.MASTER_PASSWORD
  });
  console.log(`Created master login "${username}".`);
}

// Express middleware: attaches req.user, or 401.
async function requireUser(req, res, next) {
  try {
    const payload = await unsign(readCookie(req, COOKIE));
    if (!payload || payload.exp < Date.now()) return res.status(401).json({ error: 'Please log in.' });
    const user = await store.get('users', payload.u);
    if (!user || user.active === false || (user.tokenVersion || 0) !== payload.v) {
      clearSession(req, res);
      return res.status(401).json({ error: 'Your session has ended. Please log in again.' });
    }
    req.user = user;
    // Until a temporary password is changed, only the account endpoints work.
    if (user.mustChangePassword && !/^\/api\/(me|logout)/.test(req.originalUrl)) {
      return res.status(403).json({ error: 'Change your password to continue.', mustChangePassword: true });
    }
    next();
  } catch (err) { next(err); }
}

function canAccessCompany(user, companyId) {
  if (user.role === 'master' || (user.role === 'staff' && user.allCompanies)) return true;
  return (user.companyIds || []).includes(companyId);
}

const isMaster = (u) => u.role === 'master';
// Setting and revising salaries: the master, and staff logins given the right.
function canEditSalary(u) { return u.role === 'master' || (u.role === 'staff' && !!u.canEditSalary); }
const isStaffOrMaster = (u) => u.role === 'master' || u.role === 'staff';

module.exports = {
  ROLES, COOKIE, MIN_PASSWORD, hashPassword, verifyPassword, checkPasswordStrength,
  issueSession, clearSession, loginBlocked, noteFailure, noteSuccess,
  publicUser, findByUsername, bootstrapMaster, requireUser, canAccessCompany, isMaster, canEditSalary, isStaffOrMaster, getSecret
};
