'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const Database = require('better-sqlite3');

const app = express();
const port = Number(process.env.PORT || 3000);
const sessionDays = 30;
const cookieName = 'apni_kheti_session';
const dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'apni-kheti.sqlite');

fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const database = new Database(dbPath);
database.pragma('foreign_keys = ON');
database.pragma('journal_mode = WAL');
database.pragma('busy_timeout = 5000');
database.exec(`
  CREATE TABLE IF NOT EXISTS farms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_salt BLOB NOT NULL,
    password_hash BLOB NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    farm_id TEXT NOT NULL REFERENCES farms(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS workers (
    farm_id TEXT NOT NULL REFERENCES farms(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    source TEXT,
    PRIMARY KEY (farm_id, id)
  );
  CREATE TABLE IF NOT EXISTS events (
    farm_id TEXT NOT NULL REFERENCES farms(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    crop TEXT NOT NULL,
    rate REAL NOT NULL,
    created TEXT NOT NULL,
    PRIMARY KEY (farm_id, id)
  );
  CREATE TABLE IF NOT EXISTS entries (
    farm_id TEXT NOT NULL REFERENCES farms(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    kg REAL NOT NULL,
    at TEXT NOT NULL,
    rate REAL NOT NULL,
    PRIMARY KEY (farm_id, id),
    FOREIGN KEY (farm_id, event_id) REFERENCES events(farm_id, id),
    FOREIGN KEY (farm_id, worker_id) REFERENCES workers(farm_id, id)
  );
  CREATE TABLE IF NOT EXISTS farm_state (
    farm_id TEXT PRIMARY KEY REFERENCES farms(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 0
  );
`);

const insertSession = database.prepare(
  'INSERT INTO sessions (token_hash, farm_id, expires_at) VALUES (?, ?, ?)'
);
const findSession = database.prepare(`
  SELECT farms.id, farms.name, farms.email
  FROM sessions
  JOIN farms ON farms.id = sessions.farm_id
  WHERE sessions.token_hash = ? AND sessions.expires_at > ?
`);
const getRevision = database.prepare(
  'SELECT revision FROM farm_state WHERE farm_id = ?'
);
const getWorkers = database.prepare(
  'SELECT id, name, source FROM workers WHERE farm_id = ? ORDER BY rowid'
);
const getEvents = database.prepare(
  'SELECT id, name, crop, rate, created FROM events WHERE farm_id = ? ORDER BY rowid DESC'
);
const getEntries = database.prepare(
  'SELECT id, event_id AS eventId, worker_id AS workerId, kg, at, rate FROM entries WHERE farm_id = ? ORDER BY rowid DESC'
);

function sendError(res, status, message) {
  res.status(status).json({ error: message });
}

function cleanText(value, label, maxLength) {
  if (typeof value !== 'string') throw new InputError(`${label} must be text.`);
  const text = value.trim();
  if (!text || text.length > maxLength) {
    throw new InputError(`${label} must be between 1 and ${maxLength} characters.`);
  }
  return text;
}

class InputError extends Error {}

function validateData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new InputError('The submitted farm data is invalid.');
  }
  const workers = data.workers;
  const events = data.events;
  const entries = data.entries;
  if (!Array.isArray(workers) || !Array.isArray(events) || !Array.isArray(entries)) {
    throw new InputError('Farm data must include workers, events, and entries.');
  }
  if (workers.length > 10000 || events.length > 1000 || entries.length > 50000) {
    throw new InputError('The submitted farm data exceeds the allowed size.');
  }

  const workerIds = new Set();
  const eventIds = new Set();
  const cleanWorkers = workers.map((worker) => {
    const id = cleanText(worker?.id, 'Labourer ID', 100);
    const normalizedId = id.toLocaleLowerCase('en');
    if (workerIds.has(normalizedId)) throw new InputError('Labourer IDs must be unique.');
    workerIds.add(normalizedId);
    const name = cleanText(worker.name, 'Labourer name', 120);
    const source = worker.source == null ? null : cleanText(worker.source, 'Labourer source', 40);
    return { id, name, source };
  });
  const cleanEvents = events.map((event) => {
    const id = cleanText(event?.id, 'Work event ID', 100);
    if (eventIds.has(id)) throw new InputError('Work event IDs must be unique.');
    eventIds.add(id);
    const rate = Number(event.rate);
    if (!Number.isFinite(rate) || rate <= 0) throw new InputError('Event rates must be positive numbers.');
    const created = cleanText(event.created, 'Work event date', 40);
    if (!Number.isFinite(Date.parse(created))) throw new InputError('A work event date is invalid.');
    return {
      id,
      name: cleanText(event.name, 'Work event name', 120),
      crop: cleanText(event.crop, 'Crop name', 100),
      rate,
      created
    };
  });
  const cleanEntries = entries.map((entry) => {
    const id = cleanText(entry?.id, 'Picking entry ID', 100);
    const eventId = cleanText(entry.eventId, 'Work event ID', 100);
    const workerId = cleanText(entry.workerId, 'Labourer ID', 100);
    const kg = Number(entry.kg);
    const rate = Number(entry.rate);
    const at = cleanText(entry.at, 'Picking date', 40);
    if (!Number.isFinite(kg) || kg <= 0) throw new InputError('Picked kilos must be a positive number.');
    if (!Number.isFinite(rate) || rate <= 0) throw new InputError('Picking rates must be positive numbers.');
    if (!Number.isFinite(Date.parse(at))) throw new InputError('A picking date is invalid.');
    if (!workerIds.has(workerId.toLocaleLowerCase('en')) || !eventIds.has(eventId)) {
      throw new InputError('Every picking entry must belong to a saved labourer and work event.');
    }
    return { id, eventId, workerId, kg, at, rate };
  });

  if (new Set(cleanEntries.map((entry) => entry.id)).size !== cleanEntries.length) {
    throw new InputError('Picking entry IDs must be unique.');
  }
  return { workers: cleanWorkers, events: cleanEvents, entries: cleanEntries };
}

