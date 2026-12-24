-- 003 had its condition inverted (IS NOT NULL), so it copied nothing and notes
-- written before it show as blank. `body` still holds the text.
UPDATE notes SET content = body WHERE content IS NULL;
