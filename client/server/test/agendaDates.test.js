// Phone agenda date logic (src/components/agendaDates.js). Local-time dates throughout.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  weekDays, agendaDays, relativeDayName, formatDuration, multiDayPosition,
  entryTimes, eventPhase, freeGaps, defaultSlot, slotFromGap
} from '../../src/components/agendaDates.js';

const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min);
const entry = (start, end, extra = {}) => ({
  event: { id: 'x' }, start, end, clipStart: start, clipEnd: end,
  allDayRow: false, continuesBefore: false, continuesAfter: false, ...extra
});

test('week strip is Sunday-first and contains the selected day', () => {
  const days = weekDays(at(2026, 12, 16, 15)); // Wednesday
  assert.equal(days.length, 7);
  assert.deepEqual(days[0], at(2026, 12, 13));
  assert.deepEqual(days[6], at(2026, 12, 19));
  assert.deepEqual(weekDays(at(2026, 12, 13))[0], at(2026, 12, 13)); // a Sunday starts its own week
  assert.deepEqual(weekDays(at(2026, 12, 19, 23, 59))[6], at(2026, 12, 19));
});

test('agenda covers the selected day and the next six, across month and year ends', () => {
  const days = agendaDays(at(2026, 12, 28, 18));
  assert.equal(days.length, 7);
  assert.deepEqual(days[0], at(2026, 12, 28));
  assert.deepEqual(days[6], at(2027, 1, 3));
});

test('relative day names', () => {
  const now = at(2026, 12, 13, 10);
  assert.equal(relativeDayName(at(2026, 12, 13), now), 'Today');
  assert.equal(relativeDayName(at(2026, 12, 14), now), 'Tomorrow');
  assert.equal(relativeDayName(at(2026, 12, 12), now), 'Yesterday');
  assert.equal(relativeDayName(at(2026, 12, 16), now), 'Wednesday');
});

test('durations read naturally', () => {
  assert.equal(formatDuration(45), '45 min');
  assert.equal(formatDuration(60), '1 hr');
  assert.equal(formatDuration(150), '2 hr 30 min');
});

test('multi-day position counts calendar days with an exclusive end', () => {
  const start = at(2026, 12, 12);
  const end = at(2026, 12, 15); // all-day Dec 12–14
  assert.deepEqual(multiDayPosition(start, end, at(2026, 12, 12)), { index: 1, total: 3 });
  assert.deepEqual(multiDayPosition(start, end, at(2026, 12, 14)), { index: 3, total: 3 });
  assert.equal(multiDayPosition(start, at(2026, 12, 13), at(2026, 12, 12)), null); // single all-day
  assert.deepEqual(multiDayPosition(at(2026, 12, 12, 22), at(2026, 12, 13, 1), at(2026, 12, 13)), { index: 2, total: 2 });
});

test('time column labels', () => {
  assert.deepEqual(entryTimes(entry(at(2026, 12, 13, 9), at(2026, 12, 13, 10, 30))), { primary: '9 AM', secondary: '10:30 AM' });
  assert.deepEqual(entryTimes(entry(at(2026, 12, 13), at(2026, 12, 14), { allDayRow: true })), { primary: 'All day', secondary: null });
  const overnight = { start: at(2026, 12, 12, 22), end: at(2026, 12, 13, 1) };
  assert.deepEqual(entryTimes(entry(overnight.start, overnight.end, { clipStart: at(2026, 12, 13), continuesBefore: true })), { primary: 'Until', secondary: '1 AM' });
  assert.deepEqual(entryTimes(entry(overnight.start, overnight.end, { clipEnd: at(2026, 12, 13), continuesAfter: true })), { primary: '10 PM', secondary: 'past midnight' });
  const reminder = at(2026, 12, 13, 8, 15);
  assert.deepEqual(entryTimes(entry(reminder, reminder)), { primary: '8:15 AM', secondary: null });
});

