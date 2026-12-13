import { useId, useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import { format } from 'date-fns';
import { formatEventRange, getEventStart, getEventTitle } from '../utils/eventUtils';
import { getEventTone } from '../utils/eventColors';
import Dialog from './Dialog';

export default function ScheduleSearch({ events, onSelect, onClose, now }) {
  const heading = useId();
  const [query, setQuery] = useState('');
  const results = useMemo(() => {
    const terms = query.toLowerCase().trim().split(/\s+/);
    const matches = [];
    for (const event of events) {
      const start = getEventStart(event);
      if (!start) continue;
      const text = [getEventTitle(event), event.location, event.calendarName, event.description,
        format(start, 'EEEE MMMM d yyyy')].join(' ').toLowerCase();
      if (terms.every(term => text.includes(term))) matches.push({ event, start });
    }
    return matches.sort((a, b) => Math.abs(a.start - now) - Math.abs(b.start - now));
  }, [events, now, query]);

  return (
    <Dialog open onClose={onClose} labelledBy={heading}>
      <div className="sticky top-0 bg-surface px-4 pt-3 pb-4 border-b border-line">
        <div className="flex items-center justify-between">
          <h2 id={heading} className="font-serif text-3xl">Find an event</h2>
          <button type="button" aria-label="Close search" onClick={onClose} className="p-3"><X size={19} /></button>
        </div>
        <label className="mt-2 flex items-center gap-2 rounded-xl bg-paper px-3 focus-within:ring-2 focus-within:ring-accent">
          <Search size={18} className="text-muted" />
          <input type="search" autoFocus aria-label="Search visible events" placeholder="Title, place, date or calendar" value={query}
            onChange={e => setQuery(e.target.value)} className="bg-transparent w-full min-w-0 py-3 text-base" />
        </label>
      </div>
      <div className="h-[48dvh] overflow-y-auto px-4 pb-5">
        <p role="status" className="text-xs text-muted py-3">
          {!results.length ? 'No matches in the visible, loaded calendars.' :
            query.trim() ? `${results.length} matches in loaded events · nearest first` : 'Visible events nearest to today'}
        </p>
        {results.slice(0, 80).map(({ event, start }) => (
          <button type="button" key={event.id} onClick={() => onSelect(event)}
            className="w-full flex items-start gap-3 text-left border-t border-line py-3">
            <span className={`mt-2 w-2 h-2 shrink-0 rounded-full ${getEventTone(event).dot}`} />
            <span className="min-w-0">
              <span className="block font-medium truncate">{getEventTitle(event)}</span>
              <span className="block text-sm text-muted">{formatEventRange(event)}{start.getFullYear() !== now.getFullYear() && ` · ${start.getFullYear()}`}</span>
              <span className="block text-xs text-muted truncate">{event.calendarName}</span>
            </span>
          </button>
        ))}
        {results.length > 80 && <p className="text-sm text-muted">Showing the nearest 80. Type more to narrow the results.</p>}
      </div>
    </Dialog>
  );
}
