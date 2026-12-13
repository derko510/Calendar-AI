export function calendarLabel(calendar) {
  const { summary, accountEmail } = calendar;
  return accountEmail && accountEmail !== summary ? `${summary} (${accountEmail})` : summary;
}

export function destinations(calendars, visible, ownerId) {
  const choices = calendars.filter(c => c.writable && visible.has(c.id));
  const preferred = choices.find(c => c.primary && c.accountId === ownerId);
  return preferred ? [preferred, ...choices.filter(c => c !== preferred)] : choices;
}

// A recurring series shares an iCalUID. Its instances must stay distinct.
export function inviteKey(event) {
  if (!event.iCalUID) return event.id;
  const occurrence = event.originalStartTime || event.start;
  const time = occurrence?.dateTime;
  const stamp = time && Number.isFinite(Date.parse(time)) ? Date.parse(time) : time || occurrence?.date;
  return JSON.stringify([event.iCalUID, stamp ?? event.id]);
}
