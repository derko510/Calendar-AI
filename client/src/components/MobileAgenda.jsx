import { memo, useEffect, useMemo, useRef } from 'react';
import { format, isSameDay, startOfDay } from 'date-fns';
import { Lock, MapPin, Plus, Repeat, Video } from 'lucide-react';
import { getEventTone } from '../utils/eventColors';
import { indexEventsByDay, getEventTitle, getJoinLinks } from '../utils/eventUtils';
import { rsvpMarks, getMyResponse } from '../utils/rsvp';
import {
  AGENDA_DAYS, weekDays, agendaDays, relativeDayName, formatDuration, clock,
  multiDayPosition, entryTimes, eventPhase, freeGaps, defaultSlot, slotFromGap
} from './agendaDates';

// Declined invitations and events marked "free" in Google don't take up time
const blocksTime = (event) => event?.transparency !== 'transparent' && getMyResponse(event) !== 'declined';

const MAX_DOTS = 3;

/** Sunday-first week strip: tap a day to jump the agenda to it. */
const WeekStrip = ({ days, selected, now, byDay, onDateChange }) => (
  <div className="grid grid-cols-7 gap-1 px-3 py-3 border-b border-line bg-paper" role="group" aria-label="Choose a day this week">
    {days.map((day, i) => {
      const entries = byDay[i];
      const isSelected = isSameDay(day, selected);
      const isToday = isSameDay(day, now);
      const tones = [];
      for (const { event } of entries) {
        const tone = getEventTone(event);
        if (!tones.includes(tone)) tones.push(tone);
        if (tones.length === MAX_DOTS) break;
      }
      return (
        <button
          key={day.getTime()}
          type="button"
          onClick={() => onDateChange(day)}
          aria-pressed={isSelected}
          aria-label={`${format(day, 'EEEE, MMMM d')}${isToday ? ' (today)' : ''}, ${entries.length} event${entries.length === 1 ? '' : 's'}`}
          className={`flex flex-col items-center gap-1 min-h-[60px] py-2 rounded-2xl transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${
            isSelected ? 'bg-ink text-paper' : 'active:bg-line/50'
          }`}
        >
          <span className={`text-[11px] font-medium ${isSelected ? 'text-paper' : isToday ? 'text-[#A83D1C]' : 'text-muted'}`} aria-hidden="true">
            {format(day, 'EEE')}
          </span>
          <span
            aria-hidden="true"
            className={`inline-flex items-center justify-center h-6 text-[18px] tabular-nums ${
              isSelected ? 'text-white font-semibold' : isToday ? 'text-[#A83D1C] font-semibold' : 'text-ink-soft'
            }`}
          >
            {format(day, 'd')}
          </span>
          <span className="flex items-center gap-[3px] h-1.5" aria-hidden="true">
            {tones.map(tone => <span key={tone.name} className={`w-1 h-1 rounded-full ${isSelected ? 'bg-paper' : tone.dot}`} />)}
          </span>
        </button>
      );
    })}
  </div>
);

