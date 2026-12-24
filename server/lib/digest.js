import { istDate, istDayRange } from './day.js';

const SALES_HEAD = 'sales-head@leaddesk.example';

// The daily summary covers "yesterday" in India (IST).
export function digestWindow(now = new Date()) {
  const ymd = istDate(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  return { ymd, ...istDayRange(ymd) };
}

export async function runDigest(db, mailer, now = new Date()) {
  const { ymd, start, end } = digestWindow(now);
  const leads = db
    .prepare('SELECT id, name, email, team, created_at FROM leads WHERE created_at >= ? AND created_at < ? ORDER BY created_at')
    .all(start.toISOString(), end.toISOString());

  const lines = leads.map((l) => `- ${l.name} (${l.email}), ${l.team}`);
  const body = leads.length ? `${leads.length} new leads on ${ymd}:\n${lines.join('\n')}` : `No new leads on ${ymd}.`;
  await mailer.send({ to: SALES_HEAD, subject: `Lead summary for ${ymd}`, body });

  return { date: ymd, count: leads.length, leads };
}
