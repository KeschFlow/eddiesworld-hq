const API_BASE = '/api/ede';
const CONSENT_VERSION = 'ede-waitlist-2026-12-05-v1';
const MAX_BODY_BYTES = 8192;
const DAY = 24 * 60 * 60;
const responseHeaders = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY'
};

const allowedInterest = new Set(['books', 'calendar', 'digital', 'merch', 'other']);
const allowedPrice = new Set(['0', '1-5', '6-10', '11-20', 'over-20']);
const allowedConcerns = new Set(['price', 'usefulness', 'quality', 'privacy', 'delivery', 'other']);
const allowedFeatures = new Set(['personalized', 'simple', 'durable', 'local', 'accessible', 'other']);

function json(status, data) {
  return new Response(JSON.stringify(data), {status, headers: responseHeaders});
}

function fail(status, message) {
  return json(status, {message});
}

function assert(condition) {
  if (!condition) throw new Error('invalid request');
}

function validEnum(value, allowed) {
  return typeof value === 'string' && allowed.has(value);
}

function validList(value, allowed, maxItems) {
  return Array.isArray(value) && value.length <= maxItems &&
    value.every(item => validEnum(item, allowed)) && new Set(value).size === value.length;
}

function validateAnswers(input) {
  assert(input && typeof input === 'object' && !Array.isArray(input));
  assert(validEnum(input.productInterest, allowedInterest));
  assert(validEnum(input.willingnessToPay, allowedPrice));
  assert(validList(input.concerns, allowedConcerns, 4));
  assert(validList(input.features, allowedFeatures, 4));
  assert(typeof input.productWish === 'string' && input.productWish.length <= 300);
  return {
    productInterest: input.productInterest,
    willingnessToPay: input.willingnessToPay,
    concerns: input.concerns,
    features: input.features,
    productWish: input.productWish.trim()
  };
}

