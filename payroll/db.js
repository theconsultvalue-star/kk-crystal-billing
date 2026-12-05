// Postgres persistence for the hosted deployment (DATABASE_URL set, e.g. a
// Supabase project of its own — never the billing app's database). Each
// collection is one JSONB row in payroll_kv.
const { Pool } = require('pg');

let pool = null;

function isEnabled() {
  return !!process.env.DATABASE_URL;
}

function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'off' ? false : { rejectUnauthorized: false },
      max: 5
    });
  }
  return pool;
}

async function ensureSchema() {
  if (!isEnabled()) return;
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS payroll_kv (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
  `);
}

async function getDoc(key, fallback) {
  const res = await getPool().query('SELECT value FROM payroll_kv WHERE key = $1', [key]);
  return res.rows.length ? res.rows[0].value : fallback;
}

async function setDoc(key, value) {
  await getPool().query(
    `INSERT INTO payroll_kv (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
}

module.exports = { isEnabled, ensureSchema, getDoc, setDoc };
