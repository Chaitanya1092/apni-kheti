const SESSION_DAYS = 30;
const COOKIE_NAME = 'apni_kheti_session';
const MAX_BODY_BYTES = 1_500_000;

class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers
    }
  });
}

function fail(message, status) {
  return json({ error: message }, status);
}

function text(value, label, maxLength) {
  if (typeof value !== 'string') throw new InputError(`${label} must be text.`);
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > maxLength) {
    throw new InputError(`${label} must be between 1 and ${maxLength} characters.`);
  }
  return cleaned;
}

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError(`${label} must be an object.`);
  }
  return value;
}

function parseRecords(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !Array.isArray(data.workers) || !Array.isArray(data.events) || !Array.isArray(data.entries)) {
    throw new InputError('Farm data must include workers, events, and entries.');
  }
  if (data.workers.length > 10_000 || data.events.length > 1_000 || data.entries.length > 50_000) {
    throw new InputError('The submitted farm data exceeds the allowed size.');
  }

  const workerIds = new Set();
  const eventIds = new Set();
  const workers = data.workers.map(value => {
    const worker = record(value, 'Labourer');
    const id = text(worker?.id, 'Labourer ID', 100);
    const normalized = id.toLocaleLowerCase('en');
    if (workerIds.has(normalized)) throw new InputError('Labourer IDs must be unique.');
    workerIds.add(normalized);
    const name = text(worker.name, 'Labourer name', 120);
    const source = worker.source == null ? null : text(worker.source, 'Labourer source', 40);
    return { id, name, ...(source ? { source } : {}) };
  });
  const events = data.events.map(value => {
    const event = record(value, 'Work event');
    const id = text(event?.id, 'Work event ID', 100);
    if (eventIds.has(id)) throw new InputError('Work event IDs must be unique.');
    eventIds.add(id);
    const rate = Number(event.rate);
    const created = text(event.created, 'Work event date', 40);
    if (!Number.isFinite(rate) || rate <= 0) throw new InputError('Event rates must be positive numbers.');
    if (!Number.isFinite(Date.parse(created))) throw new InputError('A work event date is invalid.');
    return {
      id,
      name: text(event.name, 'Work event name', 120),
      crop: text(event.crop, 'Crop name', 100),
      rate,
      created
    };
  });
  const entries = data.entries.map(value => {
    const entry = record(value, 'Picking entry');
    const id = text(entry?.id, 'Picking entry ID', 100);
    const eventId = text(entry.eventId, 'Work event ID', 100);
    const workerId = text(entry.workerId, 'Labourer ID', 100);
    const kg = Number(entry.kg);
    const rate = Number(entry.rate);
    const at = text(entry.at, 'Picking date', 40);
    if (!Number.isFinite(kg) || kg <= 0) throw new InputError('Picked kilos must be a positive number.');
    if (!Number.isFinite(rate) || rate <= 0) throw new InputError('Picking rates must be positive numbers.');
    if (!Number.isFinite(Date.parse(at))) throw new InputError('A picking date is invalid.');
    if (!workerIds.has(workerId.toLocaleLowerCase('en')) || !eventIds.has(eventId)) {
      throw new InputError('Every picking entry must belong to a saved labourer and work event.');
    }
    return { id, eventId, workerId, kg, at, rate };
  });
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) {
    throw new InputError('Picking entry IDs must be unique.');
  }

  const cleanData = { workers, events, entries };
  if (new TextEncoder().encode(JSON.stringify(cleanData)).byteLength > MAX_BODY_BYTES) {
    throw new InputError('Farm data is too large to sync. Export a backup and reduce its size.', 413);
  }
  return cleanData;
}

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const result = await crypto.subtle.deriveBits({
    name: 'PBKDF2',
    hash: 'SHA-256',
    salt,
    iterations: 120_000
  }, key, 256);
  return new Uint8Array(result);
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

function cookie(token, maxAge) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

function requestToken(request) {
  const cookies = request.headers.get('Cookie') || '';
  for (const part of cookies.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== COOKIE_NAME) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return '';
    }
  }
  return '';
}

