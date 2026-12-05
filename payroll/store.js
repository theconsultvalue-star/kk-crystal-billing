// Collection storage for the payroll app. Mirrors the billing app: plain JSON
// files locally, the shared Postgres kv_store when DATABASE_URL is set.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../db');

const USE_DB = db.isEnabled();
const DATA_DIR = process.env.PAYROLL_DATA_DIR || path.join(__dirname, '..', 'data', 'payroll');
if (!USE_DB) fs.mkdirSync(DATA_DIR, { recursive: true });

const COLLECTIONS = ['companies', 'employees', 'runs', 'leaves', 'holidays', 'tickets', 'announcements', 'loans'];

const fileFor = (name) => path.join(DATA_DIR, `${name}.json`);

async function readAll(name) {
  if (USE_DB) return db.getDoc(`payroll:${name}`, []);
  try {
    return JSON.parse(fs.readFileSync(fileFor(name), 'utf8'));
  } catch (err) {
    return [];
  }
}

async function writeAll(name, records) {
  if (USE_DB) return db.setDoc(`payroll:${name}`, records);
  const tmp = `${fileFor(name)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
  fs.renameSync(tmp, fileFor(name));
}

// Serialise every read-modify-write so concurrent requests can't lose updates.
let queue = Promise.resolve();
function mutate(name, fn) {
  const run = queue.then(async () => {
    const records = await readAll(name);
    const result = await fn(records);
    await writeAll(name, records);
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
    const rec = { ...record, id: newId(), createdAt: now(), updatedAt: now() };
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
    const next = typeof patch === 'function' ? patch(records[idx]) : { ...records[idx], ...patch };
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

module.exports = { COLLECTIONS, usingDatabase: USE_DB, list, get, insert, insertMany, update, remove, removeWhere, newId, now };
