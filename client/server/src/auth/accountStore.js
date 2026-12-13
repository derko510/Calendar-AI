// Durable app account, keyed by the primary Google account's `sub` (a ~21-digit string: always TEXT, never a number).
// Stores ONLY: the primary's profile, the Google accounts that primary linked (profile + encrypted refresh token),
// and which calendars are shown. No events, no access tokens, and the primary's own refresh token stays in its cookie.
//
// Backends, picked from the environment:
//   DATABASE_URL (or POSTGRES_URL)  -> Postgres (Vercel: Neon / Vercel Postgres / Supabase). Required on Vercel.
//   not on Vercel, no DATABASE_URL  -> node:sqlite file at ACCOUNTS_DB_PATH (default user-local data directory)
//   ACCOUNT_STORE=off, or Vercel without DATABASE_URL, or the driver fails to load -> no store:
//                                      sign-in still works, primary account only, linkingEnabled=false.
//
// Linked refresh tokens are AES-256-GCM encrypted with a key derived (HKDF) from SESSION_SECRET under a label that
// is different from the session cookie's, and the AAD binds each ciphertext to (owner sub, linked sub): a token
// copied into another owner's row, or onto another account, fails to decrypt. Never log tokens, emails or ids here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ---------------------------------------------------------------------------------------------------------------
// Token encryption

const TOKEN_VERSION = 't1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

const tokenKey = secret => Buffer.from(crypto.hkdfSync(
  'sha256',
  Buffer.from(String(secret)),
  Buffer.from('calendar-ai'),
  Buffer.from('linked-account-refresh-token.v1'),
  32
));
const tokenAad = (ownerSub, accountSub) => Buffer.from(`linked.${TOKEN_VERSION}:${ownerSub}:${accountSub}`);

export function encryptRefreshToken(token, { secret, ownerSub, accountSub }) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(secret), iv);
  cipher.setAAD(tokenAad(ownerSub, accountSub));
  const ciphertext = Buffer.concat([cipher.update(String(token), 'utf8'), cipher.final()]);
  return `${TOKEN_VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')}`;
}

