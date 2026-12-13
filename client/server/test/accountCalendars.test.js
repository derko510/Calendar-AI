import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarLabel, destinations, inviteKey } from '../../src/utils/accountCalendars.js';

test('destinations only include visible writable calendars, preferring the login account', () => {
  const list = [
    { id: 'work', summary: 'Team', accountId: '2', accountEmail: 'work@example.test', primary: true, writable: true },
    { id: 'home', summary: 'Personal', accountId: '1', primary: true, writable: true },
    { id: 'shared', writable: false },
    { id: 'hidden', writable: true }
  ];
  const visible = new Set(['home', 'shared', 'work']);
  assert.deepEqual(destinations(list, visible, '1').map(c => c.id), ['home', 'work']);
  assert.equal(calendarLabel(list[0]), 'Team (work@example.test)');
  assert.deepEqual(destinations(list, new Set(), '1'), []);
  assert.deepEqual(destinations(list, new Set(['shared']), '1'), []);
});

test('shared invites collapse across accounts without collapsing a recurring series', () => {
  const first = { id: 'a', iCalUID: 'series', originalStartTime: { dateTime: '2026-05-01T09:00:00-07:00' } };
  const copy = { ...first, id: 'b', originalStartTime: { dateTime: '2026-05-01T16:00:00Z' } };
  assert.equal(inviteKey(first), inviteKey(copy));
  assert.notEqual(inviteKey(first), inviteKey({ ...copy, originalStartTime: { dateTime: '2026-05-08T16:00:00Z' } }));
  assert.notEqual(inviteKey({ id: 'a' }), inviteKey({ id: 'b' }));
  assert.notEqual(inviteKey({ ...first, originalStartTime: { date: '2026-05-01' } }),
    inviteKey({ ...first, originalStartTime: { date: '2026-05-02' } }));
});
