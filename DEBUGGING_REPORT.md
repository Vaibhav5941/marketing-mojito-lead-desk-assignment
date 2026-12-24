# Lead Desk debugging report

## Release status: NOT ready for public or production exposure

**Blocking limitation: the application has no authentication.** The server believes whatever `x-user-id` header it receives. Anyone who can reach the API can act as any user, including the admin, read every lead and its notes, and add notes. Team-level filtering (defect 4) is therefore **not a security boundary**. No substitute sign-in was added, because a home-made one would only hide the problem.

## Important: the six reported bugs were not provided

The brief mentions six user-reported problems. Their descriptions are not in the project files, comments or the repository's single commit. GitHub Issues could not be read from the debugging environment, and the repository's pull requests were deliberately not read.

The six defects below were **found by code audit and reproduced**. They are not confirmed to be the six reported ones. Please compare them with the original list.

## Architecture

| Part | What it is |
|---|---|
| Frontend | React 19 + Vite (`web/src`): dashboard, lead list, lead detail, enquiry form |
| Backend | Express 5 (`server/app.js`) |
| Database | SQLite through `node:sqlite`; numbered SQL migrations. Tables: `users`, `leads`, `notes`, `outbox` |
| Email | `server/lib/mailer.js`. Locally writes to `outbox`; no real provider is in the repository |
| Scheduled job | An external scheduler calls `POST /api/internal/digest` at 9:00 IST |
| Sign-in | None. The `x-user-id` header selects the user. The summary endpoint alone requires a scheduler secret |

**Data flow:** form -> `POST /api/leads` -> `leads` table -> thank-you email. The sales team reads `GET /api/leads`, filtered by role. The daily summary reads yesterday's leads and emails the sales head.

**API:** `GET /api/health`, `GET /api/users`, `POST /api/leads`, `GET /api/stats`, `GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`, `POST /api/internal/digest`.

## Checklist: six defects

| # | What a user would see | Where | Root cause | Status |
|---|---|---|---|---|
| 1 | The same enquiry appears several times, with several thank-you emails | `app.js`, schema, `EnquiryForm.jsx` | `submission_id` was stored but never checked | Fixed |
| 2 | "Leads today" changes between refreshes | `app.js` | Counter held in each server's memory | Fixed |
| 3 | Daily summary misses early-morning leads | `digest.js` | Window start depended on server time zone | Fixed |
| 4 | Managers and members see other teams' leads | `access.js`, `app.js` | Manager filter missing; single-lead routes had no check | Filtering fixed. **Not secure: users can be impersonated** |
| 5 | Old notes are blank | `003_notes_content.sql`, `seed.js` | Inverted `WHERE` condition | Fixed |
| 6 | Lead list is very slow | `app.js` | Two extra queries per lead | Fixed |

### 1. Duplicate enquiries
- **Reproduce:** send the same body with the same `submission_id` three times at once. Result: 3 leads, 3 emails.
- **Cause:** nothing used `submission_id`. The email was also sent before the save, leaving a gap between tap and record. The Send button stayed active.
- **Fix:** a unique index on `submission_id` (migration 005) and `INSERT ... ON CONFLICT DO NOTHING`. A repeat with the same content returns `200 {id, duplicate: true}` and sends no email. The same id with different content is saved as a new lead, so a form that reuses ids cannot lose enquiries. The button is disabled while sending.
- **Why in the database:** several copies of the API run at once, so a check in memory, or "look first, then insert", can be beaten by two requests arriving together.
- **Existing data:** duplicate rows are kept, because they may have notes. Only the repeated `submission_id` is cleared.

### 2. Wrong "Leads today"
- **Reproduce:** run two app instances on one database, submit to one, read `/api/stats` from both. Result: 1 and 0.
- **Cause:** the number lived in process memory. It was lost on restart and differed between Lambda copies. It also used the server's day, not the IST day.
- **Fix:** count from the database for the current IST day.

