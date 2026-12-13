import { getAccessToken, getAccounts, getPrimaryAccountId } from './auth';
import { dedupeAcrossCalendars, isDefaultVisible } from '../utils/calendarData';
import { compositeCalendarId, compositeEventId, googleEventIdFor, parseCalendarId } from './calendarIds';

const API = 'https://www.googleapis.com/calendar/v3';
const WRITABLE_ROLES = new Set(['owner', 'writer']);

// Fields this app adds to an event; never sent back to Google
const APP_EVENT_FIELDS = ['googleEventId', 'accountId', 'accountEmail', 'calendarId', 'calendarName', 'calendarColor', 'calendarPrimary', 'isWritable'];

const query = (params = {}) => {
  const s = Object.entries(params)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
  return s ? `?${s}` : '';
};

/** An HTTP error from Google with a readable message: "<Google's reason> (HTTP 400)". */
export class GoogleApiError extends Error {
  constructor(status, data, statusText) {
    const g = data && typeof data === 'object' ? data.error : null;
    const reason = (g && (g.message || g.errors?.[0]?.message)) || (typeof data === 'string' && data.trim().slice(0, 200)) || statusText || 'Request failed';
    super(`${reason} (HTTP ${status})`);
    this.name = 'GoogleApiError';
    this.status = status;
    this.reason = g?.errors?.[0]?.reason || g?.status || null;
    this.response = { status, data }; // same shape callers used with axios
  }
}

// 403 because the token lacks calendar.readonly (older sign-ins only granted calendar.events)
const isInsufficientScope = (err) =>
  err?.status === 403 && /insufficient|scope/i.test(`${err.message} ${JSON.stringify(err.response?.data || '')}`);

const sendUpdatesParam = (options) =>
  (options?.sendUpdates === 'all' || options?.sendUpdates === 'none' || options?.sendUpdates === 'externalOnly') ? options.sendUpdates : undefined;

/** Calendar list entry of one account → the fields the app uses. `id` is unique across accounts. */
const normalizeCalendar = (cal, account) => ({
  id: compositeCalendarId(account.id, cal.id),
  googleCalendarId: cal.id,
  accountId: account.id,
  accountEmail: account.email || '',
  accountPrimary: !!account.primary,
  summary: cal.summaryOverride || cal.summary || (cal.primary ? 'Primary calendar' : cal.id),
  backgroundColor: cal.backgroundColor || null,
  accessRole: cal.accessRole || 'reader',
  writable: WRITABLE_ROLES.has(cal.accessRole),
  primary: !!cal.primary, // this account's own primary calendar
  selected: !!cal.selected,
  limited: !!cal.limited
});

class GoogleCalendarService {
  constructor() {
    this.calendars = new Map();       // composite calendar id -> normalized calendar (last listCalendars)
    this.accountFailures = new Set(); // linked account ids that failed in the last load
  }

  // Kept for older callers: tokens now come from services/auth.js on every request
  setAccessToken(_token) {}

  /** Ids of connected accounts that could not be loaded (token or Google error), for a partial-failure notice. */
  getAccountFailures() {
    return [...this.accountFailures];
  }

  async accounts() {
    let list = getAccounts();
    if (!list.length) {
      await getAccessToken(); // restores the session and the account list
      list = getAccounts();
    }
    return list;
  }

  primaryAccountId() {
    return getPrimaryAccountId() || getAccounts()[0]?.id || null;
  }

  /**
   * Composite or raw calendar id → { calendarId (composite), accountId, googleCalendarId }.
   * A raw id (from an older caller, or the 'primary' alias) belongs to the primary account.
   */
  route(calendarId = 'primary') {
    const known = new Set(getAccounts().map(a => a.id));
    const parsed = parseCalendarId(calendarId, known);
    if (parsed.accountId) {
      return { calendarId: String(calendarId), accountId: parsed.accountId, googleCalendarId: parsed.googleCalendarId };
    }
    // A composite id of an account that is no longer connected must not fall through to the primary account
    const stale = parseCalendarId(calendarId, null);
    if (stale.accountId && /^\d+$/.test(stale.accountId)) {
      const err = new Error('That calendar belongs to a Google account that is no longer connected');
      err.accountId = stale.accountId;
      throw err;
    }
    const accountId = this.primaryAccountId();
    if (!accountId) throw new Error('Not signed in to Google Calendar');
    if (parsed.googleCalendarId === 'primary') {
      // Use the listed id of the primary calendar so event ids match the ones loaded from the list
      const listed = [...this.calendars.values()].find(c => c.accountId === accountId && c.primary);
      if (listed) return { calendarId: listed.id, accountId, googleCalendarId: listed.googleCalendarId };
    }
    return { calendarId: compositeCalendarId(accountId, parsed.googleCalendarId), accountId, googleCalendarId: parsed.googleCalendarId };
  }

