const express = require('express');
const crypto = require('crypto');
const { waitUntil } = require('@vercel/functions');
const db = require('./db');
const { hashPassword } = db;

const TZ = process.env.TZ_NAME || 'Asia/Kolkata';

// ---------- helpers ----------
const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const localDate = (d) => dateFmt.format(d);
const localTime = (iso) => timeFmt.format(new Date(iso));

function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(pw, salt, 64);
  const real = Buffer.from(hash, 'hex');
  return test.length === real.length && crypto.timingSafeEqual(test, real);
}
const clean = (s, max = 120) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// ---------- sessions & rate limiting (kept in the database: Vercel has no lasting memory) ----------
const SESSION_MS = 12 * 60 * 60 * 1000;
const tokenHash = (t) => crypto.createHash('sha256').update(String(t || '')).digest('hex');

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return out;
}
async function requireAdmin(req, res, next) {
  try {
    const h = tokenHash(parseCookies(req).sid);
    const s = await db.one(`SELECT s.exp, a.id AS "adminId", a.username FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token_hash = ?`, h);
    if (!s || Number(s.exp) < Date.now()) return res.status(401).json({ error: 'Not logged in' });
    if (Number(s.exp) - Date.now() < SESSION_MS - 10 * 60000) await db.run('UPDATE sessions SET exp = ? WHERE token_hash = ?', Date.now() + SESSION_MS, h);
    req.admin = s;
    next();
  } catch (e) { next(e); }
}

function limiter(name, max, windowMs) {
  return async (req, res, next) => {
    try {
      const key = name + '|' + req.ip, now = Date.now();
      const r = await db.one('SELECT COUNT(*)::int AS n FROM rate_hits WHERE key = ? AND ts > ?', key, now - windowMs);
      if (r.n >= max) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
      await db.run('INSERT INTO rate_hits (key, ts) VALUES (?, ?)', key, now);
      next();
    } catch (e) { next(e); }
  };
}

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '50kb' }));
// create the tables on first use
app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); db.ready().then(() => next(), next); });

// async route errors go to the error handler at the bottom
for (const m of ['get', 'post', 'put', 'delete']) {
  const orig = app[m].bind(app);
  app[m] = (p, ...fns) => (fns.length ? orig(p, ...fns.map((f) => (f.constructor.name === 'AsyncFunction' && f.length < 3 ? (req, res, next) => f(req, res).catch(next) : f))) : orig(p));
}

// ---------- site name handling ----------
// Returns the site's official spelling, or '' if it is not allowed.
// Online taps must use a site currently in the admin's list. A tap that was saved offline is also
// accepted if its site was removed from the list in the meantime but has records (so it isn't lost).
async function resolveSite(input, offline) {
  const site = clean(input, 80);
  if (!site) return '';
  const listed = await db.one('SELECT name FROM sites WHERE lower(name) = lower(?)', site);
  if (listed) return listed.name;
  if (offline) {
    const used = await db.one('SELECT site FROM attendance WHERE lower(site) = lower(?) LIMIT 1', site);
    if (used) return used.site;
  }
  return '';
}

// ======================================================
//  PHONE APP API
// ======================================================
app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/staff/search', limiter('search', 120, 60000), async (req, res) => {
  const q = clean(req.query.q, 40);
  const rows = await db.all("SELECT name FROM staff WHERE active = 1 AND name ILIKE ? ORDER BY name LIMIT 8", '%' + q.replace(/[\\%_]/g, '\\$&') + '%');
  res.json(rows.map((r) => r.name));
});

// The drop-down list on the phones.
app.get('/api/sites', async (req, res) => {
  res.json((await db.all('SELECT name FROM sites ORDER BY lower(name)')).map((r) => r.name));
});