### 3. Daily summary misses leads
- **Reproduce:** with `TZ=UTC`, add leads at 02:00 and 12:00 IST yesterday and run the summary. Result: only 1 lead.
- **Cause:** the start time had no offset, so it was read in server local time. The README assumed a Mumbai Lambda uses IST. [AWS documents the default `TZ` as UTC](https://docs.aws.amazon.com/lambda/latest/dg/configuration-envvars.html) in any region, so the window began at 05:30 IST.
- **Fix:** both ends are explicit IST (`lib/day.js`), shared with the dashboard count.
- **Check in production:** if `TZ` had been set by some other means, this bug would not show there. The fix is correct either way.

### 4. Access filtering (not a security control)
This corrects what each selected user is shown. It does not stop anyone from selecting, or claiming to be, another user.
- **Reproduce:** as a sales manager, list leads: accounts leads appear. As a sales member, open an accounts lead by id (200) and add a note (201).
- **Cause:** managers shared the admin rule. The list was filtered, but the single-lead and note routes were not.
- **Fix:** managers are limited to their team, and all three routes use the same rule. A lead you may not see returns 404, so its existence is not revealed.

### 5. Blank notes
- **Reproduce:** apply migrations 001-002, add a note, apply 003. The note's text is `null`.
- **Cause:** `WHERE content IS NOT NULL` should have been `IS NULL`, so nothing was copied. The seed script also wrote only the old column.
- **Fix:** new migration 004 copies `body` into `content`. Migration 003 was not edited, as it has already run in production. No text was lost.

### 6. Slow lead list
- **Reproduce:** 400 leads with 10 ms added to every query: 802 queries, 8254 ms.
- **Cause:** one query per lead for the owner and another for the note count.
- **Fix:** a single query, plus indexes (migration 006). Same test: 2 queries, 24 ms.

## Two further problems fixed
- **Email outage lost the enquiry:** the send happened first, so a failure returned 500 and saved nothing. The lead is now saved first and a send failure is logged. The send is still awaited, because an idle Lambda copy is frozen and could drop background work.
- **Bad input:** a numeric name or object phone returned 500, and `@` was accepted as an email. Inputs are now type, format and length checked; malformed JSON returns a JSON 400.

`npm test` also failed on Node 22.24 (`node --test test/` could not find the folder). The script is now `node --test test/*.test.js`.

## Files modified

| File | Change |
|---|---|
| `server/app.js` | Fixes 1, 2, 4, 6; save-then-email; error handler; summary protection |
| `server/db.js` | Safe concurrent migration runs |
| `server/lib/access.js` | Manager scope |
| `server/lib/digest.js` | IST window |
| `server/lib/day.js` (new) | IST day helpers |
| `server/lib/validate.js` (new) | Enquiry validation |
| `server/lib/scheduler-auth.js` (new) | Scheduler secret check |
| `server/migrations/004`-`006` (new) | Notes backfill, unique submission id, indexes |
| `server/seed.js` | Write `content` for notes |
| `web/src/EnquiryForm.jsx` | Disable Send while sending |
| `web/src/Dashboard.jsx` | Removed the send-summary button |
| `test/fixes.test.js` (new), `test/helpers.js` | 23 new tests |
| `package.json` | Test command |
| `README.md` | Security warning, summary setup, time zone, deploy order |

**API behaviour changes:** the summary endpoint needs a secret and no longer returns `leads`; repeat submissions return 200; hidden leads return 404; stricter validation returns 400.

## Security review

### Findings

| # | Severity | Finding | State |
|---|---|---|---|
| S1 | Critical, blocking | No authentication. `x-user-id` is trusted, so any user can be impersonated | **Open** |
| S2 | High | Summary endpoint was open: it returned lead names and emails and sent an email on every call | Fixed |
| S3 | High | The public enquiry form emails any address given, including a visitor-chosen name of up to 200 characters. With no rate limit it can be used for spam or phishing | **Open** |
| S4 | Medium | `/api/users` (names, roles, teams) and `/api/stats` are public | **Open** |
| S5 | Medium | No rate limit or size limit per client on enquiries or notes (only per-field and 100 kB body limits) | **Open** |
| S6 | Low | In my first fix, a reused submission id silently discarded a different enquiry | Fixed |
| S7 | Low | In my first fix, mail provider error text, which can contain addresses, was logged | Fixed: only lead id and error type |
| S8 | Low | Local `npm run server` listens on all network interfaces, so others on the same network can reach it | **Open** |

Also checked: SQL values are bound as parameters (the only interpolated SQL is the fixed text from `access.js`); no `dangerouslySetInnerHTML` or `eval` in the app; a search for hardcoded keys, passwords and tokens in `server/` and `web/src/` found none; `npm audit` reports 0 vulnerabilities. This was a review by the author of the changes, not an independent audit or penetration test.

### S1: what has to happen before release
- Add real authentication: for example the company's single sign-on or an authentication service, with sessions or signed tokens verified on the server, replacing `x-user-id`. This is a product and infrastructure decision that the repository does not make.
- Until then, do not expose the app publicly. The enquiry form must be public, so at the gateway allow **only** `POST /api/leads` and the scheduler's `POST /api/internal/digest` from outside, and restrict every other route to a trusted network or VPN. This has not been configured or tested here.
- The app does not enforce this itself. If production is already reachable publicly, treat lead data as exposed and check the access logs.

### S2: summary endpoint
- It now requires `Authorization: Bearer $DIGEST_SECRET`. The secret comes from the environment and must be at least 32 characters.
- With no valid secret configured it is **disabled** (503). A wrong or missing header gets 401. Neither sends an email.
- The response is only `{date, count}`. The email to the sales head still lists names and emails.
- The dashboard's "send summary" button was **removed**: a browser cannot hold the secret, and `x-user-id` cannot prove who is clicking.
- This authenticates the scheduler only. It does not authenticate users, and it needs HTTPS. Anyone who obtains the secret can trigger the email.

**Action needed or the daily email stops:** set `DIGEST_SECRET` on the API, and make the scheduler send the header. If the scheduler cannot send headers, the endpoint stays unusable until another secure trigger is chosen.

## Migrations 004-006

| Migration | Review result |
|---|---|
| 004 notes backfill | Only fills empty `content` from `body`. Safe to repeat |
| 005 unique submission id | Keeps every row. Permanently clears the repeated or empty `submission_id` values, then adds the index. Runs in one transaction |
| 006 indexes | Adds two indexes. Writes wait while they are built |

Tested on a local copy built by the original code at 001-003 (400 leads, 399 notes), with duplicate and empty submission ids added:
- Row counts unchanged; blank notes 399 -> 0; integrity check `ok`; 0 foreign key violations; a second run applies nothing.
- A forced failure in 005 rolls back completely (automated test).
- **New code on the old schema: every enquiry fails (500).** Migrate first.
- **Old code on the new schema:** new enquiries work, but a repeated or empty `submission_id` returns 500.
- Running four migrations at once failed in 2 of 10 rounds before a fix to `db.js` (write lock, recheck, busy timeout), then 0 of 60. This used a local file, not the hosted database.

### Deploy order
1. Back up the database. Clearing duplicate ids cannot be undone without it.
2. Run `npm run migrate` once, as its own step.
3. Release the new code immediately afterwards.
4. Set `DIGEST_SECRET` and update the scheduler, then confirm the next summary arrives.

To roll back the code, first run `DROP INDEX leads_submission_id;`, otherwise the old code fails on repeats. The hosted database service's handling of transactions and locks was not tested.

## Verification results

Environment: Node 22.24, Linux. All results below are from the final code unless marked.

| Check | Result |
|---|---|
| `npm test` on a clean install of the packaged ZIP | 27 pass, 0 fail |
| Original 4 tests before changes, files run directly | 4 pass |
| Original `npm test` before changes | **Fail** (command error) |
| `npm run build` | Pass |
| `npm audit` | 0 vulnerabilities |
| Lint | Not available: no lint script |
| Live server, no `DIGEST_SECRET` | 503 |
| Live server, no header / wrong secret | 401 / 401 |
| Live server, correct secret | 200 `{"date":"2026-12-23","count":15}` |
| Live server, `x-user-id: 1` with no credentials | **200, all 400 leads returned (S1 confirmed)** |
| Browser (Chromium): dashboard has no send button, double-click Send, list, add note | Pass, no console errors |

## Remaining limitations (not fixed)

S1, S3, S4, S5 and S8 above are open. S1 blocks release.

**Other**
- Each authorised call to the summary endpoint sends another email (for example, scheduler retries).
- A failed thank-you email is logged but not retried. A failed summary returns an error but is not retried by the app.
- Forms that send no `submission_id` are not protected from duplicates.
- If a response is lost and the user edits the form before resending, both versions are saved.
- `npm run build` does not empty `dist/` (it is outside the Vite root). Delete it before building a release, or old bundles stay there.
- "Leads today" is company-wide and public, as before.
- On the lead page, a failed note save replaces the page with the error, and the Add note button can be double-clicked.
- The lead list has no paging.
- The real email provider, Lambda handler and embed code are not in the repository, so they were not tested. To test email safely, inspect the `outbox` table (see README). The hosted database was simulated with a 10 ms delay.
