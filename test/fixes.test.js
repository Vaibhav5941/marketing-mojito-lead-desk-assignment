import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { digestWindow, runDigest } from '../server/lib/digest.js';
import { startTestServer, addUser } from './helpers.js';

// Production runs on Lambda, whose clock is UTC. Run the tests the same way on every machine.
process.env.TZ = 'UTC';

const enquiry = { name: 'Test Person', email: 'test@mail.example', message: 'Hello' };
const send = (t, body) => t.request('/api/leads', { method: 'POST', body });
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

// Every test gets its own server and closes it, even when an assertion fails.
function withServer(name, fn, options) {
  test(name, async () => {
    const t = await startTestServer(options);
    try {
      await fn(t);
    } finally {
      await t.close();
    }
  });
}

function addLead(db, { team = 'sales', ownerId = null, createdAt = new Date().toISOString(), name = 'Lead' } = {}) {
  return Number(
    db
      .prepare('INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, 'l@mail.example', 'Hi', team, ownerId, createdAt).lastInsertRowid,
  );
}

// ----- Duplicate submissions -----

withServer('repeated Send creates one lead and one email', async (t) => {
  const body = { ...enquiry, submission_id: 'abc' };
  const results = await Promise.all([send(t, body), send(t, body), send(t, body)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 201]);
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(count(t.db, 'leads'), 1);
  assert.equal(count(t.db, 'outbox'), 1);
});

withServer('enquiries without a submission id are not merged', async (t) => {
  await send(t, enquiry);
  await send(t, { ...enquiry, submission_id: '' });
  await send(t, enquiry);
  assert.equal(count(t.db, 'leads'), 3);
});

withServer('a reused submission id with different content does not lose the enquiry', async (t) => {
  const first = await send(t, { ...enquiry, submission_id: 'reused' });
  const second = await send(t, { ...enquiry, email: 'other@mail.example', submission_id: 'reused' });
  assert.equal(second.status, 201);
  assert.notEqual(second.body.id, first.body.id);
  assert.equal(count(t.db, 'leads'), 2);
});

// ----- Leads today -----

test('two copies of the API report the same "leads today"', async () => {
  const t = await startTestServer();
  const server = createApp({ db: t.db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    await send(t, enquiry);
    const other = await (await fetch(`http://127.0.0.1:${server.address().port}/api/stats`)).json();
    assert.deepEqual((await t.request('/api/stats')).body, { leadsToday: 1 });
    assert.deepEqual(other, { leadsToday: 1 });
  } finally {
    server.close();
    await t.close();
  }
});

withServer(
  '"leads today" uses the IST day',
  async (t) => {
    addLead(t.db, { createdAt: '2026-12-23T18:29:59.999Z' }); // 23:59 IST on the 23rd
    addLead(t.db, { createdAt: '2026-12-23T18:30:00.000Z' }); // 00:00 IST on the 24th
    assert.deepEqual((await t.request('/api/stats')).body, { leadsToday: 1 });
  },
  { clock: () => new Date('2026-12-23T19:00:00Z') },
);

// ----- Daily summary -----

test('summary window is exactly the previous IST day', () => {
  const { ymd, start, end } = digestWindow(new Date('2026-12-24T03:30:00Z'));
  assert.equal(ymd, '2026-12-23');
  assert.equal(start.toISOString(), '2026-12-22T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-12-23T18:30:00.000Z');
});

test('summary window handles a year boundary', () => {
  assert.equal(digestWindow(new Date('2027-01-01T03:30:00Z')).ymd, '2026-12-31');
});

test('summary includes early-morning leads and emails the sales head', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addLead(db, { name: 'before', createdAt: '2026-12-22T18:29:59.999Z' });
  addLead(db, { name: 'midnight', createdAt: '2026-12-22T18:30:00.000Z' });
  addLead(db, { name: 'late', createdAt: '2026-12-23T18:29:59.999Z' });
  addLead(db, { name: 'after', createdAt: '2026-12-23T18:30:00.000Z' });
  const sent = [];
  const mailer = { send: async (mail) => sent.push(mail) };

  const result = await runDigest(db, mailer, new Date('2026-12-24T03:30:00Z'));

  assert.deepEqual(result.leads.map((l) => l.name), ['midnight', 'late']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'sales-head@leaddesk.example');
  assert.match(sent[0].body, /^2 new leads on 2026-12-23:/);
});

const SECRET = 'test-only-secret-0123456789-abcdefghij';
const runSummary = (t, authorization, extra = {}) =>
  t.request('/api/internal/digest', {
    method: 'POST',
    headers: { ...(authorization ? { authorization } : {}), ...extra },
  });

withServer(
  'summary with no leads still sends an email',
  async (t) => {
    const res = await runSummary(t, `Bearer ${SECRET}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 0);
    assert.match(t.db.prepare('SELECT body FROM outbox').get().body, /^No new leads on /);
  },
  { digestSecret: SECRET },
);

withServer(
  'summary endpoint rejects callers without the secret and sends nothing',
  async (t) => {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addLead(t.db);
    const attempts = [undefined, 'Bearer wrong', SECRET, `Bearer ${SECRET}x`, `Basic ${SECRET}`];
    for (const authorization of attempts) {
      const res = await runSummary(t, authorization);
      assert.equal(res.status, 401, authorization);
      assert.deepEqual(res.body, { error: 'Not authorised' });
    }
    // Claiming to be the admin does not help.
    assert.equal((await runSummary(t, undefined, { 'x-user-id': '1' })).status, 401);
    assert.equal(count(t.db, 'outbox'), 0);
  },
  { digestSecret: SECRET },
);

for (const [label, digestSecret] of [['no', ''], ['a too short', 'short']]) {
  withServer(
    `summary endpoint is disabled with ${label} server secret`,
    async (t) => {
      for (const authorization of [undefined, 'Bearer ', `Bearer ${digestSecret}`]) {
        assert.equal((await runSummary(t, authorization)).status, 503);
      }
      assert.equal(count(t.db, 'outbox'), 0);
    },
    { digestSecret },
  );
}

withServer(
  'summary response contains no lead names or addresses',
  async (t) => {
    addLead(t.db, { name: 'Private Person', createdAt: '2026-12-23T06:00:00.000Z' });
    const res = await runSummary(t, `Bearer ${SECRET}`);
    assert.deepEqual(res.body, { date: '2026-12-23', count: 1 });
  },
  { digestSecret: SECRET, clock: () => new Date('2026-12-24T03:30:00Z') },
);

// ----- Access control -----

withServer('each role sees only the leads it should', async (t) => {
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  const unassigned = addLead(t.db);
  const mine = addLead(t.db, { ownerId: 4 });
  const colleagues = addLead(t.db, { ownerId: 2 });
  const accounts = addLead(t.db, { team: 'accounts' });
  const ids = async (userId) => (await t.request('/api/leads', { userId })).body.map((l) => l.id).sort((a, b) => a - b);

  assert.deepEqual(await ids(1), [unassigned, mine, colleagues, accounts]);
  assert.deepEqual(await ids(2), [unassigned, mine, colleagues]);
  assert.deepEqual(await ids(3), [accounts]);
  assert.deepEqual(await ids(4), [unassigned, mine]);

  for (const [userId, leadId] of [[2, accounts], [4, accounts], [4, colleagues], [3, mine]]) {
    assert.equal((await t.request(`/api/leads/${leadId}`, { userId })).status, 404);
    const note = await t.request(`/api/leads/${leadId}/notes`, { method: 'POST', userId, body: { text: 'x' } });
    assert.equal(note.status, 404);
  }
  assert.equal(count(t.db, 'notes'), 0);
  assert.equal((await t.request(`/api/leads/${mine}`, { userId: 4 })).status, 200);
});

withServer('lead routes require a signed-in user', async (t) => {
  const id = addLead(t.db);
  assert.equal((await t.request('/api/leads')).status, 401);
  assert.equal((await t.request(`/api/leads/${id}`, { userId: 99 })).status, 401);
});

// ----- Migrations -----

// A database that has only had the given migrations, like production before this release.
function databaseAt(files) {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-'));
  const source = new URL('../server/migrations/', import.meta.url);
  for (const file of readdirSync(source)) {
    if (files.includes(file.slice(0, 3))) copyFileSync(new URL(file, source), join(dir, file));
  }
  const db = openDb(':memory:');
  migrate(db, dir);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  return db;
}

test('notes written before the content column get their text back', () => {
  const db = databaseAt(['001', '002']);
  const id = addLead(db);
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, 1, ?)').run(id, 'old note');
  migrate(db);
  assert.equal(db.prepare('SELECT content FROM notes').get().content, 'old note');
});

test('unique submission id migration keeps existing duplicate leads and their notes', () => {
  const db = databaseAt(['001', '002', '003']);
  const first = addLead(db);
  const second = addLead(db);
  db.prepare("UPDATE leads SET submission_id = 'same'").run();
  db.prepare("INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, 1, 'n', 'n')").run(second);
  migrate(db);
  const rows = db.prepare('SELECT id, submission_id FROM leads ORDER BY id').all();
  assert.deepEqual(rows.map((r) => [r.id, r.submission_id]), [[first, 'same'], [second, null]]);
  assert.equal(count(db, 'notes'), 1);
});

test('a failing migration is rolled back completely', () => {
  const db = databaseAt(['001', '002', '003']);
  addLead(db);
  addLead(db);
  db.prepare("UPDATE leads SET submission_id = 'same'").run();
  // Make the last statement of 005 fail, after its two updates have run.
  db.exec('CREATE INDEX leads_submission_id ON leads (name)');
  assert.throws(() => migrate(db), /005_submission_id_unique/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM leads WHERE submission_id = 'same'").get().n, 2);
});

// ----- Lead list -----

test('lead list uses a fixed number of queries', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const ids = Array.from({ length: 50 }, () => addLead(db, { ownerId: 1 }));
  db.prepare("INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, 1, 'n', 'n')").run(ids[0]);
  let queries = 0;
  const counted = { prepare: (sql) => (queries++, db.prepare(sql)) };
  const server = createApp({ db: counted }).listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/leads`;
    const rows = await (await fetch(url, { headers: { 'x-user-id': '1' } })).json();
    assert.equal(rows.length, 50);
    assert.equal(queries, 2); // the signed-in user, then the list
    const noted = rows.find((r) => r.id === ids[0]);
    assert.deepEqual([noted.owner_name, noted.notes_count], ['User 1', 1]);
  } finally {
    server.close();
  }
});

// ----- Email failure and invalid input -----

test('an email outage does not lose the enquiry', async (context) => {
  context.mock.method(console, 'error', () => {});
  const db = openDb(':memory:');
  migrate(db);
  const mailer = { send: async () => Promise.reject(new Error('provider down')) };
  const server = createApp({ db, mailer }).listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(enquiry),
    });
    assert.equal(res.status, 201);
    assert.equal(count(db, 'leads'), 1);
  } finally {
    server.close();
  }
});

