const express = require('express');
const cors = require('cors');
const app = express();

app.use(cors());
app.use(express.json({ limit: '10kb' }));
app.use(express.static(require('path').join(__dirname, 'public'))); // serves the app to staff

// ── Configuration ─────────────────────────────────────────────────
// The Smartsheet token is NOT stored in this file. Set it in Render:
//   Service → Environment → SMARTSHEET_TOKEN
const TOKEN     = process.env.SMARTSHEET_TOKEN;
const SS_BASE   = process.env.SMARTSHEET_BASE || 'https://api.smartsheet.com/2.0';
const SHEET_ID  = '5334378914729860';
// A clock-in with no clock-out that is older than this is treated as a
// forgotten clock-out: the person may clock in fresh and the old row is left
// in Smartsheet for a supervisor to correct.
const MAX_SHIFT_HOURS = Number(process.env.MAX_SHIFT_HOURS) || 24;

const COL = {
  firstName : 3305598282846084,
  lastName  : 7809197910216580,
  clockIn   : 2179698376003460,
  clockOut  : 6683298003373956,
  date      : 6724421780459396,
  timestamp : 7850321687302020,
  location  : 5169751906881412,
  achnSite  : 2917952093196164,
  lunchOut  : 7421551720566660,
  lunchIn   : 1792052186353540,
};

// Where staff can be working. Pick one at clock-in. ACHN also needs a site.
const LOCATIONS = [
  'Stroger Hospital', 'Provident Hospital', 'ACHN (Center/Clinic)',
  'CountryCare', 'CCDPH', 'Cermak', 'JTDC',
];
const ACHN = 'ACHN (Center/Clinic)';
const ACHN_SITES = [
  'Arlington Heights', 'Austin', 'Belmont Cragin', 'Bronzeville', 'Blue Island', 'CORE',
  'Cottage Grove', 'Englewood', 'Morton East', 'North Riverside', 'Prieto',
  'Professional Building', 'Robbins', 'Sengstacke', 'Stroger Campus',
];

// ── Helpers ───────────────────────────────────────────────────────
function httpError(status, message, code, extra) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  e.extra = extra;
  return e;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Smartsheet API call. Retries rate limits (429) and, for reads only, 5xx.
