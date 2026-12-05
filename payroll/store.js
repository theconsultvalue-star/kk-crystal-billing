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
const COLLECTIONS = ['companies', 'employees', 'runs', 'leaves', 'holidays', 'tickets', 'announcements', 'loans', 'claims', 'expenseMemory', 'settings', 'docShares', 'empDocs'];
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

// Insert a record built from the current collection (e.g. next serial number),
// inside the write queue so two requests can't get the same number.
function insertWith(name, build) {
  return mutate(name, (records) => {
    const rec = { ...build(records), id: newId(), createdAt: now(), updatedAt: now() };
    records.push(rec);
    return rec;
  });
}

// ---- binary files (receipt images): Postgres table, or data/files/ locally ----
const FILES_DIR = path.join(DATA_DIR, 'files');
const safeId = (id) => { if (!/^[a-f0-9-]{36}$/.test(String(id))) throw new Error('bad file id'); return id; };
async function putFile(mime, buffer) {
  const id = newId();
  if (USE_DB) await db.putFile(id, mime, buffer);
  else {
    fs.mkdirSync(FILES_DIR, { recursive: true });
    fs.writeFileSync(path.join(FILES_DIR, id), buffer);
    fs.writeFileSync(path.join(FILES_DIR, `${id}.mime`), mime);
  }
  return id;
}
async function getFile(id) {
  safeId(id);
  if (USE_DB) return db.getFile(id);
  try {
    return { data: fs.readFileSync(path.join(FILES_DIR, id)), mime: fs.readFileSync(path.join(FILES_DIR, `${id}.mime`), 'utf8') };
  } catch (e) { return null; }
}
async function deleteFile(id) {
  safeId(id);
  if (USE_DB) return db.deleteFile(id);
  for (const f of [id, `${id}.mime`]) { try { fs.unlinkSync(path.join(FILES_DIR, f)); } catch (e) { /* gone */ } }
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
  transform: mutate, list, get, insert, insertMany, insertWith, update, remove, removeWhere, append, replaceAll, putFile, getFile, deleteFile, newId, now
};
