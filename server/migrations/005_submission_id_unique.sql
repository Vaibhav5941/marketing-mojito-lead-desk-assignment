-- One lead per form submission, enforced by the database because several copies of the API run at once.
-- Existing duplicate rows are kept (they may have notes); only the repeated submission_id is cleared.
UPDATE leads SET submission_id = NULL WHERE submission_id = '';
UPDATE leads SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND id NOT IN (SELECT MIN(id) FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id);
CREATE UNIQUE INDEX leads_submission_id ON leads (submission_id) WHERE submission_id IS NOT NULL;
