import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { runDigest } from './lib/digest.js';
import { istDate, istDayRange } from './lib/day.js';
import { parseEnquiry } from './lib/validate.js';
import { requireSchedulerSecret } from './lib/scheduler-auth.js';

const TEAMS = ['sales', 'accounts'];

export function createApp({
  db,
  mailer = createMailer(db),
  clock = () => new Date(),
  digestSecret = process.env.DIGEST_SECRET,
} = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Returns the lead only if this user is allowed to see it.
  function findVisibleLead(user, id) {
    const scope = leadScope(user);
    return db.prepare(`SELECT * FROM leads WHERE leads.id = ? AND (${scope.where})`).get(Number(id), ...scope.params);
  }

  // Public enquiry form.
  app.post('/api/leads', async (req, res) => {
    const { value: enquiry, error } = parseEnquiry(req.body);
    if (error) return res.status(400).json({ error });
    const { name, email, phone, message, submissionId } = enquiry;
    const leadTeam = TEAMS.includes(req.body.team) ? req.body.team : 'sales';

    // Save first, so an email problem can never lose an enquiry. The unique index on
    // submission_id makes a repeated Send a no-op, even across several copies of the API.
    const insert = db.prepare(
      `INSERT INTO leads (name, email, phone, message, team, submission_id) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (submission_id) WHERE submission_id IS NOT NULL DO NOTHING
       RETURNING id`,
    );
    const fields = [name, email, phone, message, leadTeam];
    let inserted = insert.get(...fields, submissionId);

    if (!inserted) {
      const existing = db.prepare('SELECT * FROM leads WHERE submission_id = ?').get(submissionId);
      const same = [existing.name, existing.email, existing.phone, existing.message, existing.team];
      if (same.every((value, i) => value === fields[i])) {
        return res.status(200).json({ id: existing.id, duplicate: true });
      }
      // Same id but different content: a client form reused it, or the visitor edited and
      // resent. Keep the enquiry rather than silently dropping it.
      inserted = insert.get(...fields, null);
    }

    // Awaited on purpose: an idle Lambda copy is frozen, so background work could be lost.
    try {
      await mailer.send({
        to: email,
        subject: 'Thanks for your enquiry',
        body: `Hi ${name}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
      });
    } catch (err) {
      console.error(`Thank-you email failed for lead ${inserted.id} (${err.code ?? err.name})`);
    }

    res.status(201).json({ id: inserted.id });
  });

  // Counted from the database so that every copy of the API gives the same answer.
  app.get('/api/stats', (req, res) => {
    const { start, end } = istDayRange(istDate(clock()));
    const { count } = db
      .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?')
      .get(start.toISOString(), end.toISOString());
    res.json({ leadsToday: count });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    // One query for the whole list: each database query is a network round trip.
    const rows = db
      .prepare(
        `SELECT leads.*, users.name AS owner_name,
                (SELECT COUNT(*) FROM notes WHERE notes.lead_id = leads.id) AS notes_count
         FROM leads LEFT JOIN users ON users.id = leads.owner_id
         WHERE ${scope.where}
         ORDER BY leads.created_at DESC, leads.id DESC`,
      )
      .all(...scope.params);

    res.json(rows);
  });

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const lead = findVisibleLead(req.user, req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(
        `SELECT notes.id, notes.content AS text, notes.created_at, users.name AS author
         FROM notes JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ? ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'Note text is required' });
    const lead = findVisibleLead(req.user, req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST. The response carries no lead details.
  app.post('/api/internal/digest', requireSchedulerSecret(digestSecret), async (req, res) => {
    const { date, count } = await runDigest(db, mailer, clock());
    res.json({ date, count });
  });

  // Answer errors such as malformed JSON in the same shape as the rest of the API.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status ?? 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'Something went wrong' : 'Invalid request' });
  });

  return app;
}