  // Google event → the app's event: unique id, the Google id kept, and what the UI needs about its calendar
  tag(event, target) {
    if (!event || typeof event !== 'object') return event;
    const cal = this.calendars.get(target.calendarId);
    const account = getAccounts().find(a => a.id === target.accountId);
    const googleEventId = event.id;
    return {
      ...event,
      ...(googleEventId && { id: compositeEventId(target.calendarId, googleEventId), googleEventId }),
      calendarId: target.calendarId,
      accountId: target.accountId,
      accountEmail: cal?.accountEmail || account?.email || '',
      ...(cal && {
        calendarName: cal.summary,
        calendarColor: cal.backgroundColor,
        calendarPrimary: cal.primary,
        isWritable: cal.writable
      })
    };
  }

  // The Google id of `eventId` on the routed calendar; refuses an id from another calendar
  googleEventId(target, eventId) {
    const id = googleEventIdFor(target.calendarId, eventId);
    if (!id) throw new Error('That event does not belong to the chosen calendar');
    return id;
  }

  // Strip app-only fields and restore the Google id before a body goes to Google
  toGoogleBody(body, googleEventId) {
    if (!body || typeof body !== 'object') return body;
    const out = { ...body };
    for (const k of APP_EVENT_FIELDS) delete out[k];
    if ('id' in out) {
      if (googleEventId) out.id = googleEventId;
      else if (typeof out.id === 'string' && out.id.includes('~')) delete out.id;
    }
    return out;
  }

