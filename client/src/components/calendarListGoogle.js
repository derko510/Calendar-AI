// Google Identity Services popup used by the Calendars dialog to link (or reconnect) another
// Google account. Same scopes as the sign-in page; always shows the consent screen so Google hands
// out a refresh token, and the account chooser so the user can pick a different account.
// GoogleAuthProvider (@react-oauth/google) normally loads the GIS script; this falls back to loading
// it itself. Nothing here logs codes, tokens or emails.

// Keep in step with SCOPES in pages/SignIn.jsx
export const LINK_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly'
].join(' ');

const CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly'
];

const GIS_SRC = 'https://accounts.google.com/gsi/client';
let loading = null;

export const googleClientId = () => {
  const id = import.meta.env.VITE_GOOGLE_CLIENT_ID;
  return id && id !== 'your-google-client-id' ? id : '';
};

export const isGisReady = () => Boolean(window.google?.accounts?.oauth2);

// Resolves once window.google.accounts.oauth2 exists (rejects if the script cannot load)
export function ensureGis() {
  if (isGisReady()) return Promise.resolve();
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const done = () => (isGisReady() ? resolve() : reject(new Error('gis_unavailable')));
    let script = document.querySelector(`script[src="${GIS_SRC}"]`);
    if (!script) {
      script = document.createElement('script');
      script.src = GIS_SRC;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
    script.addEventListener('load', done, { once: true });
    script.addEventListener('error', () => reject(new Error('gis_unavailable')), { once: true });
    // The tag may already have finished loading before we attached listeners
    setTimeout(() => { if (isGisReady()) resolve(); }, 0);
  }).catch(err => {
    loading = null;
    throw err;
  });
  return loading;
}

/**
 * Opens the Google popup. Must be called synchronously inside a click handler (pop-up blockers),
 * so callers should wait for ensureGis() before enabling the button.
 * Resolves with the authorization code; rejects with an Error whose message is one of:
 * 'cancelled', 'popup_blocked', 'scopes_missing', 'gis_unavailable', 'not_configured', or Google's error code.
 */
export function requestGoogleCode({ hint } = {}) {
  return new Promise((resolve, reject) => {
    const clientId = googleClientId();
    if (!clientId) { reject(new Error('not_configured')); return; }
    const oauth2 = window.google?.accounts?.oauth2;
    if (!oauth2) { reject(new Error('gis_unavailable')); return; }

    const client = oauth2.initCodeClient({
      client_id: clientId,
      scope: LINK_SCOPES,
      ux_mode: 'popup',
      prompt: 'consent select_account',
      select_account: true,
      ...(hint ? { login_hint: hint } : {}),
      callback: (response) => {
        if (response?.error) {
          reject(new Error(response.error === 'access_denied' ? 'cancelled' : String(response.error)));
          return;
        }
        if (!response?.code) { reject(new Error('no_code')); return; }
        if (oauth2.hasGrantedAllScopes && !oauth2.hasGrantedAllScopes(response, ...CALENDAR_SCOPES)) {
          reject(new Error('scopes_missing'));
          return;
        }
        resolve(response.code);
      },
      error_callback: (err) => {
        reject(new Error(err?.type === 'popup_closed' ? 'cancelled' : 'popup_blocked'));
      }
    });
    client.requestCode();
  });
}

// Plain-language message for a failed link / reconnect / remove. Returns '' for a silent cancel.
export function linkErrorMessage(err) {
  const code = err?.code || err?.message || '';
  switch (code) {
    case 'cancelled': return '';
    case 'popup_blocked': return 'The Google window could not open. Allow pop-ups for this site and try again.';
    case 'scopes_missing': return 'Calendar access is needed. Try again and tick both calendar boxes.';
    case 'gis_unavailable': return 'Google sign-in did not load. Check your connection and reload the page.';
    case 'linking_unavailable':
    case 'not_configured':
    case 'auth_not_configured': return 'Linking accounts is not set up on this server.';
    case 'consent_required': return 'Google needs you to approve calendar access again. Try once more.';
    case 'not_allowed': return 'That Google account is not allowed to use this app.';
    case 'already_linked': return 'That account is already connected.';
    case 'wrong_account': return 'Choose the same Google account to reconnect it.';
    case 'cannot_link_self':
    case 'same_account':
    case 'primary_account': return 'That is the account you are signed in with. Pick a different one.';
    case 'too_many_accounts':
    case 'account_limit': return 'You have connected the most accounts allowed. Remove one first.';
    default: return 'Something went wrong talking to Google. Try again.';
  }
}
