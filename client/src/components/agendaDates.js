// Date logic for the phone agenda (MobileAgenda.jsx). Pure functions over date-fns only,
// so `npm test` can check them with plain node. All math is in the browser's local time zone.
import { addDays, addMinutes, startOfDay, startOfWeek, differenceInCalendarDays, isSameDay, format } from 'date-fns';

export const AGENDA_DAYS = 7;
const MINUTE = 60000;

/** The Sunday-first week containing `date`: seven local midnights. */
export const weekDays = (date) => {
  const first = startOfWeek(startOfDay(date), { weekStartsOn: 0 });
  return Array.from({ length: 7 }, (_, i) => addDays(first, i));
};

/** The selected day and the six after it. */
export const agendaDays = (date, count = AGENDA_DAYS) => {
  const first = startOfDay(date);
  return Array.from({ length: count }, (_, i) => addDays(first, i));
};

/** "Today", "Tomorrow", "Yesterday", else the weekday name. */
export const relativeDayName = (day, now) => {
  const diff = differenceInCalendarDays(day, now);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  if (diff === -1) return 'Yesterday';
  return format(day, 'EEEE');
};

/** "45 min", "1 hr", "2 hr 30 min". */
export const formatDuration = (minutes) => {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (!h) return `${r} min`;
  return r ? `${h} hr ${r} min` : `${h} hr`;
};

/** "9 AM", "9:30 AM". */
export const clock = (d) => format(d, d.getMinutes() ? 'h:mm a' : 'h a');

/**
 * For an event that spans more than one day: which day this is ("Day 2 of 3"), or null.
 * `end` is exclusive (an all-day event on the 12th ends at midnight on the 13th).
 */
export const multiDayPosition = (start, end, day) => {
  const last = new Date(Math.max(start.getTime(), end.getTime() - 1));
  const total = differenceInCalendarDays(last, start) + 1;
  if (total < 2) return null;
  const index = differenceInCalendarDays(day, start) + 1;
  if (index < 1 || index > total) return null;
  return { index, total };
};

/**
 * What the time column says for one day's entry (from indexEventsByDay):
 * { primary, secondary } e.g. { '9 AM', '10:30 AM' }, { 'All day' }, { 'Until', '3 PM' }.
 */
export const entryTimes = (entry) => {
  const { allDayRow, clipStart, clipEnd, start, end, continuesBefore, continuesAfter } = entry;
  if (allDayRow) return { primary: 'All day', secondary: null };
  if (start.getTime() === end.getTime()) return { primary: clock(start), secondary: null };
  if (continuesBefore && continuesAfter) return { primary: 'All day', secondary: null };
  if (continuesBefore) return { primary: 'Until', secondary: clock(clipEnd) };
  if (continuesAfter) return { primary: clock(clipStart), secondary: 'past midnight' };
  return { primary: clock(start), secondary: clock(end) };
};

/** 'past' | 'now' | 'upcoming' for an event at `now`. Instant events are "now" for their minute. */
export const eventPhase = (start, end, now) => {
  const t = now.getTime();
  const e = Math.max(end.getTime(), start.getTime() + MINUTE);
  if (e <= t) return 'past';
  if (start.getTime() <= t) return 'now';
  return 'upcoming';
};

const ceilToQuarter = (d) => {
  const ms = 15 * MINUTE;
  return new Date(Math.ceil(d.getTime() / ms) * ms);
};

/**
 * Open stretches in one day's waking window (default 8 AM to 10 PM) between timed entries,
 * at least `minMinutes` long. Today starts at `now` (rounded up to 15 minutes); past days get none.
 * Returns [{ start, end, minutes }]. Declined or transparent ("free") events don't block time
 * when `isBusy` says so.
 */
export const freeGaps = (entries, day, now, {
  startHour = 8, endHour = 22, minMinutes = 60, isBusy = () => true
} = {}) => {
  const dayStart = startOfDay(day);
  // Keep the same local hours on daylight-saving transitions.
  let windowStart = new Date(dayStart);
  windowStart.setHours(startHour, 0, 0, 0);
  const windowEnd = new Date(dayStart);
  windowEnd.setHours(endHour, 0, 0, 0);
  if (windowEnd <= now) return [];
  if (isSameDay(day, now) && now > windowStart) windowStart = ceilToQuarter(now);
  if (windowStart >= windowEnd) return [];

  const busy = entries
    .filter(e => !e.allDayRow && isBusy(e.event))
    .map(e => [Math.max(e.clipStart.getTime(), windowStart.getTime()), Math.min(e.clipEnd.getTime(), windowEnd.getTime())])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);

  const gaps = [];
  let cursor = windowStart.getTime();
  const push = (s, e) => {
    const minutes = (e - s) / MINUTE;
    if (minutes >= minMinutes) gaps.push({ start: new Date(s), end: new Date(e), minutes });
  };
  for (const [s, e] of busy) {
    if (s > cursor) push(cursor, s);
    cursor = Math.max(cursor, e);
  }
  if (cursor < windowEnd.getTime()) push(cursor, windowEnd.getTime());
  return gaps;
};

/** Default one-hour slot for "add" on a day: the next whole hour today, else 9 AM. */
export const defaultSlot = (day, now) => {
  let start = startOfDay(day);
  start.setHours(9);
  if (isSameDay(day, now)) {
    const next = new Date(now);
    next.setMinutes(0, 0, 0);
    next.setHours(next.getHours() + 1);
    if (next > start) start = next;
  }
  return { start, end: addMinutes(start, 60) };
};

/** A gap shown as a suggestion is capped to one hour when tapped (the user can stretch it). */
export const slotFromGap = (gap) => ({
  start: gap.start,
  end: new Date(Math.min(gap.end.getTime(), gap.start.getTime() + 60 * MINUTE))
});