async function ss(method, path, body, attempt = 0) {
  if (!TOKEN) {
    const e = new Error('SMARTSHEET_TOKEN is not set on the server');
    e.config = true;
    throw e;
  }
  const res = await fetch(`${SS_BASE}${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON body */ }

  const retryable = res.status === 429 || (method === 'GET' && res.status >= 500);
  if (!res.ok && retryable && attempt < 3) {
    await sleep(500 * 2 ** attempt);
    return ss(method, path, body, attempt + 1);
  }
  if (!res.ok) {
    const e = new Error(data?.message || `Smartsheet returned HTTP ${res.status}`);
    e.ssStatus = res.status;
    e.ssCode = data?.errorCode;
    throw e;
  }
  return data;
}

// ── Names: required, letters only, "Jane" / "O'Brien" / "Smith-Jones" ──
const NAME_RE = /^\p{L}([\p{L}\p{M}'\- ]*\p{L})?$/u;

function properCase(s) {
  return String(s ?? '')
    .normalize('NFC')
    .replace(/[\u2019\u2018]/g, "'")
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/(^|[\s'\-])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
}

const nameKey = s => properCase(s).toLowerCase();

function cleanName(raw, label) {
  const v = properCase(raw);
  if (!v) throw httpError(400, `${label} is required.`, 'invalid_name');
  if (v.length < 2 || v.length > 50 || !NAME_RE.test(v)) {
    throw httpError(400,
      `${label} may only contain letters, spaces, hyphens and apostrophes (at least 2 characters).`,
      'invalid_name');
  }
  return v;
}

// ── Timestamps: the app writes "M/D/YYYY HH:MM:SS" in the user's local time ──
function parseStamp(s) {
  if (s == null) return null;
  const m = String(s).trim().match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?$/);
  if (!m) return null;
  let [, mo, d, y, h, mi, se, ap] = m;
  mo = +mo; d = +d; y = +y; h = +h; mi = +mi; se = +(se || 0);
  if (ap) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (/p/i.test(ap) ? 12 : 0);
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return null;
  return Date.UTC(y, mo - 1, d, h, mi, se);
}

function requireStamp(value, label) {
  if (parseStamp(value) == null) throw httpError(400, `${label} is missing or not a valid date/time.`, 'invalid_time');
  return String(value).trim();
}

// ── One request at a time per person (stops double-tap double rows) ──
const locks = new Map();
async function withLock(key, fn) {
  while (locks.has(key)) await locks.get(key).catch(() => {});
  let release;
  locks.set(key, new Promise(r => { release = r; }));
  try { return await fn(); }
  finally { locks.delete(key); release(); }
}

// ── Read the sheet (only the 4 columns needed, all pages) ─────────
async function readRows() {
  const cols = [COL.firstName, COL.lastName, COL.clockIn, COL.clockOut,
                COL.location, COL.achnSite, COL.lunchOut, COL.lunchIn].join(',');
  const pageSize = 2000;
  const rows = [];
  for (let page = 1; page <= 100; page++) {
    const d = await ss('GET', `/sheets/${SHEET_ID}?columnIds=${cols}&pageSize=${pageSize}&page=${page}`);
    const got = d.rows || [];
    rows.push(...got);
    if (got.length === 0 || rows.length >= (d.totalRowCount ?? rows.length)) break;
  }
  return rows;
}

// A person's status comes from their MOST RECENT clock-in row in Smartsheet.
//   in    = latest row has no Clock Out and is within MAX_SHIFT_HOURS
//   stale = latest row has no Clock Out but is older than that
//   out   = latest row is closed, or the person has no rows
// Older unclosed rows (e.g. from before this fix) are ignored once a newer row exists.
async function findShift(first, last, nowMs) {
  const rows = await readRows();
  const fk = nameKey(first), lk = nameKey(last);
  let best = null;
  for (const row of rows) {
    const c = {};
    for (const cell of row.cells || []) c[cell.columnId] = cell.value;
    if (nameKey(c[COL.firstName]) !== fk || nameKey(c[COL.lastName]) !== lk) continue;
    const t = parseStamp(c[COL.clockIn]);
    if (t == null) continue;
    if (!best || t >= best.t) {
      const txt = v => (v == null ? '' : String(v).trim());
      best = {
        t,
        rowId: row.id,
        since: txt(c[COL.clockIn]),
        open: txt(c[COL.clockOut]) === '',
        location: txt(c[COL.location]),
        site: txt(c[COL.achnSite]),
        lunchOut: txt(c[COL.lunchOut]),
        lunchIn: txt(c[COL.lunchIn]),
      };
    }
  }
  if (!best || !best.open) return { state: 'out' };
  const ageHours = (nowMs - best.t) / 36e5;
  const onLunch = best.lunchOut !== '' && best.lunchIn === '';
  return {
    state: ageHours > MAX_SHIFT_HOURS ? 'stale' : (onLunch ? 'lunch' : 'in'),
    since: best.since,
    rowId: best.rowId,
    location: best.location,
    site: best.site,
    lunchOut: best.lunchOut,
    lunchTaken: best.lunchOut !== '' && best.lunchIn !== '',
  };
}

const shiftInfo = s => ({
  state: s.state, since: s.since || null, location: s.location || '', site: s.site || '',
  lunchSince: s.state === 'lunch' ? s.lunchOut : null, lunchTaken: !!s.lunchTaken,
});

// Location is required; ACHN also needs one of its sites (any other location must not carry a site).
function cleanLocation(rawLoc, rawSite) {
  const loc = String(rawLoc ?? '').trim();
  if (!loc) throw httpError(400, 'Please select where you are working.', 'invalid_location');
  if (!LOCATIONS.includes(loc)) throw httpError(400, 'Please select a valid work location.', 'invalid_location');
  if (loc !== ACHN) return { loc, site: '' };
  const site = String(rawSite ?? '').trim();
  if (!site) throw httpError(400, 'Please select the ACHN center/clinic.', 'invalid_site');
  if (!ACHN_SITES.includes(site)) throw httpError(400, 'Please select a valid ACHN center/clinic.', 'invalid_site');
  return { loc, site };
}

const wrap = fn => (req, res, next) => fn(req, res).catch(next);

// ── GET /api/status — where is this person in their shift? ────────
app.get('/api/status', wrap(async (req, res) => {
  const first = cleanName(req.query.firstName, 'First name');
  const last  = cleanName(req.query.lastName, 'Last name');
  const nowMs = parseStamp(req.query.now) ?? Date.now();
  const shift = await findShift(first, last, nowMs);
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, ...shiftInfo(shift), firstName: first, lastName: last });
}));

const personKey = (first, last) => `${nameKey(first)}|${nameKey(last)}`;

// ── POST /api/clockin — new row with location, unless already on shift ──
app.post('/api/clockin', wrap(async (req, res) => {
  const first   = cleanName(req.body.firstName, 'First name');
  const last    = cleanName(req.body.lastName, 'Last name');
  const { loc, site } = cleanLocation(req.body.location, req.body.achnSite);
  const clockIn = requireStamp(req.body.clockIn, 'Clock-in time');
  const date    = String(req.body.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpError(400, 'Date is missing or invalid.', 'invalid_time');

  await withLock(personKey(first, last), async () => {
    const shift = await findShift(first, last, parseStamp(clockIn));
    if (shift.state === 'in' || shift.state === 'lunch') {
      throw httpError(409, `You are already clocked in since ${shift.since}.`, 'already_clocked_in',
        { since: shift.since, state: shift.state });
    }
    const cells = [
      { columnId: COL.firstName, value: first },
      { columnId: COL.lastName,  value: last },
      { columnId: COL.clockIn,   value: clockIn },
      { columnId: COL.date,      value: date },
      { columnId: COL.timestamp, value: clockIn },
      { columnId: COL.location,  value: loc },
    ];
    if (site) cells.push({ columnId: COL.achnSite, value: site });
    const data = await ss('POST', `/sheets/${SHEET_ID}/rows`, [{ toBottom: true, cells }]);
    const rowId = data.result?.[0]?.id;
    if (!rowId) {
      console.error('Clock-in: Smartsheet returned no row id:', JSON.stringify(data));
      throw new Error('No row ID from Smartsheet');
    }
    res.json({ success: true, rowId, firstName: first, lastName: last });
  });
}));

// Shared by clock-out and the two lunch punches: find the open row, check the
// person is in the right state, then write one cell.
async function punch(req, res, { timeField, column, allowed, explain }) {
  const first = cleanName(req.body.firstName, 'First name');
  const last  = cleanName(req.body.lastName, 'Last name');
  const when  = requireStamp(req.body[timeField], 'Time');

  await withLock(personKey(first, last), async () => {
    const shift = await findShift(first, last, parseStamp(when));
    if (shift.state === 'out') {
      throw httpError(404, `No open clock-in found for ${first} ${last}. Check the spelling of the name.`, 'not_clocked_in');
    }
    if (shift.state === 'stale') {
      throw httpError(409,
        `Your last clock-in (${shift.since}) is more than ${MAX_SHIFT_HOURS} hours old and has no clock-out. Please ask your supervisor to correct it.`,
        'stale', { since: shift.since });
    }
    if (shift.state !== allowed) {
      const [code, msg] = explain(shift);
      throw httpError(409, msg, code, { state: shift.state });
    }
    await ss('PUT', `/sheets/${SHEET_ID}/rows`, [{ id: shift.rowId, cells: [{ columnId: column, value: when }] }]);
    res.json({ success: true, firstName: first, lastName: last });
  });
}

// ── POST /api/clockout — only while working (end lunch first) ─────
app.post('/api/clockout', wrap((req, res) => punch(req, res, {
  timeField: 'clockOut', column: COL.clockOut, allowed: 'in',
  explain: () => ['on_lunch', 'You are on lunch. Please end your lunch before clocking out.'],
})));

// ── POST /api/lunchstart — one lunch per shift ────────────────────
app.post('/api/lunchstart', wrap(async (req, res) => {
  // lunch already taken is checked inside, since it needs the shift
  const first = cleanName(req.body.firstName, 'First name');
  const last  = cleanName(req.body.lastName, 'Last name');
  const when  = requireStamp(req.body.time, 'Time');
  await withLock(personKey(first, last), async () => {
    const shift = await findShift(first, last, parseStamp(when));
    if (shift.state === 'out') throw httpError(404, `No open clock-in found for ${first} ${last}. Clock in first.`, 'not_clocked_in');
    if (shift.state === 'stale') {
      throw httpError(409, `Your last clock-in (${shift.since}) is more than ${MAX_SHIFT_HOURS} hours old and has no clock-out. Please ask your supervisor to correct it.`, 'stale', { since: shift.since });
    }
    if (shift.state === 'lunch') throw httpError(409, 'You are already on lunch.', 'already_on_lunch', { state: shift.state });
    if (shift.lunchTaken) throw httpError(409, 'You have already taken your lunch for this shift.', 'lunch_taken', { state: shift.state });
    await ss('PUT', `/sheets/${SHEET_ID}/rows`, [{ id: shift.rowId, cells: [{ columnId: COL.lunchOut, value: when }] }]);
    res.json({ success: true, firstName: first, lastName: last });
  });
}));

// ── POST /api/lunchend ────────────────────────────────────────────
app.post('/api/lunchend', wrap(async (req, res) => {
  const first = cleanName(req.body.firstName, 'First name');
  const last  = cleanName(req.body.lastName, 'Last name');
  const when  = requireStamp(req.body.time, 'Time');
  await withLock(personKey(first, last), async () => {
    const shift = await findShift(first, last, parseStamp(when));
    if (shift.state === 'out') throw httpError(404, `No open clock-in found for ${first} ${last}. Clock in first.`, 'not_clocked_in');
    if (shift.state === 'stale') {
      throw httpError(409, `Your last clock-in (${shift.since}) is more than ${MAX_SHIFT_HOURS} hours old and has no clock-out. Please ask your supervisor to correct it.`, 'stale', { since: shift.since });
    }
    if (shift.state !== 'lunch') throw httpError(409, 'You are not on lunch.', 'not_on_lunch', { state: shift.state });
    await ss('PUT', `/sheets/${SHEET_ID}/rows`, [{ id: shift.rowId, cells: [{ columnId: COL.lunchIn, value: when }] }]);
    res.json({ success: true, firstName: first, lastName: last });
  });
}));

// ── Health: /api/health, or /api/health?deep=1 to also test the token ──
app.get('/api/health', wrap(async (req, res) => {
  if (!req.query.deep) return res.json({ ok: true });
  try {
    await ss('GET', '/users/me');
    res.json({ ok: true, smartsheet: true });
  } catch (e) {
    res.status(503).json({ ok: false, smartsheet: false });
  }
}));

// ── Errors: always JSON, never leak Smartsheet internals to staff ──
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, error: 'Invalid request.' });
  }
  if (err.status && err.status < 500) {
    return res.status(err.status).json({ success: false, error: err.message, code: err.code, ...(err.extra || {}) });
  }
  if (err.config) {
    console.error('CONFIG ERROR:', err.message);
    return res.status(500).json({ success: false, error: 'The time clock is not configured. Please contact your administrator.', code: 'config' });
  }
  if (err.ssStatus === 401 || err.ssStatus === 403) {
    console.error(`SMARTSHEET TOKEN REJECTED (HTTP ${err.ssStatus}): ${err.message}. Generate a new token and update SMARTSHEET_TOKEN in Render.`);
  } else {
    console.error('Request failed:', req.method, req.path, err.ssStatus || '', err.message);
  }
  res.status(502).json({ success: false, error: 'Smartsheet is not responding right now. Please try again in a moment.', code: 'upstream' });
});

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Time Clock running on port ${PORT}`);
    if (!TOKEN) console.error('WARNING: SMARTSHEET_TOKEN is not set. Add it in Render → Environment.');
  });
}
module.exports = app;