const replaceData = database.transaction((farmId, data, revision) => {
  const current = getRevision.get(farmId);
  if (!current || current.revision !== revision) return false;

  database.prepare('DELETE FROM entries WHERE farm_id = ?').run(farmId);
  database.prepare('DELETE FROM events WHERE farm_id = ?').run(farmId);
  database.prepare('DELETE FROM workers WHERE farm_id = ?').run(farmId);

  const addWorker = database.prepare(
    'INSERT INTO workers (farm_id, id, name, source) VALUES (?, ?, ?, ?)'
  );
  const addEvent = database.prepare(
    'INSERT INTO events (farm_id, id, name, crop, rate, created) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const addEntry = database.prepare(
    'INSERT INTO entries (farm_id, id, event_id, worker_id, kg, at, rate) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  for (const worker of data.workers) addWorker.run(farmId, worker.id, worker.name, worker.source);
  for (const event of data.events) {
    addEvent.run(farmId, event.id, event.name, event.crop, event.rate, event.created);
  }
  for (const entry of data.entries) {
    addEntry.run(farmId, entry.id, entry.eventId, entry.workerId, entry.kg, entry.at, entry.rate);
  }
  database.prepare('UPDATE farm_state SET revision = revision + 1 WHERE farm_id = ?').run(farmId);
  return true;
});

function sessionCookie(token, maxAge) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function readCookie(req, name) {
  const cookieHeader = req.headers.cookie || '';
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return '';
    }
  }
  return '';
}

function accountFor(req) {
  const token = readCookie(req, cookieName);
  if (!token) return null;
  return findSession.get(crypto.createHash('sha256').update(token).digest('hex'), Date.now()) || null;
}

function requireAccount(req, res, next) {
  const account = accountFor(req);
  if (!account) return sendError(res, 401, 'Please sign in again.');
  req.account = account;
  return next();
}

function startSession(res, farmId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + sessionDays * 24 * 60 * 60 * 1000;
  insertSession.run(crypto.createHash('sha256').update(token).digest('hex'), farmId, expiresAt);
  res.setHeader('Set-Cookie', sessionCookie(token, sessionDays * 24 * 60 * 60));
}

function publicAccount(account) {
  return { id: account.id, farmName: account.name, email: account.email };
}

app.disable('x-powered-by');
app.use(express.json({ limit: '15mb', strict: true }));

app.get('/api/health', (req, res) => {
  return res.json({ status: 'ok' });
});

