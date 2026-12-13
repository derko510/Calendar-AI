// Google sign-in that lasts for months: the browser gets a one-time authorization code from Google
// (GIS code client, popup mode), this server swaps it for a refresh token, and keeps that refresh
// token only in an encrypted httpOnly cookie. The browser asks /refresh for a fresh 1-hour access
// token whenever it needs one. Never log tokens, codes or emails here.
import express from 'express';
import {
  COOKIE_NAME,
  clearedSessionCookie,
  decryptSession,
  encryptSession,
  parseCookies,
  sessionCookie
} from '../auth/session.js';
import { isEmailAllowed } from '../auth/requireUser.js';
import {
  MAX_LINKED_ACCOUNTS,
  decryptRefreshToken,
  encryptRefreshToken,
  getAccountStore
} from '../auth/accountStore.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CSRF_HEADER_VALUE = 'calendar-ai';
const TIMEOUT_MS = 10_000;

const config = () => ({
  clientId: process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '',
  clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  sessionSecret: process.env.SESSION_SECRET || ''
});

// Secure cookies everywhere except plain-http localhost (dev)
const isSecure = req => Boolean(process.env.VERCEL) || req.secure || req.get('x-forwarded-proto') === 'https';

const readSession = (req, secret) => decryptSession(parseCookies(req.get('cookie'))[COOKIE_NAME], secret);

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { ok: res.ok, status: res.status, data: data && typeof data === 'object' ? data : {} };
}

// The id_token came straight from Google's token endpoint over TLS, so decoding (not verifying) it is enough;
// still sanity-check issuer and audience.
function profileFromIdToken(idToken, clientId) {
  if (typeof idToken !== 'string') return null;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1] || '', 'base64url').toString('utf8'));
    if (!GOOGLE_ISSUERS.has(claims.iss) || claims.aud !== clientId || !claims.sub) return null;
    return { sub: String(claims.sub), email: claims.email || '', name: claims.name || '', picture: claims.picture || '' };
  } catch {
    return null;
  }
}

async function profileFromUserinfo(accessToken) {
  try {
    const res = await fetch(USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!res.ok) return null;
    const u = await res.json();
    if (!u?.sub) return null;
    return { sub: String(u.sub), email: u.email || '', name: u.name || '', picture: u.picture || '' };
  } catch {
    return null;
  }
}

const publicProfile = p => ({ email: p.email || '', name: p.name || '', picture: p.picture || '' });
const expiresAtFrom = expiresIn => Date.now() + (Number(expiresIn) > 0 ? Number(expiresIn) : 3600) * 1000;

// Errors from the account store are logged by code only (never the message: it can echo SQL values)
const storeErrorCode = err => String(err?.code || err?.name || 'error').slice(0, 40);

const primaryEntry = p => ({ id: String(p.sub || ''), ...publicProfile(p), primary: true });
const linkedEntry = a => ({ id: a.sub, email: a.email, name: a.name, picture: a.picture, primary: false });
const accountsList = (owner, linked) => [primaryEntry(owner), ...linked.map(linkedEntry)];

// The app account for this primary Google account: the linked accounts and saved calendar visibility.
// Never fails sign-in: with no store, or a store error, it is the primary account alone with linking off.
async function accountState(profile) {
  const fallback = { accounts: [primaryEntry(profile)], visibility: {}, linkingEnabled: false };
  if (!profile?.sub) return fallback;
  try {
    const store = await getAccountStore();
    if (!store) return fallback;
    await store.upsertPrimary(profile);
    const [linked, visibility] = await Promise.all([store.listLinked(profile.sub), store.getVisibility(profile.sub)]);
    return { accounts: accountsList(profile, linked), visibility, linkingEnabled: true };
  } catch (err) {
    console.warn(`Account store read failed (${storeErrorCode(err)}); signing in without linked accounts`);
    return fallback;
  }
}

const router = express.Router();

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  // CSRF: a custom header can't be sent cross-site without a CORS preflight, which our CORS policy refuses
  if (req.get('x-requested-with') !== CSRF_HEADER_VALUE) {
    return res.status(403).json({ error: 'forbidden' });
  }
  next();
});