const EventRow = ({ entry, day, now, onEventClick, busy }) => {
  const { event, start, end, allDayRow } = entry;
  const tone = getEventTone(event);
  const rsvp = rsvpMarks(event);
  const phase = eventPhase(start, end, now);
  const times = entryTimes(entry);
  const span = multiDayPosition(start, end, day);
  const readOnly = event.isWritable === false;
  const recurring = !!(event.recurringEventId || event.recurrence);
  const join = getJoinLinks(event)[0];
  const location = join && /^https?:/i.test(event.location || '') ? '' : (event.location || '').trim();
  const title = getEventTitle(event);
  const happening = phase === 'now' && !allDayRow && !rsvp.declined;
  const muted = phase === 'past' || rsvp.declined;

  const meta = [
    span && `Day ${span.index} of ${span.total}`,

    rsvp.suffix.replace(/[()]/g, '').trim() || null
  ].filter(Boolean);

  return (
    <li className="relative mx-4 my-2">
      <button
        type="button"
        onClick={() => onEventClick(event)}
        disabled={busy}
        aria-label={[
          title,
          times.secondary ? `${times.primary} ${times.secondary}` : times.primary,
          happening ? 'happening now' : null,
          ...meta,
          location || null,
          readOnly ? 'read-only' : null
        ].filter(Boolean).join(', ')}
        className={`w-full flex items-center gap-2.5 text-left active:opacity-75 ${busy ? 'opacity-40' : ''}`}
      >
        <span className="w-[66px] shrink-0 text-[13px] leading-5 tabular-nums" aria-hidden="true">
          <span className={`block font-semibold ${happening ? 'text-[#A83D1C]' : 'text-ink-soft'}`}>{times.primary}</span>
          {times.secondary && <span className="block text-muted text-xs">{times.secondary}</span>}
        </span>
        <span className={`min-w-0 flex-1 py-3 px-3.5 rounded-xl ${tone.block} ${join && !muted ? 'pr-14' : ''} ${muted ? 'saturate-50' : ''}`}>
          <span className="flex items-start gap-2">
            <span className={`min-w-0 flex-1 text-[15px] leading-snug font-semibold break-words ${rsvp.declined ? 'line-through' : ''}`}>
              {title}
            </span>
            {happening && (
              <span className="shrink-0 mt-[2px] rounded-full bg-[#A83D1C] px-2 py-[1px] text-[11px] font-semibold text-white" aria-hidden="true">Now</span>
            )}
          </span>
          {(meta.length > 0 || location || readOnly || recurring) && (
            <span className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12.5px]" aria-hidden="true">
              {meta.map(m => <span key={m}>{m}</span>)}
              {location && (
                <span className="inline-flex items-center gap-1 min-w-0 max-w-full">
                  <MapPin className="w-3 h-3 shrink-0" />
                  <span className="truncate">{location}</span>
                </span>
              )}
              {recurring && <Repeat className="w-3 h-3" />}
              {readOnly && (
                <span className="inline-flex items-center gap-1"><Lock className="w-3 h-3" />View only</span>
              )}
            </span>
          )}
        </span>
      </button>
      {join && !muted && (
        <a href={join.url} target="_blank" rel="noopener noreferrer" aria-label={join.label}
          className="absolute top-1/2 -translate-y-1/2 right-1 flex h-11 w-11 items-center justify-center">
          <Video className="rounded-full bg-white/80 p-2" size={34} />
        </a>
      )}
    </li>
  );
};

const GapRow = ({ gap, onCreateRange }) => {
  const label = `Free ${clock(gap.start)} – ${clock(gap.end)}`;
  return (
    <li>
      <button
        type="button"
        onClick={() => { const s = slotFromGap(gap); onCreateRange(s.start, s.end, false); }}
        aria-label={`${label}, ${formatDuration(gap.minutes)}. Add an event`}
        className="w-full flex items-center gap-3 min-h-[44px] px-4 text-left text-[13px] text-muted active:bg-line/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      >
        <span className="w-[64px] shrink-0" aria-hidden="true" />
        <span className="flex-1">{label} <span className="text-muted hidden min-[390px]:inline">· {formatDuration(gap.minutes)}</span></span>
        <Plus className="w-4 h-4 shrink-0 text-muted" aria-hidden="true" />
      </button>
    </li>
  );
};

/**
 * Phone agenda: a Sunday-first week strip with event dots, then the selected day and the six
 * after it as a scrolling list. The parent owns the title, navigation and New/Ask buttons.
 * onCreateRange(start, end, allDay) is called for free-time and empty-day taps.
 */
