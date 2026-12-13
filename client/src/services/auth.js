// Browser side of the long-lived Google sign-in.
// The primary refresh token lives in an encrypted httpOnly cookie. Linked refresh tokens stay
// encrypted in the account store. This module keeps short-lived access tokens in memory and asks for
// new ones shortly before they expire.
//
// Several Google accounts can be connected. The one the user signed in with is the primary account;
// it owns the session (a failed primary refresh signs the user out). Linked (secondary) accounts each
// have their own in-memory token cache and refresh; a failure there only affects that account.
import { API_BASE_URL } from '../utils/apiBase';

const AUTH_URL = `${API_BASE_URL}/api/auth`;
const REFRESH_EARLY_MS = 2 * 60 * 1000;

// Non-secret profile ({ id, email, name, picture }) kept for "has this browser signed in before" and a
// fast first paint. It reuses the old 'googleAuth' key on purpose: the Dashboard's sign-out button
// still removes that key and reloads, so a live cookie with no profile here means "signed out".
const PROFILE_KEY = 'googleAuth';

let accessToken = null;
let expiresAt = 0;
let profile = null;
let refreshing = null;
const signedOutListeners = new Set();

// Multi-account state, as the server last reported it
let primaryId = null;        // Google `sub` of the primary account in THIS page; sent as ownerId
let accounts = [];           // [{ id, email, name, picture, primary }], primary first
let visibility = {};         // { [compositeCalendarId]: boolean }
let linkingEnabled = false;
// Bumped whenever the session in this page is replaced or cleared, so late responses are ignored
let epoch = 0;
// accountId -> { token, expiresAt, inflight, failed }
const secondary = new Map();

export class AuthError extends Error {
  constructor(code, status, accountId) {
    super(code);
    this.code = code;
    this.status = status;
    if (accountId) this.accountId = accountId;
  }
}

function readStoredProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return { available: true, profile: null };
    const parsed = JSON.parse(raw);
    // Legacy entries from the old implicit flow held an access token: drop them
    if (!parsed || typeof parsed !== 'object' || 'accessToken' in parsed) {
      localStorage.removeItem(PROFILE_KEY);
      return { available: true, profile: null };
    }
    return { available: true, profile: parsed };
  } catch {
    return { available: false, profile: null };
  }
}

function storeProfile(p) {
  try {
    if (p) {
      localStorage.setItem(PROFILE_KEY, JSON.stringify({
        ...(primaryId && { id: primaryId }),
        email: p.email || '',
        name: p.name || '',
        picture: p.picture || ''
      }));
    } else {
      localStorage.removeItem(PROFILE_KEY);
    }
  } catch {
    // storage unavailable (private mode etc.): nothing to cache
  }
}