router.use(express.json({ limit: '16kb' }));

const requireConfig = (req, res, next) => {
  const { clientId, clientSecret, sessionSecret } = config();
  if (!clientId || !clientSecret || sessionSecret.length < 32) {
    console.error('Auth is not configured: set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and SESSION_SECRET (32+ chars)');
    return res.status(503).json({ error: 'auth_not_configured' });
  }
  next();
};

// POST /api/auth/google { code } -> { accessToken, expiresAt, profile }
router.post('/google', requireConfig, async (req, res, next) => {
  try {
    const { clientId, clientSecret, sessionSecret } = config();
    const code = req.body?.code;
    if (typeof code !== 'string' || !code || code.length > 2048) {
      return res.status(400).json({ error: 'missing_code' });
    }

    const token = await postForm(TOKEN_URL, {
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: 'postmessage'
    });
    if (!token.ok || !token.data.access_token) {
      console.warn(`Google code exchange failed (${token.status} ${token.data.error || 'unknown'})`);
      const badCode = token.data.error === 'invalid_grant';
      return res.status(badCode ? 400 : 502).json({ error: badCode ? 'invalid_code' : 'google_error' });
    }

    const profile = profileFromIdToken(token.data.id_token, clientId) || await profileFromUserinfo(token.data.access_token);
    if (!profile) {
      return res.status(502).json({ error: 'profile_unavailable' });
    }

    // With PUBLIC_ACCESS=false only OWNER_EMAILS may sign in; otherwise anyone can (non-owners get the free Groq tier)
    if (!isEmailAllowed(profile.email)) {
      return res.status(403).json({ error: 'not_allowed' });
    }

    // Google only sends a refresh token the first time a user consents. On later sign-ins keep the
    // one already in this browser's cookie, as long as it belongs to the same Google account.
    let refreshToken = token.data.refresh_token;
    if (!refreshToken) {
      const existing = readSession(req, sessionSecret);
      if (existing && existing.sub === profile.sub) refreshToken = existing.refreshToken;
    }
    if (!refreshToken) {
      return res.status(409).json({ error: 'consent_required' });
    }

    const account = await accountState(profile);
    res.set('Set-Cookie', sessionCookie(encryptSession({ refreshToken, ...profile }, sessionSecret), { secure: isSecure(req) }));
    res.json({
      accessToken: token.data.access_token,
      expiresAt: expiresAtFrom(token.data.expires_in),
      scope: token.data.scope || '',
      profile: publicProfile(profile),
      ...account
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/refresh -> { accessToken, expiresAt, profile } | 401
router.post('/refresh', requireConfig, async (req, res, next) => {
  try {
    const { clientId, clientSecret, sessionSecret } = config();
    const secure = isSecure(req);
    const session = readSession(req, sessionSecret);
    if (!session) {
      res.set('Set-Cookie', clearedSessionCookie({ secure }));
      return res.status(401).json({ error: 'no_session' });
    }

    const token = await postForm(TOKEN_URL, {
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: session.refreshToken,
      grant_type: 'refresh_token'
    });
    if (!token.ok || !token.data.access_token) {
      const error = token.data.error || 'unknown';
      console.warn(`Google token refresh failed (${token.status} ${error})`);
      // invalid_grant: revoked, expired (7 days while the consent screen is in Testing), or password changed
      if (error === 'invalid_grant' || error === 'invalid_client' || error === 'unauthorized_client') {
        res.set('Set-Cookie', clearedSessionCookie({ secure }));
        return res.status(401).json({ error: 'session_expired' });
      }
      return res.status(502).json({ error: 'google_error' });
    }

    // Re-issue the cookie: slides the 180-day window and picks up a rotated refresh token if Google sent one
    // (encryptSession sets a new exp)
    const refreshToken = token.data.refresh_token || session.refreshToken;
    const account = await accountState(session);
    res.set('Set-Cookie', sessionCookie(encryptSession({ ...session, refreshToken }, sessionSecret), { secure }));
    res.json({
      accessToken: token.data.access_token,
      expiresAt: expiresAtFrom(token.data.expires_in),
      scope: token.data.scope || '',
      profile: publicProfile(session),
      ...account
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/logout -> revoke at Google (best effort) and clear the cookie.
// Only the primary's token is revoked; linked accounts and calendar visibility stay saved for the next sign-in.
router.post('/logout', async (req, res) => {
  const session = readSession(req, config().sessionSecret);
  if (session) {
    try {
      const result = await postForm(REVOKE_URL, { token: session.refreshToken });
      if (!result.ok) console.warn(`Google token revoke failed (${result.status})`);
    } catch {
      console.warn('Google token revoke failed (network)');
    }
  }
  res.set('Set-Cookie', clearedSessionCookie({ secure: isSecure(req) }));
  res.json({ ok: true });
});

// --- Linked Google accounts --------------------------------------------------------------------------------------
// Every route below needs: the CSRF header (router-wide), a valid session cookie for an allowed primary account, and
// body.ownerId equal to that session's Google sub. All store queries are scoped by that owner sub.

const MAX_ID_LENGTH = 512;
const isId = v => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH;
const unavailable = res => res.status(503).json({ error: 'linking_unavailable', linkingEnabled: false });

async function requireOwner(req, res, next) {
  try {
    const session = readSession(req, config().sessionSecret);
    if (!session || !session.sub) return res.status(401).json({ error: 'no_session' });
    if (!isEmailAllowed(session.email)) return res.status(403).json({ error: 'not_allowed' });
    if (typeof req.body?.ownerId !== 'string' || req.body.ownerId !== String(session.sub)) {
      return res.status(403).json({ error: 'owner_mismatch' });
    }
    const store = await getAccountStore();
    if (!store) return unavailable(res);
    req.owner = { sub: String(session.sub), email: session.email || '', name: session.name || '', picture: session.picture || '' };
    req.accountStore = store;
    next();
  } catch (err) {
    next(err);
  }
}

// Wraps a handler so store failures become a 503 with an error code in the log, never a stack trace
const withStore = handler => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    console.warn(`Account store request failed (${storeErrorCode(err)})`);
    if (!res.headersSent) unavailable(res);
  }
};

const listAccounts = async (store, owner) => accountsList(owner, await store.listLinked(owner.sub));

// POST /api/auth/link { code, ownerId } -> { accounts }
router.post('/link', requireConfig, requireOwner, withStore(async (req, res) => {
  const { clientId, clientSecret, sessionSecret } = config();
  const { owner, accountStore: store } = req;
  const code = req.body?.code;
  if (typeof code !== 'string' || !code || code.length > 2048) {
    return res.status(400).json({ error: 'missing_code' });
  }

  const token = await postForm(TOKEN_URL, {
    client_id: clientId,
    client_secret: clientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: 'postmessage'
  });
  if (!token.ok || !token.data.access_token) {
    console.warn(`Google code exchange for a linked account failed (${token.status} ${token.data.error || 'unknown'})`);
    const badCode = token.data.error === 'invalid_grant';
    return res.status(badCode ? 400 : 502).json({ error: badCode ? 'invalid_code' : 'google_error' });
  }

  const profile = profileFromIdToken(token.data.id_token, clientId) || await profileFromUserinfo(token.data.access_token);
  if (!profile) return res.status(502).json({ error: 'profile_unavailable' });
  if (req.body.expectedAccountId && req.body.expectedAccountId !== profile.sub) {
    return res.status(409).json({ error: 'wrong_account' });
  }
  if (profile.sub === owner.sub) return res.status(400).json({ error: 'cannot_link_self' });

  const existing = await store.getLinked(owner.sub, profile.sub);
  if (!existing && await store.countLinked(owner.sub) >= MAX_LINKED_ACCOUNTS) {
    return res.status(400).json({ error: 'too_many_accounts' });
  }

  // Google sends a refresh token only on first consent: keep the saved one if this account is already linked
  const keys = { secret: sessionSecret, ownerSub: owner.sub, accountSub: profile.sub };
  let refreshTokenEnc = token.data.refresh_token ? encryptRefreshToken(token.data.refresh_token, keys) : null;
  if (!refreshTokenEnc && existing && decryptRefreshToken(existing.refreshTokenEnc, keys)) {
    refreshTokenEnc = existing.refreshTokenEnc;
  }
  if (!refreshTokenEnc) return res.status(409).json({ error: 'consent_required' });

  await store.upsertPrimary(owner);
  await store.upsertLinked(owner.sub, profile, refreshTokenEnc);
  res.json({ accounts: await listAccounts(store, owner) });
}));

// POST /api/auth/unlink { accountId, ownerId } -> { accounts }
// Deletes the saved link only. It does not revoke at Google: revocation is per Google account and OAuth client,
// so it would also sign that account out wherever it is used as a primary, and break other owners' links to it.
router.post('/unlink', requireConfig, requireOwner, withStore(async (req, res) => {
  const { owner, accountStore: store } = req;
  const accountId = req.body?.accountId;
  if (!isId(accountId)) return res.status(400).json({ error: 'missing_account' });
  if (accountId === owner.sub) return res.status(400).json({ error: 'cannot_unlink_primary' });
  if (!await store.getLinked(owner.sub, accountId)) return res.status(404).json({ error: 'not_found' });
  await store.removeLinked(owner.sub, accountId);
  res.json({ accounts: await listAccounts(store, owner) });
}));

// POST /api/auth/token { accountId, ownerId } -> { accessToken, expiresAt } for a LINKED account
// (the primary uses /refresh). 409 reconsent_required: the saved token no longer works, link the account again.
router.post('/token', requireConfig, requireOwner, withStore(async (req, res) => {
  const { clientId, clientSecret, sessionSecret } = config();
  const { owner, accountStore: store } = req;
  const accountId = req.body?.accountId;
  if (!isId(accountId)) return res.status(400).json({ error: 'missing_account' });
  if (accountId === owner.sub) return res.status(400).json({ error: 'use_refresh_for_primary' });

  const linked = await store.getLinked(owner.sub, accountId);
  if (!linked) return res.status(404).json({ error: 'not_found' });
  const keys = { secret: sessionSecret, ownerSub: owner.sub, accountSub: linked.sub };
  const refreshToken = decryptRefreshToken(linked.refreshTokenEnc, keys);
  if (!refreshToken) return res.status(409).json({ error: 'reconsent_required' }); // e.g. SESSION_SECRET rotated

  const token = await postForm(TOKEN_URL, {
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });
  if (!token.ok || !token.data.access_token) {
    const error = token.data.error || 'unknown';
    console.warn(`Google token refresh for a linked account failed (${token.status} ${error})`);
    if (error === 'invalid_grant' || error === 'invalid_client' || error === 'unauthorized_client') {
      return res.status(409).json({ error: 'reconsent_required' });
    }
    return res.status(502).json({ error: 'google_error' });
  }

  if (token.data.refresh_token && token.data.refresh_token !== refreshToken) {
    try {
      await store.updateLinkedToken(owner.sub, linked.sub, encryptRefreshToken(token.data.refresh_token, keys));
    } catch (err) {
      console.warn(`Saving a rotated linked token failed (${storeErrorCode(err)})`);
    }
  }
  res.json({ accessToken: token.data.access_token, expiresAt: expiresAtFrom(token.data.expires_in) });
}));

// POST /api/auth/visibility { calendarId, visible, ownerId } -> { ok: true }
// calendarId is the app's composite calendar id, treated as an opaque string
router.post('/visibility', requireConfig, requireOwner, withStore(async (req, res) => {
  const { owner, accountStore: store } = req;
  const { calendarId, visible } = req.body || {};
  if (!isId(calendarId)) return res.status(400).json({ error: 'missing_calendar' });
  if (typeof visible !== 'boolean') return res.status(400).json({ error: 'visible_must_be_boolean' });
  await store.upsertPrimary(owner);
  if (!await store.setVisibility(owner.sub, calendarId, visible)) {
    return res.status(400).json({ error: 'too_many_calendars' });
  }
  res.json({ ok: true });
}));

export default router;