// Returns the token, or null for anything that does not decrypt (tampered, other owner/account, other secret)
export function decryptRefreshToken(value, { secret, ownerSub, accountSub }) {
  if (typeof value !== 'string' || !value.startsWith(`${TOKEN_VERSION}.`) || !secret) return null;
  try {
    const raw = Buffer.from(value.slice(TOKEN_VERSION.length + 1), 'base64url');
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(secret), raw.subarray(0, IV_BYTES));
    decipher.setAAD(tokenAad(ownerSub, accountSub));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const token = Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
    return token || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Schema and queries (written once with ? placeholders; the Postgres adapter rewrites them to $n)

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS app_accounts (
     sub TEXT PRIMARY KEY,
     email TEXT NOT NULL DEFAULT '',
     name TEXT NOT NULL DEFAULT '',
     picture TEXT NOT NULL DEFAULT '',
     created_at BIGINT NOT NULL,
     updated_at BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS linked_accounts (
     owner_sub TEXT NOT NULL,
     sub TEXT NOT NULL,
     email TEXT NOT NULL DEFAULT '',
     name TEXT NOT NULL DEFAULT '',
     picture TEXT NOT NULL DEFAULT '',
     refresh_token_enc TEXT NOT NULL,
     created_at BIGINT NOT NULL,
     updated_at BIGINT NOT NULL,
     PRIMARY KEY (owner_sub, sub)
   )`,
  `CREATE TABLE IF NOT EXISTS calendar_visibility (
     owner_sub TEXT NOT NULL,
     calendar_id TEXT NOT NULL,
     visible INTEGER NOT NULL,
     updated_at BIGINT NOT NULL,
     PRIMARY KEY (owner_sub, calendar_id)
   )`
];

export const MAX_LINKED_ACCOUNTS = 10;
export const MAX_VISIBILITY_ENTRIES = 500;

const str = v => (typeof v === 'string' ? v : '');

// adapter: { run(sql, params) -> Promise<void>, all(sql, params) -> Promise<rows[]>, close() }
function createSqlStore(adapter, { kind }) {
  let ready = null;
  const init = () => {
    ready ||= (async () => {
      for (const sql of SCHEMA) await adapter.run(sql, []);
    })().catch(err => {
      ready = null; // retry on the next request instead of caching a failed init
      throw err;
    });
    return ready;
  };
  const run = async (sql, params) => { await init(); return adapter.run(sql, params); };
  const all = async (sql, params) => { await init(); return adapter.all(sql, params); };

  return {
    kind,
    init,

    async upsertPrimary({ sub, email, name, picture }, now = Date.now()) {
      await run(
        `INSERT INTO app_accounts (sub, email, name, picture, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (sub) DO UPDATE SET email = excluded.email, name = excluded.name, picture = excluded.picture,
           updated_at = excluded.updated_at`,
        [String(sub), str(email), str(name), str(picture), now, now]
      );
    },

    // Public profile fields only, oldest link first
    async listLinked(ownerSub) {
      const rows = await all(
        'SELECT sub, email, name, picture FROM linked_accounts WHERE owner_sub = ? ORDER BY created_at, sub',
        [String(ownerSub)]
      );
      return rows.map(r => ({ sub: String(r.sub), email: str(r.email), name: str(r.name), picture: str(r.picture) }));
    },

    async getLinked(ownerSub, sub) {
      const rows = await all(
        'SELECT sub, email, name, picture, refresh_token_enc FROM linked_accounts WHERE owner_sub = ? AND sub = ?',
        [String(ownerSub), String(sub)]
      );
      const r = rows[0];
      return r ? { sub: String(r.sub), email: str(r.email), name: str(r.name), picture: str(r.picture), refreshTokenEnc: str(r.refresh_token_enc) } : null;
    },

    async countLinked(ownerSub) {
      const rows = await all('SELECT COUNT(*) AS n FROM linked_accounts WHERE owner_sub = ?', [String(ownerSub)]);
      return Number(rows[0]?.n || 0);
    },

    // refreshTokenEnc is required: the route decides whether to keep the stored one
    async upsertLinked(ownerSub, { sub, email, name, picture }, refreshTokenEnc, now = Date.now()) {
      await run(
        `INSERT INTO linked_accounts (owner_sub, sub, email, name, picture, refresh_token_enc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner_sub, sub) DO UPDATE SET email = excluded.email, name = excluded.name,
           picture = excluded.picture, refresh_token_enc = excluded.refresh_token_enc, updated_at = excluded.updated_at`,
        [String(ownerSub), String(sub), str(email), str(name), str(picture), refreshTokenEnc, now, now]
      );
    },

    async updateLinkedToken(ownerSub, sub, refreshTokenEnc, now = Date.now()) {
      await run(
        'UPDATE linked_accounts SET refresh_token_enc = ?, updated_at = ? WHERE owner_sub = ? AND sub = ?',
        [refreshTokenEnc, now, String(ownerSub), String(sub)]
      );
    },

    async removeLinked(ownerSub, sub) {
      await run('DELETE FROM linked_accounts WHERE owner_sub = ? AND sub = ?', [String(ownerSub), String(sub)]);
    },

    async getVisibility(ownerSub) {
      const rows = await all('SELECT calendar_id, visible FROM calendar_visibility WHERE owner_sub = ?', [String(ownerSub)]);
      // fromEntries, not assignment: an id like "__proto__" must stay a plain key
      return Object.fromEntries(rows.map(r => [String(r.calendar_id), Number(r.visible) === 1]));
    },

    // false when the owner already has MAX_VISIBILITY_ENTRIES other calendars saved
    async setVisibility(ownerSub, calendarId, visible, now = Date.now()) {
      const existing = await all(
        'SELECT 1 AS x FROM calendar_visibility WHERE owner_sub = ? AND calendar_id = ?',
        [String(ownerSub), String(calendarId)]
      );
      if (!existing.length) {
        const rows = await all('SELECT COUNT(*) AS n FROM calendar_visibility WHERE owner_sub = ?', [String(ownerSub)]);
        if (Number(rows[0]?.n || 0) >= MAX_VISIBILITY_ENTRIES) return false;
      }
      await run(
        `INSERT INTO calendar_visibility (owner_sub, calendar_id, visible, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (owner_sub, calendar_id) DO UPDATE SET visible = excluded.visible, updated_at = excluded.updated_at`,
        [String(ownerSub), String(calendarId), visible ? 1 : 0, now]
      );
      return true;
    },

    // Read-only reachability check (health endpoint): no schema, no rows
    async ping() {
      await adapter.all('SELECT 1 AS ok', []);
      return true;
    },

    close: () => adapter.close?.()
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Adapters

export async function createSqliteStore(filename) {
  const { DatabaseSync } = await import('node:sqlite');
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
  const adapter = {
    run: async (sql, params) => { db.prepare(sql).run(...params); },
    all: async (sql, params) => db.prepare(sql).all(...params),
    close: () => db.close()
  };
  return createSqlStore(adapter, { kind: 'sqlite' });
}

// `?` -> `$1, $2, ...` (our SQL has no string literals containing ?)
export const toPgPlaceholders = sql => {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
};

// `query(text, values) -> { rows }`: a pg Pool, or a fake in tests
export function createPgStoreFromQuery(query, close) {
  const adapter = {
    run: async (sql, params) => { await query(toPgPlaceholders(sql), params); },
    all: async (sql, params) => (await query(toPgPlaceholders(sql), params)).rows,
    close
  };
  return createSqlStore(adapter, { kind: 'postgres' });
}

export async function createPgStore(connectionString) {
  const { default: pg } = await import('pg');
  // BIGINT columns come back as strings by default; our numbers (ms timestamps, counts) fit in a double
  pg.types.setTypeParser(20, v => Number(v));
  const pool = new pg.Pool({
    connectionString,
    max: 2, // serverless: each warm instance holds its own small pool
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    query_timeout: 5_000
  });
  pool.on('error', () => console.warn('Account store: idle Postgres connection error'));
  return createPgStoreFromQuery((text, values) => pool.query(text, values), () => pool.end());
}

// ---------------------------------------------------------------------------------------------------------------
// Which store this process uses

// Outside the served client directory and the project's synchronized OneDrive folder.
const userData = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
export const DEFAULT_SQLITE_PATH = path.join(userData, 'Calendar-AI', 'accounts.sqlite');

export const databaseUrl = () => process.env.DATABASE_URL || process.env.POSTGRES_URL || '';

export function storeBackend() {
  if (process.env.ACCOUNT_STORE === 'off') return 'none';
  // Under `node --test` nothing touches a real database unless a test injects a store with setAccountStore()
  if (process.env.NODE_TEST_CONTEXT) return 'none';
  if (databaseUrl()) return 'postgres';
  if (process.env.VERCEL) return 'none'; // no writable filesystem worth trusting on Vercel
  return 'sqlite';
}

let override; // undefined: resolve from env; null: no store; object: injected (tests)
let cached = null; // { key, promise }

export function setAccountStore(store) {
  override = store;
}

export function resetAccountStore() {
  override = undefined;
  const old = cached;
  cached = null;
  old?.promise.then(s => s?.close?.()).catch(() => {});
}

// Resolves to a store or null. Never throws: a missing driver or bad config means "no linking", not "no sign-in".
export function getAccountStore() {
  if (override !== undefined) return Promise.resolve(override);
  const backend = storeBackend();
  const key = `${backend}|${backend === 'postgres' ? databaseUrl() : process.env.ACCOUNTS_DB_PATH || ''}`;
  if (cached?.key === key) return cached.promise;
  const promise = (async () => {
    try {
      if (backend === 'postgres') return await createPgStore(databaseUrl());
      if (backend === 'sqlite') return await createSqliteStore(process.env.ACCOUNTS_DB_PATH || DEFAULT_SQLITE_PATH);
      return null;
    } catch (err) {
      console.warn(`Account store unavailable (${backend}: ${err?.code || err?.name || 'error'}); linking is off`);
      return null;
    }
  })();
  cached = { key, promise };
  return promise;
}