withServer('invalid enquiries get 400 and save nothing', async (t) => {
  const bad = [
    {},
    { ...enquiry, name: 5 },
    { ...enquiry, name: '   ' },
    { ...enquiry, email: '@' },
    { ...enquiry, email: ['a@mail.example'] },
    { ...enquiry, message: 'x'.repeat(5001) },
    { ...enquiry, phone: { a: 1 } },
    { ...enquiry, submission_id: {} },
  ];
  for (const body of bad) assert.equal((await send(t, body)).status, 400, JSON.stringify(body).slice(0, 80));
  assert.equal(count(t.db, 'leads'), 0);
  assert.equal(count(t.db, 'outbox'), 0);
});

withServer('optional fields and unknown team are handled', async (t) => {
  assert.equal((await send(t, { ...enquiry, phone: 9812345678, team: 'nope' })).status, 201);
  const lead = t.db.prepare('SELECT phone, team FROM leads').get();
  assert.deepEqual([lead.phone, lead.team], ['9812345678', 'sales']);
});

withServer('notes reject non-text and accept text', async (t) => {
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const id = addLead(t.db);
  const add = (text) => t.request(`/api/leads/${id}/notes`, { method: 'POST', userId: 1, body: { text } });
  assert.equal((await add(5)).status, 400);
  assert.equal((await add('  ')).status, 400);
  assert.equal((await add(' called ')).status, 201);
  assert.equal((await t.request(`/api/leads/${id}`, { userId: 1 })).body.notes[0].text, 'called');
});
