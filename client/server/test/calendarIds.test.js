// Client-side id helpers (src/services/calendarIds.js): composite ids stay unique across Google
// accounts and calendars, fit the assistant's 256-char id limit, and reverse to Google's ids.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compositeCalendarId,
  parseCalendarId,
  compositeEventId,
  googleEventIdFor,
  shortHash
} from '../../src/services/calendarIds.js';

const A = '110248495921238986420';
const B = '104000000000000000001';

test('composite calendar ids split at the account prefix, whatever the calendar id contains', () => {
  const id = compositeCalendarId(A, 'en.usa#holiday@group.v.calendar.google.com');
  assert.deepEqual(parseCalendarId(id, new Set([A])), { accountId: A, googleCalendarId: 'en.usa#holiday@group.v.calendar.google.com' });
  const odd = compositeCalendarId(A, 'weird:id:with:colons');
  assert.equal(parseCalendarId(odd, new Set([A])).googleCalendarId, 'weird:id:with:colons');
});

test('raw calendar ids and unknown prefixes are not treated as composite', () => {
  assert.deepEqual(parseCalendarId('primary', new Set([A])), { accountId: null, googleCalendarId: 'primary' });
  assert.deepEqual(parseCalendarId('me@example.com', new Set([A])), { accountId: null, googleCalendarId: 'me@example.com' });
  assert.equal(parseCalendarId(`${B}:primary`, new Set([A])).accountId, null);
});

test('the same shared calendar on two accounts gets two ids', () => {
  const shared = 'team@group.calendar.google.com';
  assert.notEqual(compositeCalendarId(A, shared), compositeCalendarId(B, shared));
});

test('event ids round-trip, including recurring instances', () => {
  const cal = compositeCalendarId(A, 'me@gmail.com');
  for (const raw of ['3kq9c5ut1l2s0d4m6n8p0r2t4v', 'abc123_20261213T100000Z', 'abc_R20260101T090000']) {
    const id = compositeEventId(cal, raw);
    assert.ok(id.length <= 256);
    assert.equal(googleEventIdFor(cal, id), raw);
  }
});

test('the same Google event on two calendars or accounts gets distinct ids', () => {
  const raw = '3kq9c5ut1l2s0d4m6n8p0r2t4v';
  const ids = new Set([
    compositeEventId(compositeCalendarId(A, 'me@gmail.com'), raw),
    compositeEventId(compositeCalendarId(A, 'work@group.calendar.google.com'), raw),
    compositeEventId(compositeCalendarId(B, 'me@gmail.com'), raw)
  ]);
  assert.equal(ids.size, 3);
});

test('an id from another calendar does not reverse (no cross-calendar mutation)', () => {
  const calA = compositeCalendarId(A, 'me@gmail.com');
  const calB = compositeCalendarId(B, 'me@gmail.com');
  assert.equal(googleEventIdFor(calB, compositeEventId(calA, 'abc')), null);
});

test('raw Google event ids from older callers pass through', () => {
  assert.equal(googleEventIdFor(compositeCalendarId(A, 'primary'), 'abc123'), 'abc123');
  assert.equal(googleEventIdFor(compositeCalendarId(A, 'primary'), ''), null);
});

test('very long Google ids are hashed to fit and still reverse in this page', () => {
  const cal = compositeCalendarId(A, 'me@gmail.com');
  const raw = 'a'.repeat(1024);
  const id = compositeEventId(cal, raw);
  assert.ok(id.length <= 256, `length ${id.length}`);
  assert.equal(googleEventIdFor(cal, id), raw);
  assert.equal(googleEventIdFor(cal, id.replace('#', '#x')), null);
});

test('shortHash is fixed width and deterministic', () => {
  assert.equal(shortHash('x').length, 14);
  assert.equal(shortHash('anything at all').length, 14);
  assert.equal(shortHash('x'), shortHash('x'));
});