async function accountFor(request, db) {
  const token = requestToken(request);
  if (!token) return null;
  const tokenHash = base64Url(await digest(token));
  return db.prepare(`
    SELECT farms.id, farms.name, farms.email
    FROM sessions
    JOIN farms ON farms.id = sessions.farm_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).bind(tokenHash, Date.now()).first();
}

function publicAccount(account) {
  return { id: account.id, farmName: account.name, email: account.email };
}

async function createSession(db, farmId) {
  const token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = base64Url(await digest(token));
  const expiresAt = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(Date.now()),
    db.prepare('INSERT INTO sessions (token_hash, farm_id, expires_at) VALUES (?, ?, ?)')
      .bind(tokenHash, farmId, expiresAt)
  ]);
  return token;
}

async function readJson(request) {
  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new InputError('A JSON request body is required.');
  }
  const declaredLength = Number(request.headers.get('Content-Length') || 0);
  if (declaredLength > MAX_BODY_BYTES) throw new InputError('The submitted request is too large.', 413);
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) {
    throw new InputError('The submitted request is too large.', 413);
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new InputError('The submitted request is not valid JSON.');
  }
}

async function handle(request, env) {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();
  const db = env.DB;
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) {
    return fail('Requests must come from the Apni Kheti site.', 403);
  }

  if (pathname === '/api/health' && method === 'GET') {
    await db.prepare('SELECT 1').first();
    return json({ status: 'ok' });
  }

  if (pathname === '/api/auth/register' && method === 'POST') {
    const body = await readJson(request);
    const farmName = text(body?.farmName, 'Farm name', 100);
    const email = text(body?.email, 'Email', 254).toLowerCase();
    const password = body?.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new InputError('Enter a valid email address.');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      throw new InputError('Password must be between 8 and 128 characters.');
    }
    const id = crypto.randomUUID();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await passwordHash(password, salt);
    try {
      await db.batch([
        db.prepare(`INSERT INTO farms (id, name, email, password_salt, password_hash, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .bind(id, farmName, email, base64Url(salt), base64Url(hash), new Date().toISOString()),
        db.prepare('INSERT INTO farm_state (farm_id, revision) VALUES (?, 0)').bind(id),
        db.prepare('INSERT INTO farm_data (farm_id, data_json) VALUES (?, ?)')
          .bind(id, JSON.stringify({ workers: [], events: [], entries: [] }))
      ]);
    } catch (error) {
      if (/unique|constraint/i.test(error.message || '')) {
        return fail('An account already uses that email address.', 409);
      }
      throw error;
    }
    const token = await createSession(db, id);
    return json({ account: { id, farmName, email } }, 201, { 'Set-Cookie': cookie(token, SESSION_DAYS * 86400) });
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readJson(request);
    const email = text(body?.email, 'Email', 254).toLowerCase();
    const password = body?.password;
    if (typeof password !== 'string' || password.length > 128) {
      throw new InputError('Enter your email and password.');
    }
    const farm = await db.prepare(`
      SELECT id, name, email, password_salt, password_hash
      FROM farms WHERE email = ? LIMIT 1
    `).bind(email).first();
    if (!farm) return fail('Email or password is incorrect.', 401);
    const submittedHash = await passwordHash(password, fromBase64Url(farm.password_salt));
    if (!constantTimeEqual(submittedHash, fromBase64Url(farm.password_hash))) {
      return fail('Email or password is incorrect.', 401);
    }
    const token = await createSession(db, farm.id);
    return json({ account: publicAccount(farm) }, 200, { 'Set-Cookie': cookie(token, SESSION_DAYS * 86400) });
  }

  if (pathname === '/api/auth/logout' && method !== 'POST') return fail('Method not allowed.', 405);

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const token = requestToken(request);
    if (token) {
      const tokenHash = base64Url(await digest(token));
      await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    }
    return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });
  }

  if (pathname === '/api/auth/me' && method === 'GET') {
    const account = await accountFor(request, db);
    return account ? json({ account: publicAccount(account) }) : fail('Please sign in again.', 401);
  }

  if (pathname === '/api/data' && (method === 'GET' || method === 'PUT')) {
    const account = await accountFor(request, db);
    if (!account) return fail('Please sign in again.', 401);

    if (method === 'GET') {
      const result = await db.prepare(`
        SELECT farm_state.revision, farm_data.data_json
        FROM farm_state
        JOIN farm_data ON farm_data.farm_id = farm_state.farm_id
        WHERE farm_state.farm_id = ?
      `).bind(account.id).first();
      if (!result) throw new Error('Farm data is missing for an authenticated account.');
      return json({ revision: result.revision, data: JSON.parse(result.data_json) });
    }

    const revisionHeader = request.headers.get('If-Match');
    const revision = revisionHeader === null ? NaN : Number(revisionHeader.replaceAll('"', ''));
    if (!Number.isSafeInteger(revision) || revision < 0) {
      return fail('A data revision is required. Reload the app and try again.', 428);
    }
    const data = parseRecords(await readJson(request));
    const results = await db.batch([
      db.prepare('UPDATE farm_state SET revision = revision + 1 WHERE farm_id = ? AND revision = ?')
        .bind(account.id, revision),
      db.prepare(`UPDATE farm_data SET data_json = ?
        WHERE farm_id = ? AND EXISTS (
          SELECT 1 FROM farm_state WHERE farm_id = ? AND revision = ?
        )`)
        .bind(JSON.stringify(data), account.id, account.id, revision + 1)
    ]);
    if (results[0].meta.changes !== 1) {
      return fail('Farm data changed on another device. Sync again before saving.', 409);
    }
    return json({ revision: revision + 1 });
  }

  if (pathname.startsWith('/api/')) return fail('API endpoint not found.', 404);
  return fail('Method not allowed.', 405);
}

export async function onRequest(context) {
  try {
    return await handle(context.request, context.env);
  } catch (error) {
    if (error instanceof InputError) return fail(error.message, error.status);
    console.error('Apni Kheti API request failed:', error);
    if (new URL(context.request.url).searchParams.get('debug') === '1') {
      return json({ error: 'The shared farm service could not complete the request.', debug: `${error.name}: ${error.message}` }, 500);
    }
    return fail('The shared farm service could not complete the request.', 500);
  }
}