const MobileAgenda = memo(function MobileAgenda({ currentDate, events, now, onDateChange, onEventClick, onCreateRange, busyIds }) {
  const scrollerRef = useRef(null);
  const selectedMs = startOfDay(currentDate).getTime();
  const selected = useMemo(() => new Date(selectedMs), [selectedMs]);
  const nowDate = now instanceof Date ? now : new Date(now ?? Date.now());

  const week = useMemo(() => weekDays(selected), [selected]);
  const days = useMemo(() => agendaDays(selected, AGENDA_DAYS), [selected]);
  const weekByDay = useMemo(() => indexEventsByDay(events, week[0], 7), [events, week]);
  const agendaByDay = useMemo(() => indexEventsByDay(events, days[0], AGENDA_DAYS), [events, days]);
  // Recompute free time at most once a minute, not on every clock tick
  const nowMinute = Math.floor(nowDate.getTime() / 60000);
  const gapsByDay = useMemo(() => {
    const at = new Date(nowMinute * 60000);
    return agendaByDay.map((entries, i) =>
      entries.some(e => !e.allDayRow) && !entries.some(e => e.allDayRow && blocksTime(e.event))
        ? freeGaps(entries, days[i], at, { minMinutes: 90, isBusy: blocksTime })
        : []);
  }, [agendaByDay, days, nowMinute]);

  // A new date starts the list from its top
  useEffect(() => {
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
  }, [currentDate]);

  const total = agendaByDay.reduce((n, d) => n + d.length, 0);

  return (
    <div className="h-full flex flex-col bg-surface">
      <WeekStrip days={week} selected={selected} now={nowDate} byDay={weekByDay} onDateChange={onDateChange} />

      <div ref={scrollerRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-6" aria-label={`Agenda from ${format(days[0], 'MMMM d')} to ${format(days[days.length - 1], 'MMMM d')}`}>
        {total === 0 && (
          <p className="px-4 pt-5 pb-1 text-[14px] leading-relaxed text-muted">
            Nothing on your calendar for these seven days. Tap a day to add something, or ask the assistant to plan your week.
          </p>
        )}
        {days.map((day, i) => {
          const entries = agendaByDay[i];
          const isToday = isSameDay(day, nowDate);
          const isPast = day < startOfDay(nowDate);
          const name = relativeDayName(day, nowDate);
          const weekday = format(day, 'EEEE');
          const timedGaps = gapsByDay[i].slice().sort((a, b) => b.minutes - a.minutes).slice(0, 1);
          // Interleave free stretches with timed events in time order (all-day row stays on top)
          const items = [];
          let g = 0;
          for (const entry of entries) {
            if (!entry.allDayRow) {
              while (g < timedGaps.length && timedGaps[g].start <= entry.clipStart) items.push({ gap: timedGaps[g++] });
            }
            items.push({ entry });
          }
          while (g < timedGaps.length) items.push({ gap: timedGaps[g++] });

          return (
            <section key={day.getTime()} aria-labelledby={`agenda-day-${i}`} className={i ? 'border-t border-line' : ''}>
              <h2
                id={`agenda-day-${i}`}
                className="sticky top-0 z-10 flex items-baseline gap-2.5 px-4 pt-4 pb-1 bg-surface"
              >
                <span className={`font-serif text-[32px] leading-none tracking-tight ${isPast ? 'text-muted' : 'text-ink'}`}>{name}</span>
                <span className="text-[13px] text-muted">
                  {name !== weekday ? format(day, 'EEE, MMM d') : format(day, 'MMM d')}
                </span>
                {entries.length > 0 && (
                  <span className="ml-auto shrink-0 text-[12px] text-muted tabular-nums">
                    {entries.length} event{entries.length === 1 ? '' : 's'}
                  </span>
                )}
              </h2>

              {entries.length === 0 ? (
                <button
                  type="button"
                  onClick={() => { const s = defaultSlot(day, nowDate); onCreateRange(s.start, s.end, false); }}
                  className="w-full flex items-center gap-3 min-h-[48px] px-4 mb-2 text-left text-[14px] text-muted active:bg-line/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
                  aria-label={`Nothing planned ${isToday ? 'today' : `on ${format(day, 'EEEE, MMMM d')}`}. Add an event`}
                >
                  <span className="w-[62px] shrink-0" aria-hidden="true" />
                  <span className="flex-1">Nothing planned</span>
                  <span className="inline-flex items-center gap-1 text-[13px] font-medium text-accent">
                    <Plus className="w-4 h-4" aria-hidden="true" />Add
                  </span>
                </button>
              ) : (
                <ul className="pb-2">
                  {items.map((item) => item.gap
                    ? <GapRow key={`gap-${item.gap.start.getTime()}`} gap={item.gap} onCreateRange={onCreateRange} />
                    : (
                      <EventRow
                        key={`${item.entry.event.id}-${day.getTime()}`}
                        entry={item.entry}
                        day={day}
                        now={nowDate}
                        onEventClick={onEventClick}
                        busy={!!busyIds?.has(item.entry.event.id)}
                      />
                    ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
});

export default MobileAgenda;
