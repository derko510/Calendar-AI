// Linked Google accounts: encryption, persistence, owner isolation and the /api/auth routes, against a fake Google
// and a throwaway node:sqlite file. No network.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { COOKIE_NAME, encryptSession } from '../src/auth/session.js';
import {
  createPgStoreFromQuery,
  createSqliteStore,
  decryptRefreshToken,
  encryptRefreshToken,
  getAccountStore,
  resetAccountStore,
  setAccountStore,
  storeBackend,
  toPgPlaceholders
} from '../src/auth/accountStore.js';
import authRouter from '../src/routes/auth.js';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';
const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const A = '100000000000000000001'; // 21-digit subs: must survive as strings
const B = '100000000000000000002';
const W = '100000000000000000009'; // work account, linked by A (and B in one test)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-ai-accounts-'));
let dbCount = 0;
const freshDbPath = () => path.join(tmp, `accounts-${++dbCount}.sqlite`);

// --- encryption ---

test('linked refresh tokens round-trip and are bound to owner, account and secret', () => {
  const keys = { secret: SECRET, ownerSub: A, accountSub: W };
  const enc = encryptRefreshToken('rt-work', keys);
  assert.match(enc, /^t1\.[A-Za-z0-9_-]+$/);
  assert.ok(!enc.includes('rt-work'));
  assert.notEqual(enc, encryptRefreshToken('rt-work', keys), 'random IV');
  assert.equal(decryptRefreshToken(enc, keys), 'rt-work');
  assert.equal(decryptRefreshToken(enc, { ...keys, ownerSub: B }), null, 'other owner');
  assert.equal(decryptRefreshToken(enc, { ...keys, accountSub: B }), null, 'other account');
  assert.equal(decryptRefreshToken(enc, { ...keys, secret: `${SECRET}x` }), null, 'other secret');
  assert.equal(decryptRefreshToken(`${enc.slice(0, -2)}AA`, keys), null, 'tampered');
  assert.equal(decryptRefreshToken('garbage', keys), null);
});

test('the linked-token key is separate from the session cookie key', () => {
  // A session cookie (v1.) never decrypts as a linked token, even with the same secret
  const cookie = encryptSession({ refreshToken: 'rt', sub: A }, SECRET);
  assert.equal(decryptRefreshToken(`t1.${cookie.slice(3)}`, { secret: SECRET, ownerSub: A, accountSub: W }), null);
});

// --- store ---

test('sqlite store persists across reopen and scopes everything by owner', async () => {
  const file = freshDbPath();
  let store = await createSqliteStore(file);
  await store.upsertPrimary({ sub: A, email: 'a@x.com', name: 'A', picture: '' });
  await store.upsertLinked(A, { sub: W, email: 'w@x.com', name: 'W', picture: 'p' }, 'enc-1');
  await store.setVisibility(A, `${W}:work@x.com`, false);
  store.close();

  store = await createSqliteStore(file);
  assert.deepEqual(await store.listLinked(A), [{ sub: W, email: 'w@x.com', name: 'W', picture: 'p' }]);
  assert.deepEqual(await store.getVisibility(A), { [`${W}:work@x.com`]: false });
  assert.deepEqual(await store.listLinked(B), []);
  assert.equal(await store.getLinked(B, W), null);
  assert.deepEqual(await store.getVisibility(B), {});
  await store.removeLinked(B, W); // other owner's delete is a no-op
  assert.equal((await store.listLinked(A)).length, 1);
  store.close();
});

test('postgres adapter: ? placeholders become $n and the shared SQL works', async () => {
  assert.equal(toPgPlaceholders('a = ? AND b = ? OR c = ?'), 'a = $1 AND b = $2 OR c = $3');
  // Fake pg: run the rewritten ($n) SQL on sqlite, which accepts ?NNN
  const db = new DatabaseSync(':memory:');
  const seen = [];
  const query = async (text, values) => {
    seen.push(text);
    const stmt = db.prepare(text.replace(/\$\d+/g, '?')); // $n are numbered in order
    return /^\s*(SELECT)/i.test(text) ? { rows: stmt.all(...values) } : (stmt.run(...values), { rows: [] });
  };
  const store = createPgStoreFromQuery(query, () => db.close());
  assert.equal(await store.ping(), true);
  assert.equal(seen.length, 1, 'ping is one read-only query and creates no tables');
  await store.upsertLinked(A, { sub: W, email: 'w@x.com', name: '', picture: '' }, 'enc');
  assert.equal((await store.getLinked(A, W)).refreshTokenEnc, 'enc');
  assert.ok(seen.some(s => s.includes('$8')) && !seen.some(s => s.includes('?')));
  store.close();
});