  // Every Calendar API call goes through here: the account's fresh token each time, one retry after a
  // forced refresh on 401. Tokens are never logged.
  async request({ accountId, method = 'GET', path, params, body }) {
    const send = async (token) => {
      let res;
      try {
        res = await fetch(`${API}${path}${query(params)}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body !== undefined && { 'Content-Type': 'application/json' })
          },
          body: body !== undefined ? JSON.stringify(body) : undefined
        });
      } catch (err) {
        throw new Error(`Couldn’t reach Google Calendar — check your connection (${err?.message || 'network error'})`);
      }
      const text = await res.text();
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = text; }
      }
      if (!res.ok) throw new GoogleApiError(res.status, data, res.statusText);
      return data;
    };
    const tokenFor = (force) => getAccessToken({ force, ...(accountId && { accountId }) });
    try {
      return await send(await tokenFor(false));
    } catch (error) {
      if (error?.status !== 401 || error?.name !== 'GoogleApiError') throw error;
      return send(await tokenFor(true));
    }
  }

  async listAccountCalendars(account) {
    try {
      const items = [];
      let pageToken;
      do {
        const data = await this.request({ accountId: account.id, path: '/users/me/calendarList', params: { maxResults: 250, pageToken } });
        items.push(...(data?.items || []));
        pageToken = data?.nextPageToken;
      } while (pageToken);
      return items.filter(c => !c.deleted).map(c => normalizeCalendar(c, account));
    } catch (error) {
      if (isInsufficientScope(error)) {
        return [normalizeCalendar({ id: 'primary', summary: 'Primary calendar', accessRole: 'owner', primary: true, selected: true, limited: true }, account)];
      }
      throw error;
    }
  }

  /**
   * Calendars of every connected account, flat, the primary account's first. Each has a unique
   * composite `id`, its `googleCalendarId`, `accountId`, `accountEmail`, and `primary` for each
   * account's own primary calendar. A failure of the primary account throws (so a refresh can't
   * silently drop calendars); a linked account that fails is left out and reported by getAccountFailures().
   */
  async listCalendars() {
    const accounts = await this.accounts();
    const results = await Promise.allSettled(accounts.map(a => this.listAccountCalendars(a)));
    const failures = new Set();
    const calendars = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') calendars.push(...r.value);
      else if (accounts[i].primary) throw r.reason;
      else failures.add(accounts[i].id);
    });
    this.accountFailures = failures;
    this.calendars = new Map(calendars.map(c => [c.id, c]));
    return calendars;
  }

  // Kept for older callers
  async getCalendarList() {
    return this.listCalendars();
  }

  // Follows nextPageToken until the window is fully loaded (or maxResults is reached),
  // so a busy calendar isn't silently cut off at Google's per-page limit
  async getEvents(calendarId = 'primary', timeMin = null, timeMax = null, maxResults = 5000) {
    const target = this.route(calendarId);
    const items = [];
    let pageToken;
    do {
      const data = await this.request({
        accountId: target.accountId,
        path: `/calendars/${encodeURIComponent(target.googleCalendarId)}/events`,
        params: {
          timeMin: timeMin || new Date().toISOString(),
          timeMax,
          maxResults: Math.min(2500, maxResults - items.length),
          singleEvents: true,
          orderBy: 'startTime',
          pageToken
        }
      });
      items.push(...(data?.items || []));
      pageToken = data?.nextPageToken;
    } while (pageToken && items.length < maxResults);
    return items.map(e => this.tag(e, target));
  }

  /**
   * Events of several calendars in [timeMin, timeMax).
   * Returns { events, failed: [{ calendar, error }] } when at least one calendar loaded;
   * throws when every calendar failed. A linked account whose token fails is added to getAccountFailures().
   */
  async getEventsForCalendars(calendars, timeMin, timeMax, maxResults = 5000) {
    if (!calendars.length) return { events: [], failed: [] };
    const results = await Promise.allSettled(
      calendars.map(cal => this.getEvents(cal.id, timeMin, timeMax, maxResults))
    );
    const events = [];
    const failed = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        events.push(...r.value);
      } else {
        failed.push({ calendar: calendars[i], error: r.reason });
        const accountId = r.reason?.accountId;
        if (accountId && accountId !== this.primaryAccountId()) this.accountFailures.add(accountId);
      }
    });
    if (failed.length === calendars.length) throw failed[0].error;
    return { events, failed };
  }

  // Kept for older callers: visible calendars, de-duplicated. Throws instead of returning [] on failure.
  async getAllCalendarEvents(timeMin = null, timeMax = null, maxResults = 5000) {
    const calendars = (await this.listCalendars()).filter(isDefaultVisible);
    const { events } = await this.getEventsForCalendars(calendars, timeMin, timeMax, maxResults);
    return dedupeAcrossCalendars(events);
  }

  async createEvent(calendarId = 'primary', eventData, options = {}) {
    const target = this.route(calendarId);
    const created = await this.request({
      accountId: target.accountId,
      method: 'POST',
      path: `/calendars/${encodeURIComponent(target.googleCalendarId)}/events`,
      params: { sendUpdates: sendUpdatesParam(options) },
      body: this.toGoogleBody(eventData)
    });
    return this.tag(created, target);
  }

  async updateEvent(calendarId = 'primary', eventId, eventData, options = {}) {
    const target = this.route(calendarId);
    const googleId = this.googleEventId(target, eventId);
    const updated = await this.request({
      accountId: target.accountId,
      method: 'PUT',
      path: `/calendars/${encodeURIComponent(target.googleCalendarId)}/events/${encodeURIComponent(googleId)}`,
      params: { sendUpdates: sendUpdatesParam(options) },
      body: this.toGoogleBody(eventData, googleId)
    });
    return this.tag(updated, target);
  }

  // PATCH sends only the changed fields, so an edit can't overwrite changes made elsewhere to other fields.
  // Nested objects are merged by Google: send null to clear a field (see utils/eventForm.js).
  async patchEvent(calendarId = 'primary', eventId, changes, options = {}) {
    const target = this.route(calendarId);
    const googleId = this.googleEventId(target, eventId);
    const updated = await this.request({
      accountId: target.accountId,
      method: 'PATCH',
      path: `/calendars/${encodeURIComponent(target.googleCalendarId)}/events/${encodeURIComponent(googleId)}`,
      params: { sendUpdates: sendUpdatesParam(options) },
      body: this.toGoogleBody(changes, googleId)
    });
    return this.tag(updated, target);
  }

  // RSVP: the full attendees list with only the signed-in guest's answer changed. No sendUpdates, so nobody is emailed.
  async respondToEvent(calendarId = 'primary', eventId, attendees) {
    return this.patchEvent(calendarId, eventId, { attendees });
  }

  async deleteEvent(calendarId = 'primary', eventId, options = {}) {
    const target = this.route(calendarId);
    const googleId = this.googleEventId(target, eventId);
    try {
      await this.request({
        accountId: target.accountId,
        method: 'DELETE',
        path: `/calendars/${encodeURIComponent(target.googleCalendarId)}/events/${encodeURIComponent(googleId)}`,
        params: { sendUpdates: sendUpdatesParam(options) }
      });
    } catch (error) {
      if (error?.status !== 410) throw error; // 410 Gone: already deleted, which is what we wanted
    }
    return true;
  }
}

export default new GoogleCalendarService();