app.post('/api/auth/register', (req, res) => {
  try {
    const farmName = cleanText(req.body?.farmName, 'Farm name', 100);
    const email = cleanText(req.body?.email, 'Email', 254).toLowerCase();
    const password = req.body?.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendError(res, 400, 'Enter a valid email address.');
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return sendError(res, 400, 'Password must be between 8 and 128 characters.');
    }
    const id = crypto.randomUUID();
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 64);
    const createFarm = database.transaction(() => {
      database.prepare(`
        INSERT INTO farms (id, name, email, password_salt, password_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, farmName, email, salt, hash, new Date().toISOString());
      database.prepare('INSERT INTO farm_state (farm_id, revision) VALUES (?, 0)').run(id);
    });
    createFarm();
    startSession(res, id);
    return res.status(201).json({ account: { id, farmName, email } });
  } catch (error) {
    if (error instanceof InputError) return sendError(res, 400, error.message);
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return sendError(res, 409, 'An account already uses that email address.');
    }
    console.error('Account registration failed:', error);
    return sendError(res, 500, 'Could not create the farm account.');
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const email = cleanText(req.body?.email, 'Email', 254).toLowerCase();
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length > 128) {
      return sendError(res, 400, 'Enter your email and password.');
    }
    const farm = database.prepare(`
      SELECT id, name, email, password_salt, password_hash
      FROM farms WHERE email = ?
    `).get(email);
    if (!farm) return sendError(res, 401, 'Email or password is incorrect.');
    const submittedHash = crypto.scryptSync(password, farm.password_salt, 64);
    if (!crypto.timingSafeEqual(submittedHash, farm.password_hash)) {
      return sendError(res, 401, 'Email or password is incorrect.');
    }
    startSession(res, farm.id);
    return res.json({ account: publicAccount(farm) });
  } catch (error) {
    if (error instanceof InputError) return sendError(res, 400, error.message);
    console.error('Account sign-in failed:', error);
    return sendError(res, 500, 'Could not sign in.');
  }
});

app.post('/api/auth/logout', (req, res) => {
  const token = readCookie(req, cookieName);
  if (token) {
    database.prepare('DELETE FROM sessions WHERE token_hash = ?')
      .run(crypto.createHash('sha256').update(token).digest('hex'));
  }
  res.setHeader('Set-Cookie', sessionCookie('', 0));
  return res.json({ ok: true });
});

app.get('/api/auth/me', requireAccount, (req, res) => {
  return res.json({ account: publicAccount(req.account) });
});

app.get('/api/data', requireAccount, (req, res) => {
  const state = getRevision.get(req.account.id);
  return res.json({
    revision: state.revision,
    data: {
      workers: getWorkers.all(req.account.id),
      events: getEvents.all(req.account.id),
      entries: getEntries.all(req.account.id)
    }
  });
});

app.put('/api/data', requireAccount, (req, res) => {
  try {
    const requestedRevision = Number(req.get('If-Match'));
    if (!Number.isSafeInteger(requestedRevision) || requestedRevision < 0) {
      return sendError(res, 428, 'A data revision is required. Reload the app and try again.');
    }
    const data = validateData(req.body);
    if (!replaceData(req.account.id, data, requestedRevision)) {
      return sendError(res, 409, 'Farm data changed on another device. Reload before saving again.');
    }
    const state = getRevision.get(req.account.id);
    return res.json({ revision: state.revision });
  } catch (error) {
    if (error instanceof InputError) return sendError(res, 400, error.message);
    if (error.code && error.code.startsWith('SQLITE_CONSTRAINT')) {
      return sendError(res, 400, 'The submitted records contain conflicting IDs or references.');
    }
    console.error('Farm data save failed:', error);
    return sendError(res, 500, 'Could not save farm data.');
  }
});

app.get('/auth-client.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'auth-client.js'));
});

app.get('/index.html', (req, res) => {
  res.redirect('/');
});

app.get('/', (req, res, next) => {
  fs.readFile(path.join(__dirname, 'index.html'), 'utf8', (error, html) => {
    if (error) return next(error);
    if (!html.includes('id="page-labourers"') || !html.includes('</head>')
      || !html.includes('<body>') || !html.includes('</body>')) {
      return next(new Error('Could not inject account startup into the existing app page.'));
    }
    const style = `
      <style>
        body.auth-gate-active .shell{display:none}
        #account-gate{position:fixed;inset:0;display:grid;place-items:center;padding:20px;background:#f4f4ed;color:#202b21;font:14px 'DM Sans',sans-serif;z-index:20}
        #account-gate[hidden]{display:none}
        .account-card{width:min(430px,100%);padding:28px;background:#fffefa;border:1px solid #e8e9df;border-radius:16px;box-shadow:0 12px 40px #22311c12}
        .account-card h1{margin:0 0 7px;font:700 25px Manrope,sans-serif}
        .account-card p{margin:0 0 20px;color:#7b8478;font-size:13px;line-height:1.55}
        .account-card form{display:grid;gap:12px}
        .account-card label{display:grid;gap:6px;color:#626c60;font-size:12px;font-weight:700}
        .account-card input{width:100%;padding:12px}
        .account-card .btn{width:100%;margin-top:5px}
        .account-error{min-height:18px;color:#a33e32;font-size:12px}
        .account-switch{margin-top:17px!important;text-align:center}
        .account-switch button{border:0;background:none;color:#315f3c;font:700 12px 'DM Sans';cursor:pointer}
        .account-farm{font-size:12px!important;font-weight:700;color:#315f3c!important}
      </style>`;
    html = html.replace('</head>', `${style}</head>`);
    html = html.replace('<body>', '<body class="auth-gate-active"><div id="account-gate" aria-live="polite">Connecting to Apni Kheti…</div>');
    html = html.replace('</body>', '<script defer src="/auth-client.js"></script></body>');
    return res.type('html').send(html);
  });
});

app.use((error, req, res, next) => {
  console.error('Request failed:', error);
  if (res.headersSent) return next(error);
  if (error.status === 413) return sendError(res, 413, 'The submitted request is too large.');
  if (error.status === 400) return sendError(res, 400, 'The submitted request is invalid.');
  return sendError(res, 500, 'The server could not complete the request.');
});

app.listen(port, () => {
  console.log(`Apni Kheti is running at http://localhost:${port}`);
});