test('backend selection: Postgres from DATABASE_URL, none on Vercel without it, none under node --test', () => {
  const saved = { ...process.env };
  try {
    delete process.env.ACCOUNT_STORE;
    assert.equal(storeBackend(), 'none', 'tests never touch a real DB by default');
    delete process.env.NODE_TEST_CONTEXT;
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.VERCEL;
    assert.equal(storeBackend(), 'sqlite');
    process.env.VERCEL = '1';
    assert.equal(storeBackend(), 'none');
    process.env.DATABASE_URL = 'postgres://u:p@h/db';
    assert.equal(storeBackend(), 'postgres');
    process.env.ACCOUNT_STORE = 'off';
    assert.equal(storeBackend(), 'none');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

// --- routes ---

const idToken = claims => [
  Buffer.from('{"alg":"none"}').toString('base64url'),
  Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: CLIENT_ID, ...claims })).toString('base64url'),
  'sig'
].join('.');

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Fake Google: an authorization code names the account it signs in as ("code-W" -> W); refresh tokens are "rt-<sub>"
const PROFILES = {
  [A]: { sub: A, email: 'a@example.com', name: 'Alice', picture: 'https://p/a.png' },
  [B]: { sub: B, email: 'b@example.com', name: 'Bob', picture: '' },
  [W]: { sub: W, email: 'work@example.com', name: 'Work', picture: 'https://p/w.png' }
};
let server;
let port;
let realFetch;
let calls;
let store;
let dbPath;
let googleTokenOverride;
let omitRefreshToken;

before(async () => {
  process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
  process.env.GOOGLE_CLIENT_SECRET = 'shh';
  process.env.SESSION_SECRET = SECRET;
  delete process.env.VERCEL;
  delete process.env.PUBLIC_ACCESS;
  delete process.env.OWNER_EMAILS;
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = Object.fromEntries(new URLSearchParams(init.body || ''));
    calls.push({ url: String(url), body });
    if (String(url) === 'https://oauth2.googleapis.com/revoke') return new Response('', { status: 200 });
    if (String(url) !== 'https://oauth2.googleapis.com/token') throw new Error(`unexpected fetch ${url}`);
    if (googleTokenOverride) return googleTokenOverride(body);
    if (body.grant_type === 'authorization_code') {
      const sub = { 'code-A': A, 'code-B': B, 'code-W': W }[body.code];
      if (!sub) return json(400, { error: 'invalid_grant' });
      return json(200, {
        access_token: `at-${sub}`,
        expires_in: 3600,
        ...(omitRefreshToken ? {} : { refresh_token: `rt-${sub}` }),
        id_token: idToken(PROFILES[sub])
      });
    }
    if (body.grant_type === 'refresh_token') {
      const sub = body.refresh_token.replace(/^rt2?-/, '');
      if (!PROFILES[sub]) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: `at-${sub}-refreshed`, expires_in: 3599 });
    }
    return json(400, { error: 'unsupported_grant_type' });
  };
  const app = express();
  app.use('/api/auth', authRouter);
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  globalThis.fetch = realFetch;
  resetAccountStore();
  store?.close();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  calls = [];
  googleTokenOverride = null;
  omitRefreshToken = false;
  store?.close();
  dbPath = freshDbPath();
  store = await createSqliteStore(dbPath);
  await store.init();
  setAccountStore(store);
});

