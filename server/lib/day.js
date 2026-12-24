// Business days are India (IST) calendar days, whatever time zone the server runs in.
// Timestamps are stored as UTC ISO strings, so the bounds are returned in that form.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function istDate(at) {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// Half-open range: start <= created_at < end.
export function istDayRange(ymd) {
  const start = new Date(`${ymd}T00:00:00+05:30`);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}
