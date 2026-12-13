import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Layers, Lock, LogOut, Plus, RefreshCw, TriangleAlert, X } from 'lucide-react';
import Dialog from './Dialog';
import { getCalendarTone } from '../utils/eventColors';
import * as auth from '../services/auth';
import { ensureGis, googleClientId, isGisReady, linkErrorMessage, requestGoogleCode } from './calendarListGoogle';

/**
 * "Calendars" button + dialog: show or hide each calendar (grouped by Google account), see who is
 * signed in, sign out, and link / reconnect / remove extra Google accounts.
 *
 * calendars: [{ id, summary, backgroundColor, writable, accountId, accountEmail }]
 * visible: Set of shown calendar ids; onToggle(id, show)
 * accounts: [{ id, email, name, picture, primary }]; failedAccountIds: ids whose calendars failed to load
 * linkingEnabled + onAccountsChange(nextAccounts): link/remove accounts (never in the demo)
 * onSignOut: signs the primary account out
 */

const pillButton = 'inline-flex items-center justify-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-1';
const quietButton = `${pillButton} text-ink-soft hover:bg-paper`;
const outlineButton = `${pillButton} border border-line bg-surface text-ink-soft hover:bg-paper`;
const accentButton = `${pillButton} bg-accent text-white hover:brightness-95`;

