import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

const FALLBACK_COLOR = '#C4502B';

const Dot = ({ color }) => (
  <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: color || FALLBACK_COLOR }} />
);

// The account is worth showing only when it adds something: several accounts, and a name that is not the email itself
const accountNote = (calendar, multiAccount) =>
  multiAccount && calendar.accountEmail && calendar.accountEmail !== calendar.summary ? calendar.accountEmail : '';

/**
 * "Add to" picker: which calendar a new event goes to. A listbox instead of a native select so each
 * calendar keeps its colour, and calendars from several Google accounts are grouped under their account.
 * choices: [{ id, summary, backgroundColor, accountId, accountEmail }]
 */
export default function CalendarDestination({ choices: given, value, onChange, disabled }) {
  // Keep each account's calendars together, accounts in the order they first appear (the default calendar leads)
  const choices = useMemo(() => {
    const order = [...new Set(given.map(c => c.accountId))];
    return order.flatMap(id => given.filter(c => c.accountId === id));
  }, [given]);
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const rootRef = useRef(null);
  const buttonRef = useRef(null);
  const listRef = useRef(null);

  const multiAccount = useMemo(() => new Set(choices.map(c => c.accountId)).size > 1, [choices]);
  const selected = choices.find(c => c.id === value);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (e) => { if (!rootRef.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    listRef.current?.focus();
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  if (!choices.length) {
    return <p role="status" className="text-sm text-muted">Show a calendar you can edit in Calendars to add events.</p>;
  }

  const openList = () => {
    if (disabled) return;
    setActive(Math.max(0, choices.findIndex(c => c.id === value)));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };
  const choose = (calendar) => {
    onChange(calendar.id);
    close();
  };

  const onButtonKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openList();
    }
  };
  const onListKeyDown = (e) => {
    const last = choices.length - 1;
    if (e.key === 'Escape') {
      // Only the list closes: the dialog around it must not see this Escape
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => Math.min(last, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => Math.max(0, i - 1)); }
    else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
    else if (e.key === 'End') { e.preventDefault(); setActive(last); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); choose(choices[active]); }
    else if (e.key === 'Tab') setOpen(false);
  };

  return (
    <div ref={rootRef} className="relative min-w-0">
      <span id={`${uid}-label`} className="block text-sm text-ink-soft">Add to</span>
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${uid}-label ${uid}-value`}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onButtonKeyDown}
        className={`mt-1 flex w-full min-w-0 items-center gap-2.5 rounded-xl border bg-surface px-3 py-2.5 text-left transition-colors disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
          open ? 'border-ink-soft/50' : 'border-line hover:border-ink-soft/40'
        }`}
      >
        <Dot color={selected?.backgroundColor} />
        <span id={`${uid}-value`} className="min-w-0 flex-1">
          <span className={`block truncate text-base sm:text-sm ${selected ? 'text-ink' : 'text-muted'}`}>
            {selected ? selected.summary : 'Choose a calendar'}
          </span>
          {selected && accountNote(selected, multiAccount) && (
            <span className="block truncate text-xs text-muted">{accountNote(selected, multiAccount)}</span>
          )}
        </span>
        <ChevronDown size={16} aria-hidden="true" className={`shrink-0 text-muted transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <ul
          ref={listRef}
          role="listbox"
          data-escape-scope
          tabIndex={-1}
          aria-labelledby={`${uid}-label`}
          aria-activedescendant={`${uid}-opt-${active}`}
          onKeyDown={onListKeyDown}
          className="absolute left-0 right-0 z-20 mt-1.5 max-h-64 overflow-y-auto scroll-quiet rounded-xl border border-line bg-surface p-1 shadow-[0_12px_32px_-12px_rgba(40,30,20,0.28)] focus:outline-none"
        >
          {choices.map((calendar, i) => {
            const isSelected = calendar.id === value;
            const startsGroup = multiAccount && (i === 0 || choices[i - 1].accountId !== calendar.accountId);
            return (
              <li key={calendar.id} role="presentation">
                {startsGroup && (
                  <div className={`px-2.5 pb-1 text-xs text-muted truncate ${i === 0 ? 'pt-1.5' : 'mt-1 border-t border-line pt-2'}`}>
                    {calendar.accountEmail || 'Google account'}
                  </div>
                )}
                <div
                  id={`${uid}-opt-${i}`}
                  role="option"
                  aria-selected={isSelected}
                  data-active={i === active}
                  onPointerMove={() => setActive(i)}
                  onClick={() => choose(calendar)}
                  className={`flex min-h-[40px] cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-base sm:text-sm ${
                    i === active ? 'bg-paper text-ink' : 'text-ink-soft'
                  }`}
                >
                  <Dot color={calendar.backgroundColor} />
                  <span className={`min-w-0 flex-1 truncate ${isSelected ? 'font-medium text-ink' : ''}`}>{calendar.summary}</span>
                  {isSelected && <Check size={16} aria-hidden="true" className="shrink-0 text-accent" />}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