function call(route, { body, cookie, csrf = true } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: `/api/auth${route}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...(csrf ? { 'X-Requested-With': 'calendar-ai' } : {}),
        ...(cookie ? { Cookie: cookie } : {})
      }
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null, setCookie: (res.headers['set-cookie'] || [])[0] || '' }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const sessionFor = sub => `${COOKIE_NAME}=${encryptSession({ refreshToken: `rt-${sub}`, ...PROFILES[sub] }, SECRET)}`;
const asA = sessionFor(A);
const asB = sessionFor(B);
const linkW = (cookie = asA, ownerId = A) => call('/link', { cookie, body: { code: 'code-W', ownerId } });
const rawRows = () => {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('SELECT * FROM linked_accounts').all();
  } finally {
    db.close();
  }
};

test('/google and /refresh return the app account: primary first, visibility, linkingEnabled', async () => {
  const signIn = await call('/google', { body: { code: 'code-A' } });
  assert.equal(signIn.status, 200);
  assert.equal(signIn.body.accessToken, `at-${A}`);
  assert.deepEqual(signIn.body.accounts, [{ id: A, email: 'a@example.com', name: 'Alice', picture: 'https://p/a.png', primary: true }]);
  assert.deepEqual(signIn.body.visibility, {});
  assert.equal(signIn.body.linkingEnabled, true);
  assert.equal(typeof signIn.body.accounts[0].id, 'string');

  await linkW();
  await call('/visibility', { cookie: asA, body: { calendarId: `${W}:work@example.com`, visible: false, ownerId: A } });
  const refresh = await call('/refresh', { cookie: asA });
  assert.equal(refresh.status, 200);
  assert.deepEqual(refresh.body.accounts.map(a => [a.id, a.primary]), [[A, true], [W, false]]);
  assert.deepEqual(refresh.body.visibility, { [`${W}:work@example.com`]: false });
  assert.equal(refresh.body.linkingEnabled, true);
  assert.equal(JSON.stringify(refresh.body).includes('rt-'), false, 'no refresh token ever reaches the browser');
});

test('/link saves an encrypted refresh token and never stores plaintext', async () => {
  const res = await linkW();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.accounts, [
    { id: A, email: 'a@example.com', name: 'Alice', picture: 'https://p/a.png', primary: true },
    { id: W, email: 'work@example.com', name: 'Work', picture: 'https://p/w.png', primary: false }
  ]);
  assert.deepEqual(calls[0].body, { client_id: CLIENT_ID, client_secret: 'shh', code: 'code-W', grant_type: 'authorization_code', redirect_uri: 'postmessage' });
  const [row] = rawRows();
  assert.equal(row.owner_sub, A);
  assert.equal(row.sub, W);
  assert.ok(!row.refresh_token_enc.includes(`rt-${W}`));
  assert.equal(decryptRefreshToken(row.refresh_token_enc, { secret: SECRET, ownerSub: A, accountSub: W }), `rt-${W}`);
  assert.ok(!fs.readFileSync(dbPath).includes(Buffer.from(`rt-${W}`)), 'plaintext token not in the database file');
});

test('reconnect refuses a different Google account without linking it', async () => {
  const result = await call('/link', { cookie: asA, body: { code: 'code-W', ownerId: A, expectedAccountId: B } });
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'wrong_account');
  assert.equal(rawRows().length, 0);
});

test('/link rejects the primary account itself and bad codes', async () => {
  const self = await call('/link', { cookie: asA, body: { code: 'code-A', ownerId: A } });
  assert.equal(self.status, 400);
  assert.equal(self.body.error, 'cannot_link_self');
  assert.equal((await call('/link', { cookie: asA, body: { code: 'nope', ownerId: A } })).status, 400);
  assert.equal((await call('/link', { cookie: asA, body: { ownerId: A } })).body.error, 'missing_code');
  assert.equal(rawRows().length, 0);
});

test('/link without a refresh token keeps the saved one, or asks for consent', async () => {
  omitRefreshToken = true;
  const first = await linkW();
  assert.equal(first.status, 409);
  assert.equal(first.body.error, 'consent_required');
  omitRefreshToken = false;
  await linkW();
  const saved = rawRows()[0].refresh_token_enc;
  omitRefreshToken = true;
  const again = await linkW();
  assert.equal(again.status, 200);
  assert.equal(rawRows()[0].refresh_token_enc, saved);
});

test('new routes need a session, an allowed account and a matching ownerId', async () => {
  for (const route of ['/link', '/unlink', '/token', '/visibility']) {
    const body = { code: 'code-W', accountId: W, calendarId: 'c', visible: true, ownerId: A };
    assert.equal((await call(route, { body })).status, 401, `${route} no session`);
    assert.equal((await call(route, { cookie: `${COOKIE_NAME}=v1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`, body })).status, 401, `${route} tampered`);
    const spoof = await call(route, { cookie: asB, body });
    assert.equal(spoof.status, 403, `${route} ownerId spoof`);
    assert.equal(spoof.body.error, 'owner_mismatch');
    assert.equal((await call(route, { cookie: asA, body: { ...body, ownerId: Number(A) } })).status, 403, `${route} numeric ownerId`);
    assert.equal((await call(route, { cookie: asA, body: { ...body, ownerId: undefined } })).status, 403, `${route} missing ownerId`);
  }
  process.env.PUBLIC_ACCESS = 'false';
  process.env.OWNER_EMAILS = 'someone-else@example.com';
  try {
    const blocked = await linkW();
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error, 'not_allowed');
  } finally {
    delete process.env.PUBLIC_ACCESS;
    delete process.env.OWNER_EMAILS;
  }
  assert.equal(calls.length, 0, 'Google is never called for a refused request');
  assert.equal(rawRows().length, 0);
});

test('all new routes require X-Requested-With (CSRF)', async () => {
  for (const route of ['/link', '/unlink', '/token', '/visibility']) {
    const res = await call(route, { csrf: false, cookie: asA, body: { code: 'code-W', accountId: W, calendarId: 'c', visible: true, ownerId: A } });
    assert.equal(res.status, 403, route);
    assert.equal(res.body.error, 'forbidden');
  }
  assert.equal(calls.length, 0);
});

test('owners are isolated: B cannot see, use or remove A\'s link', async () => {
  await linkW();
  await call('/visibility', { cookie: asA, body: { calendarId: 'secret-cal', visible: true, ownerId: A } });

  const bView = await call('/refresh', { cookie: asB });
  assert.deepEqual(bView.body.accounts.map(a => a.id), [B]);
  assert.deepEqual(bView.body.visibility, {});
  assert.equal((await call('/token', { cookie: asB, body: { accountId: W, ownerId: B } })).status, 404);
  assert.equal((await call('/unlink', { cookie: asB, body: { accountId: W, ownerId: B } })).status, 404);
  assert.equal(rawRows().length, 1, 'A\'s link survived');

  // B links the same work account separately: two rows, each with its own ciphertext
  await linkW(asB, B);
  const rows = rawRows();
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].refresh_token_enc, rows[1].refresh_token_enc);
});

test('a ciphertext moved to another owner\'s row does not decrypt (409, no Google call)', async () => {
  await linkW();
  await linkW(asB, B);
  const db = new DatabaseSync(dbPath);
  const aEnc = db.prepare('SELECT refresh_token_enc FROM linked_accounts WHERE owner_sub = ?').get(A).refresh_token_enc;
  db.prepare('UPDATE linked_accounts SET refresh_token_enc = ? WHERE owner_sub = ?').run(aEnc, B);
  db.close();
  calls = [];
  const res = await call('/token', { cookie: asB, body: { accountId: W, ownerId: B } });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'reconsent_required');
  assert.equal(calls.length, 0);
});

test('/token refreshes only linked accounts and maps Google errors', async () => {
  await linkW();
  calls = [];
  const ok = await call('/token', { cookie: asA, body: { accountId: W, ownerId: A } });
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.body).sort(), ['accessToken', 'expiresAt']);
  assert.equal(ok.body.accessToken, `at-${W}-refreshed`);
  assert.ok(ok.body.expiresAt > Date.now() + 3500_000);
  assert.deepEqual(calls[0].body, { client_id: CLIENT_ID, client_secret: 'shh', refresh_token: `rt-${W}`, grant_type: 'refresh_token' });

  assert.equal((await call('/token', { cookie: asA, body: { accountId: A, ownerId: A } })).body.error, 'use_refresh_for_primary');
  assert.equal((await call('/token', { cookie: asA, body: { accountId: B, ownerId: A } })).status, 404);

  googleTokenOverride = () => json(400, { error: 'invalid_grant' });
  const revoked = await call('/token', { cookie: asA, body: { accountId: W, ownerId: A } });
  assert.equal(revoked.status, 409);
  assert.equal(revoked.body.error, 'reconsent_required');
  assert.equal(rawRows().length, 1, 'the link stays so the UI can offer to reconnect');

  googleTokenOverride = () => json(503, { error: 'backend_error' });
  assert.equal((await call('/token', { cookie: asA, body: { accountId: W, ownerId: A } })).status, 502);
});

test('/token saves a rotated refresh token', async () => {
  await linkW();
  googleTokenOverride = () => json(200, { access_token: 'at-x', expires_in: 3600, refresh_token: `rt2-${W}` });
  assert.equal((await call('/token', { cookie: asA, body: { accountId: W, ownerId: A } })).status, 200);
  assert.equal(decryptRefreshToken(rawRows()[0].refresh_token_enc, { secret: SECRET, ownerSub: A, accountSub: W }), `rt2-${W}`);
});

test('/unlink removes the link without revoking it at Google', async () => {
  await linkW();
  calls = [];
  const res = await call('/unlink', { cookie: asA, body: { accountId: W, ownerId: A } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.accounts.map(a => a.id), [A]);
  assert.equal(rawRows().length, 0);
  assert.equal(calls.length, 0);
  assert.equal((await call('/unlink', { cookie: asA, body: { accountId: W, ownerId: A } })).status, 404);
  assert.equal((await call('/unlink', { cookie: asA, body: { accountId: A, ownerId: A } })).body.error, 'cannot_unlink_primary');
});

test('/visibility persists one toggle at a time and validates input', async () => {
  const set = (calendarId, visible) => call('/visibility', { cookie: asA, body: { calendarId, visible, ownerId: A } });
  assert.deepEqual((await set('acct:cal-1', false)).body, { ok: true });
  await set('acct:cal-2', true);
  await set('acct:cal-1', true);
  assert.deepEqual((await call('/refresh', { cookie: asA })).body.visibility, { 'acct:cal-1': true, 'acct:cal-2': true });
  assert.equal((await set('acct:cal-1', 'false')).body.error, 'visible_must_be_boolean');
  assert.equal((await set('', true)).body.error, 'missing_calendar');
  assert.equal((await set('x'.repeat(513), true)).status, 400);
  await set('__proto__', false);
  assert.equal((await call('/refresh', { cookie: asA })).body.visibility.__proto__, false, 'odd ids stay plain keys');
});

test('links survive logout, a fresh sign-in and a reopened database', async () => {
  await linkW();
  await call('/visibility', { cookie: asA, body: { calendarId: 'c1', visible: false, ownerId: A } });
  const out = await call('/logout', { cookie: asA });
  assert.equal(out.status, 200);
  assert.deepEqual(calls.filter(c => c.url.endsWith('/revoke')).map(c => c.body.token), [`rt-${A}`], 'only the primary token is revoked');

  store.close();
  store = await createSqliteStore(dbPath);
  setAccountStore(store);
  const signIn = await call('/google', { body: { code: 'code-A' } });
  assert.deepEqual(signIn.body.accounts.map(a => a.id), [A, W]);
  assert.deepEqual(signIn.body.visibility, { c1: false });
  const token = await call('/token', { cookie: asA, body: { accountId: W, ownerId: A } });
  assert.equal(token.status, 200);
});

test('with no store, sign-in is primary-only and the new routes answer 503', async () => {
  setAccountStore(null);
  const signIn = await call('/google', { body: { code: 'code-A' } });
  assert.equal(signIn.status, 200);
  assert.deepEqual(signIn.body.accounts.map(a => [a.id, a.primary]), [[A, true]]);
  assert.deepEqual(signIn.body.visibility, {});
  assert.equal(signIn.body.linkingEnabled, false);
  const link = await linkW();
  assert.equal(link.status, 503);
  assert.deepEqual(link.body, { error: 'linking_unavailable', linkingEnabled: false });
});

test('a failing store never breaks sign-in and never logs details', async () => {
  const broken = new Proxy({}, { get: (_, key) => key === 'then' ? undefined : async () => { throw Object.assign(new Error(`boom ${A} rt-secret`), { code: 'ECONNREFUSED' }); } });
  setAccountStore(broken);
  const logs = [];
  const warn = console.warn;
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    const signIn = await call('/google', { body: { code: 'code-A' } });
    assert.equal(signIn.status, 200);
    assert.equal(signIn.body.linkingEnabled, false);
    assert.deepEqual(signIn.body.accounts.map(a => a.id), [A]);
    const refresh = await call('/refresh', { cookie: asA });
    assert.equal(refresh.status, 200);
    assert.equal(refresh.body.linkingEnabled, false);
    const link = await call('/unlink', { cookie: asA, body: { accountId: W, ownerId: A } });
    assert.equal(link.status, 503);
  } finally {
    console.warn = warn;
  }
  assert.ok(logs.length >= 3);
  for (const line of logs) {
    assert.ok(!line.includes(A) && !line.includes('rt-') && !line.includes('@'), `log line leaks data: ${line}`);
    assert.match(line, /ECONNREFUSED/);
  }
});

test('getAccountStore resolves to null (not a throw) when nothing is configured', async () => {
  resetAccountStore();
  try {
    assert.equal(await getAccountStore(), null); // under node --test with no injected store
  } finally {
    setAccountStore(store);
  }
});