const Avatar = ({ account }) => {
  const [broken, setBroken] = useState(false);
  const label = account?.name || account?.email || '?';
  if (account?.picture && !broken) {
    return (
      <img
        src={account.picture}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className="h-9 w-9 shrink-0 rounded-full border border-line object-cover bg-paper"
      />
    );
  }
  return (
    <span aria-hidden="true" className="h-9 w-9 shrink-0 rounded-full bg-accent-soft text-[#6B2E17] font-serif text-lg leading-none flex items-center justify-center">
      {label.trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
};

// Checkbox that reads "all / some / none" for a group of calendars
const GroupToggle = ({ shown, total, onChange, label }) => {
  const ref = useRef(null);
  const all = total > 0 && shown === total;
  const some = shown > 0 && shown < total;
  useEffect(() => { if (ref.current) ref.current.indeterminate = some; }, [some]);
  return (
    <label className="inline-flex items-center gap-2 rounded-full px-2 py-1 text-xs text-muted hover:bg-paper cursor-pointer select-none">
      <input
        ref={ref}
        type="checkbox"
        checked={all}
        onChange={() => onChange(!all)}
        aria-label={label}
        className="h-3.5 w-3.5 accent-[#3A3833]"
      />
      <span aria-hidden="true">{shown}/{total}</span>
    </label>
  );
};

const CalendarRow = ({ cal, checked, onToggle }) => {
  const tone = getCalendarTone(cal);
  return (
    <li>
      <label className="group flex items-center gap-3 rounded-xl px-2.5 py-2 cursor-pointer select-none hover:bg-paper">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onToggle?.(cal.id, e.target.checked)}
          className="peer sr-only"
        />
        <span
          aria-hidden="true"
          style={checked ? { backgroundColor: tone.hex, borderColor: tone.hex } : { borderColor: tone.hex }}
          className="h-[18px] w-[18px] shrink-0 rounded-[5px] border-2 flex items-center justify-center text-white transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-accent/60 peer-focus-visible:ring-offset-2"
        >
          {checked && <Check size={12} strokeWidth={3} />}
        </span>
        <span className={`truncate flex-1 min-w-0 text-sm ${checked ? 'text-ink' : 'text-muted'}`}>
          {cal.summary || 'Untitled calendar'}
        </span>
        {!cal.writable && (
          <span className="inline-flex items-center gap-1 shrink-0 text-xs text-muted" title="You can see this calendar but not change it">
            <Lock size={12} aria-hidden="true" />
            View only
          </span>
        )}
      </label>
    </li>
  );
};

const CalendarList = ({
  calendars = [],
  visible,
  onToggle,
  demo = false,
  accounts = [],
  linkingEnabled = false,
  failedAccountIds = [],
  onAccountsChange,
  onSignOut,
  phone = false, onRefresh, refreshing,
  className = ''
}) => {
  const [open, setOpen] = useState(false);
  const [gisReady, setGisReady] = useState(isGisReady);
  const [busy, setBusy] = useState(null); // 'link' | `reconnect:${id}` | `remove:${id}`
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [status, setStatus] = useState({ kind: '', text: '' });
  const titleId = useId();
  const keepRef = useRef(null);

  // Move focus to the safe choice when a remove confirmation appears
  useEffect(() => { if (confirmRemove) keepRef.current?.focus(); }, [confirmRemove]);

  const canLink = linkingEnabled && !demo && Boolean(googleClientId()) && typeof onAccountsChange === 'function';
  const failed = useMemo(() => new Set(failedAccountIds), [failedAccountIds]);

  // One group per account, signed-in account first; calendars with an unknown account still show
  const groups = useMemo(() => {
    const map = new Map();
    const ordered = [...accounts].sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
    for (const account of ordered) map.set(account.id, { key: account.id, account, calendars: [] });
    for (const cal of calendars) {
      const key = cal.accountId ?? cal.accountEmail ?? '';
      if (!map.has(key)) {
        map.set(key, {
          key,
          account: key ? { id: key, email: cal.accountEmail || '', name: '', picture: '', primary: false } : null,
          calendars: []
        });
      }
      map.get(key).calendars.push(cal);
    }
    return [...map.values()];
  }, [accounts, calendars]);

  const shownCount = calendars.filter(c => visible?.has(c.id)).length;
  const hiddenCount = calendars.length - shownCount;
  const hasFailure = groups.some(g => failed.has(g.key));
  const showAccountHeaders = groups.length > 1 || groups.some(g => g.account);

  useEffect(() => {
    if (!open || !canLink || gisReady) return undefined;
    let active = true;
    ensureGis()
      .then(() => { if (active) setGisReady(true); })
      .catch(() => { if (active) setStatus({ kind: 'error', text: linkErrorMessage({ code: 'gis_unavailable' }) }); });
    return () => { active = false; };
  }, [open, canLink, gisReady]);

  const close = () => {
    setOpen(false);
    setConfirmRemove(null);
    setStatus({ kind: '', text: '' });
  };

  const setMany = (cals, show) => {
    for (const cal of cals) {
      if (Boolean(visible?.has(cal.id)) !== show) onToggle?.(cal.id, show);
    }
  };

  // Opens Google's popup (must start inside the click), then hands the code to the server
  const connect = (mode, account) => {
    setStatus({ kind: '', text: '' });
    setConfirmRemove(null);
    const before = new Set(accounts.map(a => a.id));
    const pending = requestGoogleCode({ hint: account?.email });
    setBusy(mode === 'reconnect' ? `reconnect:${account.id}` : 'link');
    pending
      .then(code => auth.linkAccount(code, account?.id))
      .then(next => {
        if (!Array.isArray(next)) throw new Error('bad_response');
        onAccountsChange(next);
        const added = next.find(a => !before.has(a.id));
        const who = (mode === 'reconnect' ? account?.email : added?.email) || 'the account';
        setStatus({ kind: 'ok', text: mode === 'reconnect' ? `Reconnected ${who}.` : `Connected ${who}. Choose the calendars to show.` });
      })
      .catch(err => {
        const text = linkErrorMessage(err);
        setStatus(text ? { kind: 'error', text } : { kind: '', text: '' });
      })
      .finally(() => setBusy(null));
  };

  const remove = async (account) => {
    setBusy(`remove:${account.id}`);
    setStatus({ kind: '', text: '' });
    try {
      const next = await auth.unlinkAccount(account.id);
      if (!Array.isArray(next)) throw new Error('bad_response');
      onAccountsChange(next);
      setConfirmRemove(null);
      setStatus({ kind: 'ok', text: `Removed ${account.email || 'the account'}. Nothing was changed in Google Calendar.` });
    } catch (err) {
      setStatus({ kind: 'error', text: linkErrorMessage(err) || 'Could not remove the account. Try again.' });
    } finally {
      setBusy(null);
    }
  };

  const triggerLabel = `Calendars, ${shownCount} of ${calendars.length} shown${hasFailure ? ', an account needs attention' : ''}`;

  return (
    <div className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label={triggerLabel}
        title="Calendars and accounts"
        className="relative inline-flex items-center gap-1.5 rounded-full p-2 sm:px-3 sm:py-1.5 text-sm font-medium text-ink-soft hover:text-ink hover:bg-paper transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
      >
        <Layers size={phone ? 21 : 17} aria-hidden="true" />
        <span className={phone ? '' : 'hidden sm:inline'}>Calendars</span>
        {hiddenCount > 0 && calendars.length > 0 && (
          <span aria-hidden="true" className="hidden sm:inline rounded-full bg-paper border border-line px-1.5 text-[11px] leading-[18px] tabular-nums text-muted">
            {shownCount}/{calendars.length}
          </span>
        )}
        {hasFailure && (
          <span aria-hidden="true" className="absolute top-1 right-1 sm:static h-2 w-2 rounded-full bg-accent ring-2 ring-surface sm:ring-0" />
        )}
      </button>

      <Dialog open={open} onClose={close} labelledBy={titleId} className="sm:max-w-lg">
        <div className="sticky top-0 z-[5] bg-surface/95 backdrop-blur-sm border-b border-line px-5 pt-4 pb-3 flex flex-wrap items-start gap-3">
          <div className="flex-1 min-w-0">
            <h2 id={titleId} className="font-serif text-[28px] leading-tight text-ink">Calendars</h2>
            <p className="text-sm text-muted mt-0.5">
              {calendars.length
                ? `${shownCount} of ${calendars.length} shown on your calendar`
                : demo ? 'Sample calendars' : 'No calendars loaded yet'}
            </p>
          </div>
          {(phone || calendars.length > 1) && (
            <div className="order-last w-full sm:order-none sm:w-auto flex items-center gap-1 sm:pt-1.5">
              {phone && <button type="button" onClick={onRefresh} disabled={refreshing} className={quietButton}>
                <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} /> Refresh
              </button>}
              <button type="button" className={quietButton} disabled={hiddenCount === 0} onClick={() => setMany(calendars, true)}>
                Show all
              </button>
              <button type="button" className={quietButton} disabled={shownCount === 0} onClick={() => setMany(calendars, false)}>
                Hide all
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="mt-1 -mr-1.5 p-2 rounded-full text-muted hover:text-ink hover:bg-paper transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="px-3 sm:px-4 py-3 space-y-3">
          {groups.length === 0 && (
            <div className="rounded-2xl border border-dashed border-line px-4 py-6 text-center">
              <p className="text-sm text-ink-soft">No calendars to show yet.</p>
              <p className="text-sm text-muted mt-1">
                {demo ? 'The sample calendar is still loading.' : 'They appear here once Google sends them. Reload the page if this lasts.'}
              </p>
            </div>
          )}

          {groups.map(group => {
            const { account } = group;
            const isPrimary = Boolean(account?.primary);
            const isFailed = failed.has(group.key);
            const groupShown = group.calendars.filter(c => visible?.has(c.id)).length;
            const headingId = `${titleId}-${group.key || 'default'}`;
            const removing = busy === `remove:${account?.id}`;
            const reconnecting = busy === `reconnect:${account?.id}`;
            const canManage = canLink && account && !isPrimary && accounts.some(a => a.id === account.id);

            return (
              <section
                key={group.key || 'default'}
                aria-labelledby={showAccountHeaders && account ? headingId : undefined}
                aria-label={showAccountHeaders && account ? undefined : 'Your calendars'}
                className={`rounded-2xl border ${isFailed ? 'border-accent/40' : 'border-line'} bg-surface`}
              >
                {showAccountHeaders && account && (
                  <header className="flex items-center gap-3 px-3 pt-3 pb-2">
                    <Avatar account={account} />
                    <div className="flex-1 min-w-0">
                      <h3 id={headingId} className="text-sm font-semibold text-ink truncate">
                        {account.name || account.email || 'Google account'}
                      </h3>
                      <p className="text-xs text-muted truncate">
                        {account.name && account.email ? `${account.email} ` : ''}
                        {isPrimary && <span className="text-ink-soft">(signed in)</span>}
                      </p>
                    </div>
                    {group.calendars.length > 1 && (
                      <GroupToggle
                        shown={groupShown}
                        total={group.calendars.length}
                        label={`Show every calendar from ${account.email || account.name || 'this account'}`}
                        onChange={(show) => setMany(group.calendars, show)}
                      />
                    )}
                  </header>
                )}

                {isFailed && (
                  <div className="mx-3 mb-2 rounded-xl bg-accent-soft px-3 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
                    <TriangleAlert size={16} className="shrink-0 text-accent" aria-hidden="true" />
                    <p className="flex-1 min-w-[12rem] text-sm text-[#6B2E17]">
                      {isPrimary
                        ? 'Calendars from this account did not load. Sign in again to restore access.'
                        : 'Calendars from this account did not load. Google may have ended access; reconnect to restore it.'}
                    </p>
                    {isPrimary ? (
                      onSignOut && (
                        <button type="button" className={outlineButton} onClick={onSignOut}>
                          Sign in again
                        </button>
                      )
                    ) : canLink && (
                      <button
                        type="button"
                        className={outlineButton}
                        disabled={!gisReady || Boolean(busy)}
                        onClick={() => connect('reconnect', account)}
                      >
                        <RefreshCw size={14} className={reconnecting ? 'animate-spin' : ''} aria-hidden="true" />
                        {reconnecting ? 'Reconnecting…' : 'Reconnect'}
                      </button>
                    )}
                  </div>
                )}

                {group.calendars.length > 0 ? (
                  <ul className="px-1 pb-1.5">
                    {group.calendars.map(cal => (
                      <CalendarRow key={cal.id} cal={cal} checked={Boolean(visible?.has(cal.id))} onToggle={onToggle} />
                    ))}
                  </ul>
                ) : !isFailed && (
                  <p className="px-3 pb-3 text-sm text-muted">No calendars from this account yet.</p>
                )}

                {(isPrimary && onSignOut && !demo) || canManage ? (
                  <div className="border-t border-line px-3 py-2">
                    {confirmRemove === account.id ? (
                      <div role="group" aria-label={`Remove ${account.email || 'account'}?`} className="space-y-2 py-1">
                        <p className="text-sm text-ink-soft">
                          Remove <span className="font-medium text-ink break-all">{account.email || 'this account'}</span>? Its calendars leave this app. Nothing changes in Google Calendar, and you can link it again later.
                        </p>
                        <div className="flex justify-end gap-2">
                          <button type="button" ref={keepRef} className={outlineButton} onClick={() => setConfirmRemove(null)} disabled={removing}>
                            Keep account
                          </button>
                          <button type="button" className={accentButton} onClick={() => remove(account)} disabled={removing}>
                            {removing ? 'Removing…' : 'Remove account'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex justify-end">
                        {isPrimary ? (
                          <button type="button" className={quietButton} onClick={onSignOut}>
                            <LogOut size={14} aria-hidden="true" />
                            Sign out
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={quietButton}
                            disabled={Boolean(busy)}
                            onClick={() => { setStatus({ kind: '', text: '' }); setConfirmRemove(account.id); }}
                          >
                            Remove account
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ) : null}
              </section>
            );
          })}

          <p className="text-xs text-muted px-1">
            Only checked calendars appear in your schedule and chat. Changing the selection starts a new chat.
          </p>
          <p
            role={status.kind === 'error' ? 'alert' : 'status'}
            className={`text-sm px-1 ${status.kind === 'error' ? 'text-[#6B2E17]' : 'text-ink-soft'}`}
          >
            {status.text}
          </p>
        </div>

        <div className="sticky bottom-0 sm:static border-t border-line bg-paper px-4 py-3 sm:rounded-b-2xl">
          {canLink ? (
            <>
              <button
                type="button"
                onClick={() => connect('link')}
                disabled={!gisReady || Boolean(busy)}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-dashed border-ink-soft/40 bg-surface px-4 py-3 text-sm font-medium text-ink hover:border-accent hover:text-accent transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                <Plus size={16} aria-hidden="true" />
                {busy === 'link' ? 'Waiting for Google…' : 'Link another Google account'}
              </button>
              <p className="hidden sm:block mt-2 text-xs text-muted text-center">
                {gisReady
                  ? 'A Google window opens so you can pick the account and allow calendar access.'
                  : 'Loading Google sign-in…'}
              </p>
            </>
          ) : demo ? (
            <p className="text-sm text-muted">
              {phone && <button type="button" onClick={onSignOut} className={outlineButton}>Exit demo</button>}{' '}
              This is a sample calendar. <a href="/" className="text-[#983B20] underline underline-offset-2 hover:brightness-90">Sign in with Google</a> to see your own calendars.
            </p>
          ) : (
            <p className="text-xs text-muted">Account linking is unavailable on this server. Your calendar choices are saved on this device.</p>
          )}
        </div>
      </Dialog>
    </div>
  );
};

export default CalendarList;
