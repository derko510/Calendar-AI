import { calendarLabel } from '../utils/accountCalendars';

export default function CalendarDestination({ choices, value, onChange, disabled }) {
  if (!choices.length) {
    return <p role="status" className="text-sm text-muted">Show a calendar you can edit in Calendars to add events.</p>;
  }
  return (
    <label className="block min-w-0 text-sm text-ink-soft">
      Add to
      <select
        value={value}
        disabled={disabled}
        onChange={event => onChange(event.target.value)}
        className="mt-1 block w-full min-w-0 rounded-lg border border-line bg-surface px-2 py-2 text-base sm:text-sm text-ink"
      >
        {!choices.some(c => c.id === value) && <option value="">Choose a calendar</option>}
        {choices.map(c => <option key={c.id} value={c.id}>{calendarLabel(c)}</option>)}
      </select>
    </label>
  );
}