test('event phase', () => {
  const now = at(2026, 12, 13, 10);
  assert.equal(eventPhase(at(2026, 12, 13, 9), at(2026, 12, 13, 10), now), 'past'); // end is exclusive
  assert.equal(eventPhase(at(2026, 12, 13, 9), at(2026, 12, 13, 11), now), 'now');
  assert.equal(eventPhase(at(2026, 12, 13, 10), at(2026, 12, 13, 10), now), 'now'); // instant, this minute
  assert.equal(eventPhase(at(2026, 12, 13, 11), at(2026, 12, 13, 12), now), 'upcoming');
});

test('free gaps fill the waking window between busy time', () => {
  const day = at(2026, 12, 14);
  const now = at(2026, 12, 13, 12);
  const entries = [
    entry(at(2026, 12, 14, 9), at(2026, 12, 14, 10)),
    entry(at(2026, 12, 14, 9, 30), at(2026, 12, 14, 12)), // overlaps the first
    entry(at(2026, 12, 14, 13), at(2026, 12, 14, 14)),
    entry(at(2026, 12, 14), at(2026, 12, 15), { allDayRow: true }) // all-day never blocks
  ];
  const gaps = freeGaps(entries, day, now);
  assert.deepEqual(gaps.map(g => [g.start.getHours(), g.end.getHours(), g.minutes]), [
    [8, 9, 60], [12, 13, 60], [14, 22, 480]
  ]);
  assert.equal(freeGaps(entries, day, now, { minMinutes: 90 }).length, 1);
});

test('free gaps skip the past and start today at now, rounded up', () => {
  const now = at(2026, 12, 13, 10, 7);
  const today = freeGaps([entry(at(2026, 12, 13, 13), at(2026, 12, 13, 14))], at(2026, 12, 13), now);
  assert.deepEqual(today[0].start, at(2026, 12, 13, 10, 15));
  assert.deepEqual(today[0].end, at(2026, 12, 13, 13));
  assert.deepEqual(freeGaps([], at(2026, 12, 12), now), []);
  assert.deepEqual(freeGaps([], at(2026, 12, 13), at(2026, 12, 13, 22, 30)), []);
});

test('events that do not block time are ignored by free gaps', () => {
  const e = entry(at(2026, 12, 14, 8), at(2026, 12, 14, 22));
  e.event = { id: 'y', transparency: 'transparent' };
  const gaps = freeGaps([e], at(2026, 12, 14), at(2026, 12, 13), { isBusy: ev => ev.transparency !== 'transparent' });
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].minutes, 14 * 60);
});

test('default slot: next whole hour today, else 9 AM; gaps cap at one hour', () => {
  assert.deepEqual(defaultSlot(at(2026, 12, 13), at(2026, 12, 13, 14, 20)), { start: at(2026, 12, 13, 15), end: at(2026, 12, 13, 16) });
  assert.deepEqual(defaultSlot(at(2026, 12, 13), at(2026, 12, 13, 6)), { start: at(2026, 12, 13, 9), end: at(2026, 12, 13, 10) });
  assert.deepEqual(defaultSlot(at(2026, 12, 13), at(2026, 12, 13, 23, 10)).start, at(2026, 12, 14, 0));
  assert.deepEqual(defaultSlot(at(2026, 12, 15), at(2026, 12, 13, 14)).start, at(2026, 12, 15, 9));
  const gap = { start: at(2026, 12, 14, 12), end: at(2026, 12, 14, 12, 30), minutes: 30 };
  assert.deepEqual(slotFromGap(gap).end, at(2026, 12, 14, 12, 30));
  assert.deepEqual(slotFromGap({ ...gap, end: at(2026, 12, 14, 17) }).end, at(2026, 12, 14, 13));
});

test('agenda waking hours stay local across clock changes', () => {
  for (const day of [at(2026, 3, 8), at(2026, 11, 1)]) {
    const before = at(2026, 1, 1);
    const [gap] = freeGaps([], day, before);
    assert.equal(gap.start.getHours(), 8);
    assert.equal(gap.end.getHours(), 22);
    assert.equal(defaultSlot(day, before).start.getHours(), 9);
  }
});
