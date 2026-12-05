// Collection storage: plain JSON files locally, Postgres (payroll_kv) when
// DATABASE_URL is set. Collections are cached in memory after first read and
// written through on every change, so this app must run as ONE instance.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const USE_DB = db.isEnabled();
const DATA_DIR = process.env.PAYROLL_DATA_DIR || path.join(__dirname, 'data');
if (!USE_DB) fs.mkdirSync(DATA_DIR, { recursive: true });

// Business data (included in backups). `users` and `audit` are handled apart.
const COLLECTIONS = ['companies', 'employees', 'runs', 'leaves', 'holidays', 'tickets', 'announcements', 'loans'];
const SYSTEM_COLLECTIONS = ['users', 'audit', 'secrets'];

const fileFor = (name) => path.join(DATA_DIR, `${name}.json`);
const cache = new Map();

async function load(name) {
  if (cache.has(name)) return cache.get(name);
  let records;
  if (USE_DB) records = await db.getDoc(`payroll:${name}`, []);
  else {
    try { records = JSON.parse(fs.readFileSync(fileFor(name), 'utf8')); } catch (err) { records = []; }
  }
  cache.set(name, records);
  return records;
}

async function persist(name, records) {
  if (USE_DB) await db.setDoc(`payroll:${name}`, records);
  else {
    const tmp = `${fileFor(name)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
    fs.renameSync(tmp, fileFor(name));
  }
  cache.set(name, records);
}

// Callers get copies, so nothing outside a mutation can change stored state.
async function readAll(name) {
  return structuredClone(await load(name));
}

// Serialise every read-modify-write so concurrent requests can't lose updates.
// The change is applied to a copy and only becomes visible once saved.
let queue = Promise.resolve();
function mutate(name, fn) {
  const run = queue.then(async () => {
    const records = structuredClone(await load(name));
    const result = await fn(records);
    await persist(name, records);
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

const newId = () => crypto.randomUUID();
const now = () => new Date().toISOString();

async function list(name, filter) {
  const all = await readAll(name);
  return filter ? all.filter(filter) : all;
}

async function get(name, id) {
  return (await readAll(name)).find((r) => r.id === id) || null;
}

function insert(name, record) {
  return mutate(name, (records) => {
    const rec = { ...record, id: record.id || newId(), createdAt: now(), updatedAt: now() };
    records.push(rec);
    return rec;
  });
}

function insertMany(name, list) {
  return mutate(name, (records) => {
    const out = list.map((r) => ({ ...r, id: newId(), createdAt: now(), updatedAt: now() }));
    records.push(...out);
    return out;
  });
}

function update(name, id, patch) {
  return mutate(name, (records) => {
    const idx = records.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const next = typeof patch === 'function' ? patch(structuredClone(records[idx])) : { ...records[idx], ...patch };
    records[idx] = { ...next, id, createdAt: records[idx].createdAt, updatedAt: now() };
    return records[idx];
  });
}

function remove(name, id) {
  return mutate(name, (records) => {
    const idx = records.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    records.splice(idx, 1);
    return true;
  });
}

function removeWhere(name, pred) {
  return mutate(name, (records) => {
    let n = 0;
    for (let i = records.length - 1; i >= 0; i--) {
      if (pred(records[i])) { records.splice(i, 1); n++; }
    }
    return n;
  });
}

// Append to a capped log (newest last).
function append(name, entry, cap) {
  return mutate(name, (records) => {
    records.push({ ...entry, id: newId() });
    if (records.length > cap) records.splice(0, records.length - cap);
  });
}

// Replace a whole collection (used by backup restore).
function replaceAll(name, records) {
  return mutate(name, (current) => { current.splice(0, current.length, ...records); });
}

module.exports = {
  COLLECTIONS, SYSTEM_COLLECTIONS, usingDatabase: USE_DB,
  list, get, insert, insertMany, update, remove, removeWhere, append, replaceAll, newId, now
};