app.post('/api/device/register', limiter('register', 20, 60 * 60 * 1000), async (req, res) => {
  const name = clean(req.body.name);
  const deviceId = clean(req.body.deviceId, 100);
  const model = clean(req.body.model, 80);
  if (!name || !deviceId) return res.status(400).json({ error: 'Name is required.' });

  const staff = await db.one('SELECT * FROM staff WHERE lower(name) = lower(?) AND active = 1', name);
  if (!staff) return res.status(404).json({ error: 'Name not found. Check the spelling or ask your admin to add you.' });

  const mine = await db.one('SELECT * FROM devices WHERE device_id = ?', deviceId);
  if (mine) {
    if (mine.staff_id === staff.id) return res.json({ status: mine.status, name: staff.name });
    return res.status(409).json({ error: 'This phone is already registered to someone else. Ask your admin to reset it.' });
  }
  const autoApprove = process.env.AUTO_APPROVE === '1';
  const added = await db.run('INSERT INTO devices (device_id, staff_id, status, model, approved_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    deviceId, staff.id, autoApprove ? 'approved' : 'pending', model, autoApprove ? new Date().toISOString() : null);
  if (!added) return res.status(409).json({ error: 'You are already registered on another phone. Ask your admin to reset it.' });
  res.json({ status: autoApprove ? 'approved' : 'pending', name: staff.name });
});

function deviceFor(deviceId) {
  return db.one(`SELECT d.*, s.name, s.active FROM devices d JOIN staff s ON s.id = d.staff_id WHERE d.device_id = ?`, deviceId);
}
// One check-in and one check-out per person per day. Check-out needs a check-in first.
async function dayState(staffId, date) {
  const rows = await db.all('SELECT type, event_time, site FROM attendance WHERE staff_id = ? AND local_date = ?', staffId, localDate(date));
  const inn = rows.find((r) => r.type === 'IN');
  const out = rows.find((r) => r.type === 'OUT');
  return { in: inn ? inn.event_time : null, out: out ? out.event_time : null, site: inn ? inn.site : null, canIn: !inn, canOut: !!inn && !out };
}

app.get('/api/device/status', async (req, res) => {
  const d = await deviceFor(clean(req.query.deviceId, 100));
  if (!d) return res.status(404).json({ error: 'Phone not registered.' });
  const st = await dayState(d.staff_id, new Date());
  res.json({
    status: d.active ? d.status : 'disabled',
    name: d.name,
    today: { in: st.in, out: st.out, site: st.site },
    canIn: st.canIn,
    canOut: st.canOut,
  });
});

app.post('/api/attendance', async (req, res) => {
  const b = req.body || {};
  const d = await deviceFor(clean(b.deviceId, 100));
  if (!d) return res.status(404).json({ error: 'Phone not registered.' });
  if (!d.active) return res.status(403).json({ error: 'Your account is disabled. Contact your admin.' });
  if (d.status !== 'approved') return res.status(403).json({ error: 'Your phone is waiting for admin approval.' });

  const offline = b.offline === true || b.offline === 1;
  const site = await resolveSite(b.site, offline);
  if (!site) return res.status(400).json({ error: 'Please choose a SITE from the list.' });
  const remarks = String(b.remarks ?? '').replace(/\r/g, '').trim().slice(0, 500);
  const lat = Number(b.lat), lng = Number(b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return res.status(400).json({ error: 'GPS location is required.' });
  const accuracy = Number.isFinite(Number(b.accuracy)) ? Number(b.accuracy) : null;
  const clientId = clean(b.clientId, 64) || null;

  const dupReply = (dup) => res.json({ ok: true, duplicate: true, id: dup.id, type: dup.type, time: dup.event_time, site: dup.site });
  if (clientId) {
    const dup = await db.one('SELECT * FROM attendance WHERE client_id = ?', clientId);
    if (dup) return dupReply(dup);
  }

  const now = new Date();
  const clientTime = b.clientTime && !isNaN(Date.parse(b.clientTime)) ? new Date(b.clientTime) : null;
  // Offline taps keep their own tap time (if it is believable); online taps always use the server clock.
  let eventTime = now;
  if (offline && clientTime && clientTime <= new Date(now.getTime() + 5 * 60000) && clientTime >= new Date(now.getTime() - 7 * 86400000)) {
    eventTime = clientTime;
  }
  const type = String(b.type || '').toUpperCase();
  if (type !== 'IN' && type !== 'OUT') return res.status(400).json({ error: 'Type must be IN or OUT.' });
  const st = await dayState(d.staff_id, eventTime);
  if (type === 'IN' && !st.canIn) return res.status(409).json({ error: 'You have already checked in today.', code: 'ALREADY_IN' });
  if (type === 'OUT' && !st.in) return res.status(409).json({ error: 'Check in first before checking out.', code: 'NO_IN' });
  if (type === 'OUT' && st.out) return res.status(409).json({ error: 'You have already checked out today.', code: 'ALREADY_OUT' });
  const row = await db.one(`INSERT INTO attendance
    (client_id, staff_id, device_id, type, site, lat, lng, accuracy, event_time, received_time, client_time, offline, local_date, remarks)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id`,
    clientId, d.staff_id, d.device_id, type, site, lat, lng, accuracy,
    eventTime.toISOString(), now.toISOString(), clientTime ? clientTime.toISOString() : null, offline ? 1 : 0, localDate(eventTime), remarks);
  if (!row) { // the same tap arrived twice at the same moment
    const dup = clientId && (await db.one('SELECT * FROM attendance WHERE client_id = ?', clientId));
    if (dup) return dupReply(dup);
    return res.status(409).json({ error: type === 'IN' ? 'You have already checked in today.' : 'You have already checked out today.', code: type === 'IN' ? 'ALREADY_IN' : 'ALREADY_OUT' });
  }
  lookUpPlaces(1, row.id); // runs after the reply has been sent
  res.json({ ok: true, id: row.id, type, time: eventTime.toISOString(), site });
});

// ======================================================
//  ADMIN API
// ======================================================
app.post('/api/admin/login', limiter('login', 10, 15 * 60 * 1000), async (req, res) => {
  if (!(await db.one('SELECT 1 FROM admins LIMIT 1'))) return res.status(503).json({ error: 'No admin account yet. In Vercel add ADMIN_PASS (8+ characters) under Environment Variables, then redeploy.' });
  const a = await db.one('SELECT * FROM admins WHERE username = ?', clean(req.body.username, 60));
  if (!a || !checkPassword(String(req.body.password || ''), a.pass_hash)) return res.status(401).json({ error: 'Wrong username or password.' });
  const token = crypto.randomBytes(24).toString('hex');
  await db.run('DELETE FROM sessions WHERE exp < ?', Date.now());
  await db.run('DELETE FROM rate_hits WHERE ts < ?', Date.now() - 24 * 60 * 60 * 1000);
  await db.run('INSERT INTO sessions (token_hash, admin_id, exp) VALUES (?, ?, ?)', tokenHash(token), a.id, Date.now() + SESSION_MS);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${7 * 24 * 3600}${req.secure ? '; Secure' : ''}`);
  res.json({ ok: true, username: a.username });
});
app.post('/api/admin/logout', async (req, res) => {
  await db.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash(parseCookies(req).sid));
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/admin/me', requireAdmin, (req, res) => res.json({ username: req.admin.username, tz: TZ }));

app.post('/api/admin/password', requireAdmin, async (req, res) => {
  const a = await db.one('SELECT * FROM admins WHERE id = ?', req.admin.adminId);
  const next = String(req.body.newPassword || '');
  if (!checkPassword(String(req.body.current || ''), a.pass_hash)) return res.status(400).json({ error: 'Current password is wrong.' });
  if (next.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  await db.run('UPDATE admins SET pass_hash = ? WHERE id = ?', hashPassword(next), a.id);
  await db.run('DELETE FROM sessions WHERE admin_id = ? AND token_hash <> ?', a.id, tokenHash(parseCookies(req).sid));
  res.json({ ok: true });
});

// route ids must be whole numbers
app.param('id', (req, res, next, v) => (/^\d{1,9}$/.test(v) ? next() : res.status(404).json({ error: 'Not found.' })));

app.get('/api/admin/admins', requireAdmin, async (req, res) => res.json(await db.all('SELECT id, username, created_at FROM admins ORDER BY username')));
app.post('/api/admin/admins', requireAdmin, async (req, res) => {
  const u = clean(req.body.username, 60), p = String(req.body.password || '');
  if (!u || p.length < 8) return res.status(400).json({ error: 'Username and a password of 8+ characters are required.' });
  const n = await db.run('INSERT INTO admins (username, pass_hash) VALUES (?, ?) ON CONFLICT DO NOTHING', u, hashPassword(p));
  if (!n) return res.status(409).json({ error: 'That username already exists.' });
  res.json({ ok: true });
});
app.delete('/api/admin/admins/:id', requireAdmin, async (req, res) => {
  if (Number(req.params.id) === req.admin.adminId) return res.status(400).json({ error: 'You cannot delete your own account.' });
  await db.run('DELETE FROM sessions WHERE admin_id = ?', req.params.id);
  await db.run('DELETE FROM admins WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

// ---- staff ----
app.get('/api/admin/staff', requireAdmin, async (req, res) => {
  res.json(await db.all(`SELECT s.*, d.status AS device_status, d.model AS device_model
    FROM staff s LEFT JOIN devices d ON d.staff_id = s.id ORDER BY s.active DESC, s.name`));
});
function staffFields(b) {
  return { name: clean(b.name), staff_code: clean(b.staff_code, 40), role: clean(b.role, 60), phone: clean(b.phone, 30) };
}
const unique = (e) => e && e.code === '23505'; // Postgres "already exists"
app.post('/api/admin/staff', requireAdmin, async (req, res) => {
  const f = staffFields(req.body);
  if (!f.name) return res.status(400).json({ error: 'Name is required.' });
  const r = await db.one('INSERT INTO staff (name, staff_code, role, phone) VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING id', f.name, f.staff_code, f.role, f.phone);
  if (!r) return res.status(409).json({ error: 'A staff member with that name already exists.' });
  res.json({ ok: true, id: r.id });
});
app.put('/api/admin/staff/:id', requireAdmin, async (req, res) => {
  const f = staffFields(req.body);
  if (!f.name) return res.status(400).json({ error: 'Name is required.' });
  const active = req.body.active === false || req.body.active === 0 ? 0 : 1;
  try {
    await db.run('UPDATE staff SET name=?, staff_code=?, role=?, phone=?, active=? WHERE id=?', f.name, f.staff_code, f.role, f.phone, active, req.params.id);
  } catch (e) { if (unique(e)) return res.status(409).json({ error: 'A staff member with that name already exists.' }); throw e; }
  res.json({ ok: true });
});
app.delete('/api/admin/staff/:id', requireAdmin, async (req, res) => {
  const used = await db.one('SELECT 1 FROM attendance WHERE staff_id = ? LIMIT 1', req.params.id);
  if (used) return res.status(400).json({ error: 'This person has attendance records. Mark them inactive instead.' });
  await db.run('DELETE FROM devices WHERE staff_id = ?', req.params.id);
  await db.run('DELETE FROM staff WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

// ---- devices ----
app.get('/api/admin/devices', requireAdmin, async (req, res) => {
  res.json(await db.all(`SELECT d.id, d.status, d.model, d.registered_at, d.approved_at, s.name
    FROM devices d JOIN staff s ON s.id = d.staff_id ORDER BY (d.status = 'pending') DESC, s.name`));
});
app.post('/api/admin/devices/:id/approve', requireAdmin, async (req, res) => {
  await db.run("UPDATE devices SET status='approved', approved_at=? WHERE id=?", new Date().toISOString(), req.params.id);
  res.json({ ok: true });
});
app.delete('/api/admin/devices/:id', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM devices WHERE id = ?', req.params.id); // reset / reject
  res.json({ ok: true });
});

// ---- attendance ----
function queryAttendance(q) {
  const where = [], args = [];
  if (q.from) { where.push('a.local_date >= ?'); args.push(q.from); }
  if (q.to) { where.push('a.local_date <= ?'); args.push(q.to); }
  if (/^\d{1,9}$/.test(q.staff_id || '')) { where.push('a.staff_id = ?'); args.push(Number(q.staff_id)); }
  if (q.site) { where.push('lower(a.site) = lower(?)'); args.push(q.site); }
  return db.all(`SELECT a.id, a.local_date, a.type, a.site, a.lat, a.lng, a.accuracy, a.event_time, a.received_time,
      a.offline, a.remarks, a.address, s.id AS staff_id, s.name, s.staff_code, s.role
    FROM attendance a JOIN staff s ON s.id = a.staff_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY a.event_time DESC LIMIT 20000`, ...args);
}

// where a tap happened: road/area name if looked up, plus the GPS position
const place = (r) => (r && r.lat != null ? { address: r.address || '', lat: r.lat, lng: r.lng } : null);
const placeText = (p) => (p ? p.address || `${p.lat}, ${p.lng}` : '');

function buildDaily(rows) {
  const map = new Map();
  [...rows].sort((a, b) => a.event_time.localeCompare(b.event_time)).forEach((r) => {
    const key = r.local_date + '|' + r.staff_id;
    if (!map.has(key)) map.set(key, { date: r.local_date, name: r.name, staff_code: r.staff_code, sites: new Set(), firstIn: null, lastOut: null, inAt: null, outAt: null, taps: 0, remarks: [] });
    const d = map.get(key);
    d.taps++;
    if (r.remarks) d.remarks.push(r.type + ': ' + r.remarks);
    d.sites.add(r.site);
    if (r.type === 'IN' && !d.firstIn) { d.firstIn = r.event_time; d.inAt = r; }
    if (r.type === 'OUT') { d.lastOut = r.event_time; d.outAt = r; }
  });
  return [...map.values()].map((d) => ({
    date: d.date, name: d.name, staff_code: d.staff_code, sites: [...d.sites].join(', '), taps: d.taps, remarks: d.remarks.join(' | '),
    first_in: d.firstIn, last_out: d.lastOut, in_location: place(d.inAt), out_location: place(d.outAt),
    hours: d.firstIn && d.lastOut && d.lastOut > d.firstIn ? Math.round(((new Date(d.lastOut) - new Date(d.firstIn)) / 3600000) * 100) / 100 : null,
  })).sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
}

const csvCell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
function sendCsv(res, filename, header, rows) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send('﻿' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n'));
}

app.get('/api/admin/attendance', requireAdmin, async (req, res) => {
  lookUpPlaces(5);
  const rows = await queryAttendance(req.query);
  if (req.query.format === 'csv') {
    return sendCsv(res, 'attendance.csv',
      ['Date', 'Time', 'Name', 'Staff Code', 'Type', 'Site', 'Latitude', 'Longitude', 'Location (road, area)', 'GPS accuracy (m)', 'Remarks', 'Offline upload'],
      rows.map((r) => [r.local_date, localTime(r.event_time), r.name, r.staff_code, r.type, r.site, r.lat, r.lng, r.address || '', r.accuracy == null ? '' : Math.round(r.accuracy), r.remarks || '', r.offline ? 'Yes' : '']));
  }
  res.json(rows);
});
app.get('/api/admin/daily', requireAdmin, async (req, res) => {
  lookUpPlaces(5);
  const daily = buildDaily(await queryAttendance(req.query));
  if (req.query.format === 'csv') {
    return sendCsv(res, 'daily-summary.csv',
      ['Date', 'Name', 'Staff Code', 'Site(s)', 'First In', 'Check-in location', 'Last Out', 'Check-out location', 'Hours', 'Taps', 'Remarks'],
      daily.map((d) => [d.date, d.name, d.staff_code, d.sites, d.first_in ? localTime(d.first_in) : '', placeText(d.in_location), d.last_out ? localTime(d.last_out) : '', placeText(d.out_location), d.hours ?? '', d.taps, d.remarks]));
  }
  res.json(daily);
});

// ---- sites ----
// The list shown in the phone drop-down, with how many records each site has.
app.get('/api/admin/sites', requireAdmin, async (req, res) => {
  const sites = await db.all(`SELECT s.id, s.name, s.created_at,
      (SELECT COUNT(*)::int FROM attendance a WHERE lower(a.site) = lower(s.name)) AS taps,
      (SELECT MAX(event_time) FROM attendance a WHERE lower(a.site) = lower(s.name)) AS last_used
    FROM sites s ORDER BY lower(s.name)`);
  // Site names found in old records that are not in the list (e.g. deleted ones).
  const unlisted = await db.all(`SELECT site AS name, COUNT(*)::int AS taps FROM attendance
    WHERE lower(site) NOT IN (SELECT lower(name) FROM sites) GROUP BY site ORDER BY site`);
  res.json({ sites, unlisted });
});
app.post('/api/admin/sites', requireAdmin, async (req, res) => {
  const name = clean(req.body.name, 80);
  if (!name) return res.status(400).json({ error: 'Site name is required.' });
  const r = await db.one('INSERT INTO sites (name) VALUES (?) ON CONFLICT DO NOTHING RETURNING id', name);
  if (!r) return res.status(409).json({ error: 'That site is already in the list.' });
  res.json({ ok: true, id: r.id });
});
// Deleting removes it from the phone drop-down. Past attendance records keep the site name.
app.delete('/api/admin/sites/:id', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM sites WHERE id = ?', req.params.id);
  res.json({ ok: true });
});
// Rename (fixes spelling in the list and in past records). Renaming to an existing site merges them.
app.put('/api/admin/sites/:id', requireAdmin, async (req, res) => {
  const name = clean(req.body.name, 80);
  const cur = await db.one('SELECT * FROM sites WHERE id = ?', req.params.id);
  if (!cur) return res.status(404).json({ error: 'Site not found.' });
  if (!name) return res.status(400).json({ error: 'Site name is required.' });
  await db.tx(async (t) => {
    const other = await t.one('SELECT * FROM sites WHERE lower(name) = lower(?) AND id != ?', name, cur.id);
    if (other) { // merge into the other site
      await t.run('UPDATE attendance SET site = ? WHERE lower(site) = lower(?)', other.name, cur.name);
      await t.run('DELETE FROM sites WHERE id = ?', cur.id);
    } else {
      await t.run('UPDATE attendance SET site = ? WHERE lower(site) = lower(?)', name, cur.name);
      await t.run('UPDATE sites SET name = ? WHERE id = ?', name, cur.id);
    }
  });
  res.json({ ok: true });
});
// Add every site name found in past records to the list in one go.
app.post('/api/admin/sites/import', requireAdmin, async (req, res) => {
  const rows = await db.all('SELECT DISTINCT site FROM attendance WHERE lower(site) NOT IN (SELECT lower(name) FROM sites)');
  for (const r of rows) await db.run('INSERT INTO sites (name) VALUES (?) ON CONFLICT DO NOTHING', r.site);
  res.json({ ok: true, added: rows.length });
});

// ---- holidays ----
app.get('/api/admin/holidays', requireAdmin, async (req, res) => {
  const y = /^\d{4}$/.test(req.query.year || '') ? req.query.year : null;
  res.json(await db.all(`SELECT date, name FROM holidays ${y ? 'WHERE date LIKE ?' : ''} ORDER BY date`, ...(y ? [y + '-%'] : [])));
});
app.post('/api/admin/holidays', requireAdmin, async (req, res) => {
  const date = String(req.body.date || ''), name = clean(req.body.name, 80);
  if (!isDate(date)) return res.status(400).json({ error: 'Pick a valid date.' });
  if (!name) return res.status(400).json({ error: 'Holiday name is required.' });
  await db.run('INSERT INTO holidays (date, name) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET name = excluded.name', date, name);
  res.json({ ok: true });
});
app.delete('/api/admin/holidays/:date', requireAdmin, async (req, res) => {
  await db.run('DELETE FROM holidays WHERE date = ?', req.params.date);
  res.json({ ok: true });
});

// ---- monthly / weekly reports ----
// Rules: Sundays and listed public holidays count as present automatically. Any other day is "worked" if the
// person has a check-in, otherwise "absent". A check-in with no check-out is a full day; checking out before 1 pm is a half day. Days before the person was added, and days after today, are not counted.
function isDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s; }
const addDays = (s, n) => new Date(new Date(s + 'T00:00:00Z').getTime() + n * 86400000).toISOString().slice(0, 10);
const dow = (s) => new Date(s + 'T00:00:00Z').getUTCDay(); // 0 = Sunday

const HALF_DAY_CUTOFF = '13:00:00'; // check out before this time = half day
async function buildReport(q) {
  let from, to, title;
  if (q.type === 'week') {
    if (!isDate(q.from || '')) throw new Error('Pick a date in the week.');
    const d = dow(q.from);
    from = addDays(q.from, d === 0 ? -6 : 1 - d); // Monday
    to = addDays(from, 6);
    title = 'Weekly attendance report';
  } else {
    if (!/^\d{4}-\d{2}$/.test(q.month || '') || !isDate(q.month + '-01')) throw new Error('Pick a month.');
    from = q.month + '-01';
    const next = new Date(from + 'T00:00:00Z'); next.setUTCMonth(next.getUTCMonth() + 1);
    to = addDays(next.toISOString().slice(0, 10), -1);
    title = 'Monthly attendance report';
  }
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const holidays = new Map((await db.all('SELECT date, name FROM holidays WHERE date BETWEEN ? AND ?', from, to)).map((h) => [h.date, h.name]));
  const todayStr = localDate(new Date());
  const ins = new Map(), outs = new Set(), lastOut = new Map();
  (await db.all('SELECT staff_id, local_date, type, event_time FROM attendance WHERE local_date BETWEEN ? AND ?', from, to)).forEach((r) => {
    if (r.type === 'IN') ins.set(r.staff_id + '|' + r.local_date, true); else { const k = r.staff_id + '|' + r.local_date; outs.add(k); if (!lastOut.has(k) || r.event_time > lastOut.get(k)) lastOut.set(k, r.event_time); }
  });
  const staff = await db.all('SELECT id, name, staff_code, role, active, created_at FROM staff ORDER BY lower(name)');
  const lastTap = new Map((await db.all('SELECT staff_id, MAX(local_date) AS d FROM attendance GROUP BY staff_id')).map((r) => [r.staff_id, r.d]));
  const rows = [];
  staff.forEach((s) => {
    const start = localDate(new Date(s.created_at.replace(' ', 'T') + 'Z'));
    let end = todayStr < to ? todayStr : to;
    if (!s.active) { const l = lastTap.get(s.id); if (!l) return; if (l < end) end = l; }
    const cells = days.map((d) => {
      if (d < start && !ins.has(s.id + '|' + d)) return '-'; // not on the team yet
      if (d > end) return '-';
      if (ins.has(s.id + '|' + d)) {
        const lo = lastOut.get(s.id + '|' + d);
        if (lo && dow(d) !== 0 && !holidays.has(d) && localTime(lo) < HALF_DAY_CUTOFF) return 'h'; // left before 1 pm
        return 'P';
      }
      if (dow(d) === 0) return 'S';
      if (holidays.has(d)) return 'H';
      return 'A';
    });
    const count = (c) => cells.filter((x) => x === c).length;
    const sundayWorked = days.filter((d, i) => cells[i] === 'P' && dow(d) === 0).length;
    const holidayWorked = days.filter((d, i) => cells[i] === 'P' && dow(d) !== 0 && holidays.has(d)).length;
    const half = count('h');
    const worked = count('P') + half; // days with a check-in
    const sundays = count('S'), hols = count('H');
    if (!worked && !sundays && !hols && !count('A')) return; // nothing counted in this period
    rows.push({
      id: s.id, name: s.name, staff_code: s.staff_code, role: s.role,
      days_in_period: days.length, counted_days: cells.filter((x) => x !== '-').length,
      sundays: sundays + sundayWorked, holidays: hols + holidayWorked,
      worked: worked - half - sundayWorked - holidayWorked + half * 0.5, // working days attended (a half day counts 0.5)
      half_days: half,
      worked_on_off_days: sundayWorked + holidayWorked,
      absent: count('A') + half * 0.5, present_total: worked - half * 0.5 + sundays + hols,
      no_checkout: days.filter((d, i) => (cells[i] === 'P' || cells[i] === 'h') && !outs.has(s.id + '|' + d)).length,
      cells,
    });
  });
  return { title, from, to, days, holidays: [...holidays].map(([date, name]) => ({ date, name })), rows,
    days_in_period: days.length, sundays: days.filter((d) => dow(d) === 0).length };
}
app.get('/api/admin/report', requireAdmin, async (req, res) => {
  let r;
  try { r = await buildReport(req.query); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (req.query.format === 'csv') {
    return sendCsv(res, `${req.query.type === 'week' ? 'weekly' : 'monthly'}-report-${r.from}.csv`,
      ['Name', 'Staff Code', 'Days in period', 'Sundays', 'Public holidays', 'Days worked', 'Half days (out before 1 pm)', 'Worked on Sunday/holiday', 'Days absent', 'Total days present', 'Missing check-out', ...r.days.map((d) => d.slice(5))],
      r.rows.map((x) => [x.name, x.staff_code, x.days_in_period, x.sundays, x.holidays, x.worked, x.half_days, x.worked_on_off_days, x.absent, x.present_total, x.no_checkout, ...x.cells]));
  }
  res.json(r);
});

// ---- road / area name from GPS ----
// Each tap's coordinates are looked up (reverse geocoding) on OpenStreetMap's free Nominatim service, one at a time
// (their limit is 1 request per second), and the result is saved with the record. Set GEOCODE=off to disable.
// Only the latitude and longitude are sent: no names, sites or other details.
const GEOCODE = String(process.env.GEOCODE || 'on').toLowerCase() !== 'off';
const geoCache = new Map();
function placeName(a) {
  if (!a) return '';
  const road = a.road || a.pedestrian || a.footway || a.path || a.residential || '';
  const area = a.neighbourhood || a.suburb || a.quarter || a.city_district || a.village || a.hamlet || '';
  const city = a.city || a.town || a.municipality || a.county || a.state_district || '';
  const parts = [road, area, city].filter(Boolean);
  return parts.filter((p, i) => parts.indexOf(p) === i).join(', ');
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function geocode(r) {
  try {
    const key = r.lat.toFixed(4) + ',' + r.lng.toFixed(4); // ~10 m: neighbouring taps reuse the answer
    let name = geoCache.get(key);
    if (name === undefined) {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&accept-language=en&lat=${r.lat}&lon=${r.lng}`;
      const resp = await fetch(url, { headers: { 'User-Agent': 'SkydomeAttendance/1.0' }, signal: AbortSignal.timeout(8000) });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const j = await resp.json();
      name = placeName(j.address) || String(j.display_name || '').split(',').slice(0, 3).join(',').trim();
      if (geoCache.size > 2000) geoCache.clear();
      geoCache.set(key, name);
    }
    await db.run('UPDATE attendance SET address = ? WHERE id = ?', name || '', r.id);
  } catch (e) {
    await db.run('UPDATE attendance SET geo_tries = geo_tries + 1 WHERE id = ?', r.id);
  }
}
// Vercel has no always-running timer, so look-ups happen after a tap, and any that failed are retried
// (a few at a time) when the admin opens the Attendance or Daily summary tab.
function lookUpPlaces(limit, id) {
  if (!GEOCODE) return;
  waitUntil((async () => {
    const rows = await db.all(`SELECT id, lat, lng FROM attendance WHERE address IS NULL AND geo_tries < 3 AND lat IS NOT NULL
      ${id ? 'AND id = ?' : ''} ORDER BY id DESC LIMIT ${Number(limit)}`, ...(id ? [id] : []));
    for (let i = 0; i < rows.length; i++) { if (i) await pause(1100); await geocode(rows[i]); }
  })().catch((e) => console.error('geocode', e.message)));
}

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  const noDb = /No database connected/.test(err.message);
  res.status(err.status || 500).json({ error: noDb ? err.message : 'Server error. Please try again.' });
});

module.exports = app;
