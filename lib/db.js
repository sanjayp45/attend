// Database layer. On Vercel this talks to Postgres (Neon) using DATABASE_URL.
// On your own computer, with no DATABASE_URL, it uses PGlite (Postgres in a local folder) so nothing needs installing.
const path = require('path');
const crypto = require('crypto');

const URL_ = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
let driver; // { query(sql, params), exec(sql), tx(fn) }

async function connect() {
  if (URL_) {
    const { Pool, types } = require('pg');
    types.setTypeParser(20, Number); // COUNT(*) as a number
    const pool = new Pool({ connectionString: URL_, max: 3, idleTimeoutMillis: 5000 });
    pool.on('error', (e) => console.error('db pool', e.message));
    return {
      query: (s, p) => pool.query(s, p),
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const r = await fn({ query: (s, p) => c.query(s, p), exec: (s) => c.query(s) });
          await c.query('COMMIT');
          return r;
        } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
      },
    };
  }
  if (process.env.VERCEL) throw new Error('No database connected. In Vercel open Storage, add Neon Postgres to this project, then redeploy.');
  const name = ['@electric-sql', 'pglite'].join('/'); // local development only
  const { PGlite } = await import(name);
  const dir = process.env.DATA_DIR || path.join(__dirname, '..', '.localdata');
  const pg = new PGlite(dir);
  const wrap = (c) => ({
    query: async (s, p) => { const r = await c.query(s, p); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; },
    exec: (s) => c.exec(s),
  });
  return { query: wrap(pg).query, tx: (fn) => pg.transaction((t) => fn(wrap(t))) };
}

// queries are written with ? placeholders; Postgres wants $1, $2, ...
const num = (sql) => { let i = 0; return sql.replace(/\?/g, () => '$' + ++i); };
const bind = (c) => ({
  all: async (sql, ...p) => (await c.query(num(sql), p)).rows,
  one: async (sql, ...p) => (await c.query(num(sql), p)).rows[0],
  run: async (sql, ...p) => (await c.query(num(sql), p)).rowCount,
});

const NOW = "to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')";
const SCHEMA = `
CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ${NOW});
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, admin_id INTEGER NOT NULL, exp BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS rate_hits (key TEXT NOT NULL, ts BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS rate_key ON rate_hits(key, ts);
CREATE TABLE IF NOT EXISTS staff (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, staff_code TEXT, role TEXT, phone TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT ${NOW});
CREATE UNIQUE INDEX IF NOT EXISTS staff_name_uq ON staff(lower(name));
CREATE TABLE IF NOT EXISTS devices (
  id SERIAL PRIMARY KEY, device_id TEXT UNIQUE NOT NULL, staff_id INTEGER UNIQUE NOT NULL REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'pending', model TEXT,
  registered_at TEXT NOT NULL DEFAULT ${NOW}, approved_at TEXT);
CREATE TABLE IF NOT EXISTS attendance (
  id SERIAL PRIMARY KEY, client_id TEXT UNIQUE, staff_id INTEGER NOT NULL REFERENCES staff(id), device_id TEXT,
  type TEXT NOT NULL, site TEXT NOT NULL, lat DOUBLE PRECISION, lng DOUBLE PRECISION, accuracy DOUBLE PRECISION,
  event_time TEXT NOT NULL, received_time TEXT NOT NULL, client_time TEXT, offline INTEGER NOT NULL DEFAULT 0,
  local_date TEXT NOT NULL, remarks TEXT, address TEXT, geo_tries INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS att_date ON attendance(local_date);
CREATE UNIQUE INDEX IF NOT EXISTS att_one_per_day ON attendance(staff_id, local_date, type);
CREATE TABLE IF NOT EXISTS sites (id SERIAL PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT ${NOW});
CREATE UNIQUE INDEX IF NOT EXISTS sites_name_uq ON sites(lower(name));
CREATE TABLE IF NOT EXISTS holidays (date TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)
`;

// Tamil Nadu Government public holidays 2026 (the 1 April bank-closing day is for banks only, so left out).
// Added once; after that the admin manages the list in the Holidays tab. Moon-dependent dates may shift.
const TN_2026 = [
  ['2026-01-01', "New Year's Day"], ['2026-01-15', 'Pongal'], ['2026-01-16', 'Thiruvalluvar Day'], ['2026-01-17', 'Uzhavar Thirunal'],
  ['2026-01-26', 'Republic Day'], ['2026-02-01', 'Thai Poosam'], ['2026-03-19', "Telugu New Year's Day"], ['2026-03-21', 'Ramzan (Id-ul-Fitr)'],
  ['2026-03-31', 'Mahaveer Jayanthi'], ['2026-04-03', 'Good Friday'], ['2026-04-14', "Tamil New Year's Day / Dr. Ambedkar's Birthday"],
  ['2026-05-01', 'May Day'], ['2026-05-28', 'Bakrid (Id-ul-Azha)'], ['2026-06-26', 'Muharram'], ['2026-08-15', 'Independence Day'],
  ['2026-08-26', 'Milad-un-Nabi'], ['2026-09-04', 'Krishna Jayanthi'], ['2026-09-14', 'Vinayakar Chathurthi'], ['2026-10-02', 'Gandhi Jayanthi'],
  ['2026-10-19', 'Ayudha Pooja'], ['2026-10-20', 'Vijaya Dasami'], ['2026-11-08', 'Deepavali'], ['2026-12-25', 'Christmas'],
];

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}

async function setup() {
  driver = await connect();
  await driver.tx(async (c) => {
    const db = bind(c);
    await c.query('SELECT pg_advisory_xact_lock(727274)'); // two cold starts must not set up at once
    for (const stmt of SCHEMA.split(';')) if (stmt.trim()) await c.query(stmt);
    if (!(await db.one("SELECT 1 FROM meta WHERE key = 'holidays_2026'"))) {
      for (const h of TN_2026) await db.run('INSERT INTO holidays (date, name) VALUES (?, ?) ON CONFLICT DO NOTHING', ...h);
      await db.run("INSERT INTO meta (key, value) VALUES ('holidays_2026', '1')");
    }
    if (!(await db.one('SELECT 1 FROM admins LIMIT 1'))) {
      const user = process.env.ADMIN_USER || 'admin';
      let pass = process.env.ADMIN_PASS || '';
      if (pass.length < 8) {
        if (process.env.VERCEL) return; // never invent a password on a public server; login explains what to do
        pass = crypto.randomBytes(6).toString('base64url');
        console.log(`\n First run: admin account created\n   username: ${user}\n   password: ${pass}\n`);
      }
      await db.run('INSERT INTO admins (username, pass_hash) VALUES (?, ?)', user, hashPassword(pass));
    }
  });
}

let readyPromise;
const ready = () => (readyPromise ||= setup().catch((e) => { readyPromise = null; throw e; }));

module.exports = {
  ready,
  hashPassword,
  all: async (...a) => bind(driver).all(...a),
  one: async (...a) => bind(driver).one(...a),
  run: async (...a) => bind(driver).run(...a),
  tx: (fn) => driver.tx((c) => fn(bind(c))),
};