async function post(path, body) {
  let res;
  try {
    res = await fetch(`${AUTH_URL}${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'calendar-ai' },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch {
    throw new AuthError('network_error', 0);
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) throw new AuthError(data.error || `http_${res.status}`, res.status);
  return data;
}

const str = (v) => (typeof v === 'string' ? v : '');

// Server account list -> clean array, primary first. An older server sends no list: treat the
// signed-in profile as the only account.
function normalizeAccounts(list, fallbackProfile) {
  if (!Array.isArray(list) || !list.length) {
    const id = str(fallbackProfile?.sub) || str(fallbackProfile?.id) || primaryId || 'self';
    return [{ id, email: str(fallbackProfile?.email), name: str(fallbackProfile?.name), picture: str(fallbackProfile?.picture), primary: true }];
  }
  const clean = list
    .filter(a => a && typeof a === 'object' && (typeof a.id === 'string' || typeof a.id === 'number') && String(a.id))
    .map(a => ({ id: String(a.id), email: str(a.email), name: str(a.name), picture: str(a.picture), primary: a.primary === true }));
  if (clean.length && !clean.some(a => a.primary)) clean[0].primary = true;
  return [...clean.filter(a => a.primary).slice(0, 1), ...clean.filter(a => !a.primary)]
    .map((a, i) => ({ ...a, primary: i === 0 }));
}

// Adopt a new account list. Secondary caches of accounts that are gone are dropped; a changed list
// also forgets cached "needs reconsent" failures so a relinked account is tried again.
function setAccounts(list) {
  const prevIds = accounts.map(a => a.id).join('\u0000');
  accounts = list;
  const ids = new Set(list.filter(a => !a.primary).map(a => a.id));
  for (const id of [...secondary.keys()]) {
    if (!ids.has(id)) secondary.delete(id);
  }
  if (prevIds !== list.map(a => a.id).join('\u0000')) {
    for (const entry of secondary.values()) entry.failed = null;
  }
}

function setVisibility(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return;
  const next = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'boolean') next[k] = val;
  }
  visibility = next;
}

function dropTokens() {
  accessToken = null;
  expiresAt = 0;
  secondary.clear();
  epoch += 1;
}

// Another tab (same cookie) signed in as a different Google account. This page must not start
// using that account's data: forget every token here and tell the app. The new session is left
// alone (no /logout, no profile wipe), because it belongs to the other tab.
function handleAccountSwitch() {
  dropTokens();
  primaryId = null;
  profile = null;
  accounts = [];
  visibility = {};
  linkingEnabled = false;
  notifySignedOut({ reason: 'account_switched' });
}

const isOwnerMismatch = (err) => err instanceof AuthError && (err.code === 'owner_mismatch' || err.code === 'account_switched');

function applyTokens(data, { allowSwitch = false } = {}) {
  const nextProfile = data.profile || profile;
  const nextAccounts = normalizeAccounts(data.accounts, nextProfile);
  const nextPrimary = nextAccounts[0]?.id || null;
  if (primaryId && nextPrimary && nextPrimary !== primaryId) {
    if (!allowSwitch) {
      handleAccountSwitch();
      throw new AuthError('account_switched', 409);
    }
    // An explicit sign-in as someone else in this page: start fresh
    dropTokens();
    visibility = {};
  }
  primaryId = nextPrimary;
  accessToken = data.accessToken;
  expiresAt = Number(data.expiresAt) || Date.now() + 3600 * 1000;
  profile = nextProfile;
  setAccounts(nextAccounts);
  if ('visibility' in data) setVisibility(data.visibility);
  if ('linkingEnabled' in data) linkingEnabled = data.linkingEnabled === true;
  storeProfile(profile);
  return credential();
}

function clearLocal() {
  dropTokens();
  primaryId = null;
  profile = null;
  accounts = [];
  visibility = {};
  linkingEnabled = false;
  storeProfile(null);
}

const copyAccounts = () => accounts.map(a => ({ ...a }));

function credential() {
  return {
    accessToken,
    expiresAt,
    email: profile?.email || '',
    name: profile?.name || '',
    picture: profile?.picture || '',
    accountId: primaryId,
    accounts: copyAccounts(),
    visibility: { ...visibility },
    linkingEnabled
  };
}

function notifySignedOut(detail) {
  for (const cb of signedOutListeners) {
    try { cb(detail); } catch { /* listener errors must not break auth */ }
  }
}

// One refresh at a time; concurrent callers share the same request
function refresh() {
  if (!refreshing) {
    // Only a session that was live in this page can "end". A first visit (no session yet) is not a sign-out.
    const wasSignedIn = Boolean(accessToken);
    const startEpoch = epoch;
    refreshing = post('/refresh')
      .then(data => {
        if (epoch !== startEpoch) throw new AuthError('account_switched', 409);
        return applyTokens(data);
      })
      .catch(err => {
        if (epoch === startEpoch && err instanceof AuthError && err.status === 401) {
          clearLocal();
          if (wasSignedIn) notifySignedOut({ reason: 'session_ended' });
        }
        throw err;
      })
      .finally(() => { refreshing = null; });
  }
  return refreshing;
}

// The primary id to send as ownerId; refreshes once if this page has no session yet
async function ownerId() {
  if (!primaryId) await refresh();
  if (!primaryId) throw new AuthError('no_session', 401);
  return primaryId;
}

// Run an owner-scoped call; a server "owner mismatch" means another tab switched accounts
async function ownerPost(path, body) {
  const owner = await ownerId();
  const startEpoch = epoch;
  try {
    const data = await post(path, { ...body, ownerId: owner });
    if (epoch !== startEpoch || primaryId !== owner) throw new AuthError('account_switched', 409);
    return data;
  } catch (err) {
    if (isOwnerMismatch(err) && primaryId === owner) handleAccountSwitch();
    throw err;
  }
}

// Another tab stored a different primary account in the shared profile key: stop using our tokens
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => {
    if (!primaryId || (e.key !== PROFILE_KEY && e.key !== null)) return;
    if (!e.newValue) {
      handleAccountSwitch();
      return;
    }
    try {
      const other = JSON.parse(e.newValue);
      if (other && typeof other.id === 'string' && other.id && other.id !== primaryId) handleAccountSwitch();
    } catch {
      // not ours to parse
    }
  });
}

// True when this browser has signed in before (used to skip the full consent screen)
export function hasSignedInBefore() {
  return Boolean(readStoredProfile().profile);
}

export function getCachedProfile() {
  return readStoredProfile().profile;
}

// On page load: returns the credential if the cookie session is still good, otherwise null
export async function restoreSession() {
  const stored = readStoredProfile();
  try {
    const cred = await refresh();
    if (stored.available && !stored.profile) {
      // Signed out elsewhere in the app (profile key removed) while the cookie lived on: finish the sign-out
      await signOut();
      return null;
    }
    return cred;
  } catch (err) {
    if (err instanceof AuthError && err.status === 401) return null;
    throw err;
  }
}

// After the Google popup returns an authorization code
export async function signIn(code) {
  return applyTokens(await post('/google', { code }), { allowSwitch: true });
}

// A valid access token for the secondary account `accountId`. Failures stay with that account:
// a 409 (Google needs the user to reconnect it) is remembered until the account list changes.
async function secondaryToken(accountId, force) {
  if (!accounts.some(a => a.id === accountId && !a.primary)) {
    throw new AuthError('unknown_account', 404, accountId);
  }
  let entry = secondary.get(accountId);
  if (!entry) {
    entry = { token: null, expiresAt: 0, inflight: null, failed: null };
    secondary.set(accountId, entry);
  }
  if (entry.failed) throw entry.failed;
  if (!force && entry.token && Date.now() < entry.expiresAt - REFRESH_EARLY_MS) return entry.token;
  if (!entry.inflight) {
    const startEpoch = epoch;
    entry.inflight = ownerPost('/token', { accountId })
      .then(data => {
        if (epoch !== startEpoch || secondary.get(accountId) !== entry) throw new AuthError('account_switched', 409, accountId);
        if (typeof data.accessToken !== 'string' || !data.accessToken) throw new AuthError('google_error', 502, accountId);
        entry.token = data.accessToken;
        entry.expiresAt = Number(data.expiresAt) || Date.now() + 3600 * 1000;
        return entry.token;
      })
      .catch(err => {
        const e = err instanceof AuthError ? err : new AuthError('token_error', 0);
        if (!e.accountId) e.accountId = accountId;
        entry.token = null;
        entry.expiresAt = 0;
        if (e.status === 409 && !isOwnerMismatch(e)) {
          e.code = 'reconsent_required';
          entry.failed = e;
        }
        throw e;
      })
      .finally(() => { entry.inflight = null; });
  }
  return entry.inflight;
}

// A valid access token, refreshed ~2 minutes before it expires. force: skip the cache (after a 401).
// accountId: a linked account's id; omitted (or the primary id) means the primary account.
export async function getAccessToken({ force = false, accountId } = {}) {
  if (accountId && accountId !== primaryId) {
    if (!primaryId) await ownerId();
    if (accountId !== primaryId) return secondaryToken(String(accountId), force);
  }
  if (!force && accessToken && Date.now() < expiresAt - REFRESH_EARLY_MS) return accessToken;
  const cred = await refresh();
  return cred.accessToken;
}

/** Connected accounts, primary first: [{ id, email, name, picture, primary }]. */
export function getAccounts() {
  return copyAccounts();
}

export function getPrimaryAccountId() {
  return primaryId;
}

/** Saved calendar visibility: { [compositeCalendarId]: boolean }. */
export function getVisibility() {
  return { ...visibility };
}

export function isLinkingEnabled() {
  return linkingEnabled;
}

/** Ids of linked accounts whose token is known to need the user to reconnect them. */
export function getReconsentAccounts() {
  return [...secondary.entries()].filter(([, e]) => e.failed).map(([id]) => id);
}

/** Link another Google account from a popup authorization code. Returns the new account list. */
export async function linkAccount(code, expectedAccountId) {
  const data = await ownerPost('/link', { code, expectedAccountId });
  setAccounts(normalizeAccounts(data.accounts, profile));
  // Relinking an account that needed reconsent: try it again
  for (const entry of secondary.values()) entry.failed = null;
  if ('visibility' in data) setVisibility(data.visibility);
  return copyAccounts();
}

/** Disconnect a linked account. Returns the new account list. */
export async function unlinkAccount(accountId) {
  const id = String(accountId);
  const data = await ownerPost('/unlink', { accountId: id });
  secondary.delete(id);
  setAccounts(normalizeAccounts(data.accounts, profile));
  if ('visibility' in data) setVisibility(data.visibility);
  return copyAccounts();
}

/** Remember whether a calendar (composite id) is shown. Optimistic; reverts if the server refuses. */
export async function saveVisibility(calendarId, visible) {
  const key = String(calendarId);
  const had = Object.prototype.hasOwnProperty.call(visibility, key);
  const previous = visibility[key];
  visibility = { ...visibility, [key]: !!visible };
  const startEpoch = epoch;
  try {
    const data = await ownerPost('/visibility', { calendarId: key, visible: !!visible });
    if (data && 'visibility' in data) setVisibility(data.visibility);
    return { ...visibility };
  } catch (err) {
    if (epoch === startEpoch) {
      const next = { ...visibility };
      if (had) next[key] = previous;
      else delete next[key];
      visibility = next;
    }
    throw err;
  }
}

export async function signOut() {
  clearLocal();
  try {
    await post('/logout');
  } catch {
    // best effort: the cookie is httpOnly, so only the server can clear it
  }
}

// Called when the session ends on its own (refresh token revoked or expired), or when another tab
// switched this browser's session to a different Google account. The callback gets
// { reason: 'session_ended' | 'account_switched' }.
export function onSignedOut(cb) {
  signedOutListeners.add(cb);
  return () => signedOutListeners.delete(cb);
}
