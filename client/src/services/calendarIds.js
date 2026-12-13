// Ids that stay unique when several Google accounts are loaded at once.
// Pure functions (no browser or Vite APIs) so they can be unit tested in node.
//
// Calendar ids: `${accountId}:${googleCalendarId}`. The account id is the Google `sub` (digits),
// so the first ':' always splits it, whatever the calendar id contains. Two accounts that both
// subscribe to the same calendar (holidays, a shared team calendar) get two distinct ids.
//
// Event ids: `${calendarTag}~${googleEventId}`, where calendarTag is a short hash of the composite
// calendar id. Google event ids never contain '~'. The id stays well under the assistant's 256-char
// limit; an unusually long Google id is replaced by a hash and reversed through a lookup table.

const CAL_SEP = ':';
const EVENT_SEP = '~';
const MAX_EVENT_ID = 200;

// Two 32-bit FNV-1a passes with different seeds → ~13 base36 chars. Collisions only matter between
// one user's own calendars, so this is plenty.
function fnv1a(str, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function shortHash(str) {
  const s = String(str);
  return fnv1a(s, 0x811c9dc5).toString(36).padStart(7, '0') + fnv1a(s, 0x050c5d1f).toString(36).padStart(7, '0');
}

export function compositeCalendarId(accountId, googleCalendarId) {
  return `${accountId}${CAL_SEP}${googleCalendarId}`;
}

/**
 * Split a composite calendar id. Only a prefix that names a known account counts, so a raw Google
 * id ('primary', 'x@group.calendar.google.com') is returned as { accountId: null, googleCalendarId }.
 */
export function parseCalendarId(calendarId, knownAccountIds) {
  const id = String(calendarId ?? '');
  const i = id.indexOf(CAL_SEP);
  if (i > 0) {
    const accountId = id.slice(0, i);
    if (!knownAccountIds || knownAccountIds.has(accountId)) {
      return { accountId, googleCalendarId: id.slice(i + 1) };
    }
  }
  return { accountId: null, googleCalendarId: id };
}

const calendarTag = (compositeCalId) => shortHash(compositeCalId);

// Composite event id → { googleEventId } for ids that had to be hashed
const longIds = new Map();

export function compositeEventId(compositeCalId, googleEventId) {
  const tag = calendarTag(compositeCalId);
  const raw = String(googleEventId);
  const plain = `${tag}${EVENT_SEP}${raw}`;
  if (plain.length <= MAX_EVENT_ID) return plain;
  const hashed = `${tag}${EVENT_SEP}#${shortHash(raw)}`;
  longIds.set(hashed, raw);
  return hashed;
}

/**
 * The Google event id behind `eventId` on `compositeCalId`. A raw Google id (from an older caller)
 * passes through unchanged. Returns null for a composite id that belongs to another calendar or a
 * hashed id this page never produced, so a mismatched pair can never reach Google.
 */
export function googleEventIdFor(compositeCalId, eventId) {
  const id = String(eventId ?? '');
  const sep = id.indexOf(EVENT_SEP);
  if (sep < 0) return id || null;
  if (id.slice(0, sep) !== calendarTag(compositeCalId)) return null;
  const rest = id.slice(sep + 1);
  if (rest.startsWith('#')) return longIds.get(id) ?? null;
  return rest || null;
}