function normalizeEmail(email) {
  assert(typeof email === 'string' && email.length <= 254);
  const value = email.trim().toLowerCase();
  assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
  return value;
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return [...new Uint8Array(signed)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function requireDatabase(env) {
  if (!env.EDE_DB || typeof env.EDE_DB.prepare !== 'function' ||
      typeof env.EDE_ORIGIN !== 'string' || !env.EDE_ORIGIN.startsWith('https://') ||
      typeof env.EDE_HASH_SECRET !== 'string' || env.EDE_HASH_SECRET.length < 32 ||
      typeof env.EDE_FIREBASE_API_KEY !== 'string' || env.EDE_FIREBASE_API_KEY.length <= 10) {
    throw new Error('EDE configuration missing');
  }
}

async function readJson(request) {
  assert(request.headers.get('Content-Type')?.split(';')[0] === 'application/json');
  const text = await request.text();
  assert(text.length <= MAX_BODY_BYTES);
  let body;
  try { body = JSON.parse(text); } catch { assert(false); }
  assert(body && typeof body === 'object' && !Array.isArray(body));
  return body;
}

async function enforceOrigin(request, url, env) {
  if (request.headers.get('Origin') !== env.EDE_ORIGIN || url.origin !== (env.EDE_API_ORIGIN ?? env.EDE_ORIGIN)) throw new Error('origin denied');
  assert(!url.search && !url.hash);
}

async function rateLimit(request, env, action, now) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = await hmac(env.EDE_HASH_SECRET, `rate:${action}:${ip}`);
  const windowStart = now - DAY;
  await env.EDE_DB.prepare('DELETE FROM ede_rate_limits WHERE expires_at <= ?').bind(now).run();
  const result = await env.EDE_DB.prepare(
    'INSERT INTO ede_rate_limits (bucket, hits, expires_at) VALUES (?, 1, ?) ' +
    'ON CONFLICT(bucket) DO UPDATE SET hits = hits + 1 WHERE expires_at > ? RETURNING hits'
  ).bind(key, now + DAY, windowStart).first();
  if (!result || result.hits > 5) throw new Error('rate limited');
}

async function firebaseUser(idToken, env, fetcher) {
  assert(typeof env.EDE_FIREBASE_API_KEY === 'string' && env.EDE_FIREBASE_API_KEY.length > 10);
  assert(typeof idToken === 'string' && idToken.length <= 4096);
  const response = await fetcher(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(env.EDE_FIREBASE_API_KEY)}`, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({idToken}), signal:AbortSignal.timeout(10000), redirect:'manual'
  });
  if (!response.ok) throw new Error('Firebase token verification failed');
  const data = await response.json();
  const user = data.users?.[0];
  if (!user || typeof user.localId !== 'string') throw new Error('Firebase token verification failed');
  if (user.emailVerified !== true) throw new Error('Firebase email is not verified');
  return {email:normalizeEmail(user.email)};
}

function makePendingId() {
  return crypto.randomUUID();
}

function createContinueUrl(origin, id, action = 'confirm') {
  const url = new URL('/ede/', origin);
  if (action === 'unsubscribe') url.searchParams.set('ede_action', action);
  else url.searchParams.set('ede_pending', id);
  return url.toString();
}

async function sendSignInLink(email, pendingId, env, fetcher, action = 'confirm') {
  assert(typeof env.EDE_FIREBASE_API_KEY === 'string' && env.EDE_FIREBASE_API_KEY.length > 10);
  const response = await fetcher(`https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(env.EDE_FIREBASE_API_KEY)}`, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({requestType:'EMAIL_SIGNIN', email, continueUrl:createContinueUrl(env.EDE_ORIGIN, pendingId, action), canHandleCodeInApp:true}),
    signal:AbortSignal.timeout(10000), redirect:'manual'
  });
  if (!response.ok) throw new Error('Firebase email-link delivery failed');
}

async function beginWaitlist(request, body, env, fetcher, now) {
  assert(body.honeypot === '');
  assert(body.consent === true && body.consentVersion === CONSENT_VERSION);
  const email = normalizeEmail(body.email);
  await rateLimit(request, env, 'waitlist', now);
  const emailHash = await hmac(env.EDE_HASH_SECRET, `email:${email}`);
  const pendingId = makePendingId();
  await env.EDE_DB.prepare(
    'INSERT INTO ede_waitlist (pending_id, email_hash, email, status, consented_at, confirmed_at, consent_version, expires_at) ' +
    'VALUES (?, ?, NULL, \'pending\', ?, NULL, ?, ?) ' +
    'ON CONFLICT(email_hash) DO UPDATE SET pending_id = excluded.pending_id, status = \'pending\', ' +
    'consented_at = excluded.consented_at, confirmed_at = NULL, consent_version = excluded.consent_version, expires_at = excluded.expires_at ' +
    'WHERE ede_waitlist.status = \'pending\''
  ).bind(pendingId, emailHash, now, CONSENT_VERSION, now + DAY).run();
  await sendSignInLink(email, pendingId, env, fetcher);
  return json(202, {message:'Wenn die Adresse verwendet werden kann, wurde ein Bestätigungslink versendet.'});
}

async function sendUnsubscribeLink(request, body, env, fetcher, now) {
  assert(body.honeypot === '');
  const email = normalizeEmail(body.email);
  await rateLimit(request, env, 'unsubscribe-link', now);
  const emailHash = await hmac(env.EDE_HASH_SECRET, `email:${email}`);
  const existing = await env.EDE_DB.prepare('SELECT status FROM ede_waitlist WHERE email_hash = ?').bind(emailHash).first();
  if (existing?.status === 'confirmed') await sendSignInLink(email, '', env, fetcher, 'unsubscribe');
  return json(202, {message:'Wenn eine Anmeldung zu dieser Adresse besteht, wurde ein Link zum Löschen versendet.'});
}

async function saveSurvey(request, body, env, now) {
  assert(body.honeypot === '');
  assert(typeof body.submissionId === 'string' && /^[0-9a-f-]{36}$/i.test(body.submissionId));
  const answers = validateAnswers(body.answers);
  await rateLimit(request, env, 'survey', now);
  const result = await env.EDE_DB.prepare(
    'INSERT INTO ede_surveys (submission_id, answers_json, created_at) VALUES (?, ?, ?) ' +
    'ON CONFLICT(submission_id) DO NOTHING'
  ).bind(body.submissionId, JSON.stringify(answers), now).run();
  return json(result.meta?.changes === 0 ? 200 : 201, {message:'Danke. Deine Antworten wurden anonym gespeichert.'});
}

async function confirmWaitlist(body, env, fetcher, now) {
  assert(typeof body.pendingId === 'string' && /^[0-9a-f-]{36}$/i.test(body.pendingId));
  const user = await firebaseUser(body.idToken, env, fetcher);
  const emailHash = await hmac(env.EDE_HASH_SECRET, `email:${user.email}`);
  const result = await env.EDE_DB.prepare(
    'UPDATE ede_waitlist SET email = ?, status = \'confirmed\', confirmed_at = ?, expires_at = NULL ' +
    'WHERE pending_id = ? AND email_hash = ? AND status = \'pending\' AND expires_at > ?'
  ).bind(user.email, now, body.pendingId, emailHash, now).run();
  if (result.meta?.changes !== 1) {
    const existing = await env.EDE_DB.prepare(
      'SELECT status FROM ede_waitlist WHERE email_hash = ?'
    ).bind(emailHash).first();
    assert(existing?.status === 'confirmed');
  }
  return json(200, {message:'Deine E-Mail-Adresse ist bestätigt. Du bist auf der Early-Access-Liste.'});
}

async function unsubscribe(body, env, fetcher) {
  const user = await firebaseUser(body.idToken, env, fetcher);
  const emailHash = await hmac(env.EDE_HASH_SECRET, `email:${user.email}`);
  await env.EDE_DB.prepare('DELETE FROM ede_waitlist WHERE email_hash = ?').bind(emailHash).run();
  return json(200, {message:'Deine Early-Access-Anmeldung wurde gelöscht.'});
}

export function createEdeHandler({fetcher=fetch, now=()=>Math.floor(Date.now()/1000)}={}) {
  return async function edeHandler(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(API_BASE + '/')) return fail(404, 'Nicht gefunden.');
    if (request.method !== 'POST') return new Response(null, {status:405, headers:{...responseHeaders, Allow:'POST'}});
    try {
      requireDatabase(env);
      await enforceOrigin(request, url, env);
      const body = await readJson(request);
      const timestamp = now();
      await env.EDE_DB.prepare('DELETE FROM ede_waitlist WHERE status = \'pending\' AND expires_at <= ?').bind(timestamp).run();
      await env.EDE_DB.prepare('DELETE FROM ede_surveys WHERE created_at <= ?').bind(timestamp - 365 * DAY).run();
      if (url.pathname === API_BASE + '/surveys') return await saveSurvey(request, body, env, timestamp);
      if (url.pathname === API_BASE + '/waitlist/begin') return await beginWaitlist(request, body, env, fetcher, timestamp);
      if (url.pathname === API_BASE + '/waitlist/unsubscribe-link') return await sendUnsubscribeLink(request, body, env, fetcher, timestamp);
      if (url.pathname === API_BASE + '/waitlist/confirm') {
        await rateLimit(request, env, 'confirm', timestamp);
        return await confirmWaitlist(body, env, fetcher, timestamp);
      }
      if (url.pathname === API_BASE + '/waitlist/unsubscribe') {
        await rateLimit(request, env, 'unsubscribe', timestamp);
        return await unsubscribe(body, env, fetcher);
      }
      return fail(404, 'Nicht gefunden.');
    } catch (error) {
      if (error?.message === 'invalid request') return fail(400, 'Bitte prüfe deine Eingaben.');
      if (error?.message === 'origin denied') return fail(403, 'Nicht freigegeben.');
      if (error?.message === 'rate limited') return fail(429, 'Zu viele Anfragen. Bitte versuche es morgen erneut.');
      if (error?.message === 'Firebase email-link delivery failed') return fail(503, 'Der Bestätigungslink konnte gerade nicht versendet werden. Bitte versuche es später erneut.');
      if (error?.message === 'Firebase token verification failed') return fail(401, 'Der Bestätigungslink ist ungültig oder abgelaufen. Bitte fordere einen neuen an.');
      if (error?.message === 'Firebase email is not verified') return fail(401, 'Bitte bestätige zuerst deine E-Mail-Adresse über den Link.');
      return fail(503, 'Der Dienst ist gerade nicht verfügbar. Bitte versuche es später erneut.');
    }
  };
}

const PUBLIC_PATHS = new Set([
  '/api/ede/surveys',
  '/api/ede/waitlist/begin',
  '/api/ede/waitlist/unsubscribe-link',
  '/api/ede/waitlist/confirm',
  '/api/ede/waitlist/unsubscribe',
]);

export function createStandaloneEdeWorker(handler = createEdeHandler()) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (!PUBLIC_PATHS.has(url.pathname) || url.search) return fail(404, 'Nicht gefunden.');
      if (env.EDE_ORIGIN !== 'https://eddiesworld.de' ||
          env.EDE_API_ORIGIN !== 'https://eddie-ede.keschflow.workers.dev') {
        return fail(503, 'Der Dienst ist gerade nicht verfügbar.');
      }
      if (request.headers.get('Origin') !== env.EDE_ORIGIN || url.origin !== env.EDE_API_ORIGIN) {
        return fail(403, 'Nicht freigegeben.');
      }
      const headers = {
        'Access-Control-Allow-Origin': env.EDE_ORIGIN,
        'Cache-Control': 'no-store',
        Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
      };
      if (request.method === 'OPTIONS') {
        const method = request.headers.get('Access-Control-Request-Method');
        const requested = (request.headers.get('Access-Control-Request-Headers') || '')
          .toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
        if (method !== 'POST' || requested.some(value => value !== 'content-type')) {
          return new Response(null, {status: 403, headers});
        }
        headers['Access-Control-Allow-Methods'] = 'POST';
        headers['Access-Control-Allow-Headers'] = 'Content-Type';
        return new Response(null, {status: 204, headers});
      }
      if (request.method !== 'POST') {
        return new Response(null, {status: 405, headers: {...headers, Allow: 'POST, OPTIONS'}});
      }
      const response = await handler(request, env);
      const result = new Response(response.body, response);
      for (const [key, value] of Object.entries(headers)) result.headers.set(key, value);
      return result;
    },
  };
}

export default createStandaloneEdeWorker();
