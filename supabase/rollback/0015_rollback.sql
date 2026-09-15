-- ---------------------------------------------------------------------------
-- Rollback for 0015_journal_images_and_provider_entries.sql
--
-- NOT in supabase/migrations/ on purpose: `supabase db push` applies every .sql
-- in that directory in sorted order and reads the version from the numeric
-- prefix, so a rollback filed there would be version 0015 too and would undo
-- its own migration on the very next deploy. Same reasoning as
-- 0001_rollback.sql, 0009_rollback.sql, 0012_rollback.sql, 0013_rollback.sql
-- and 0014_rollback.sql. Paste this into the SQL Editor by hand, on purpose,
-- or not at all.
--
-- ═══════════════════════════════════════════════════════════════════════════
-- READ THIS BEFORE RUNNING ANY OF IT
--
-- 0015 is the only migration in this project whose rollback DESTROYS TRADER
-- DATA rather than merely reverting a shape. Sections 1 and 2 below delete a
-- trader's uploaded chart images and their journal entries. Neither is
-- recoverable from anything else in the schema, because neither exists
-- anywhere else: the images are bytes only Storage holds, and a
-- provider-sourced journal entry carries the trader's own notes, rules and
-- adherence review, which the broker never had and cannot re-supply.
--
-- The sections are ordered least destructive first and are INDEPENDENT of each
-- other except where stated. Run the smallest one that fixes your problem. In
-- almost every case that is §4 or §5 alone.
--
-- IF A DEPLOY IS BROKEN AND YOU DO NOT KNOW WHY, START WITH §5.
-- Turning the preference off (§5, first statement) stops the importer running
-- for anybody, immediately, and destroys nothing. That is usually the whole
-- fix, and it leaves every diagnostic intact.
-- ═══════════════════════════════════════════════════════════════════════════


-- ---------------------------------------------------------------------------
-- §5 (FIRST, because it is the one you probably want)
-- Stop the importer without reverting anything.
--
-- The first statement is reversible, instant, and destroys nothing: with the
-- preference false everywhere, no browser will import another trade. Entries
-- already filed stay. Use this to stop a bad importer while you work out what
-- went wrong.
--
-- The second statement drops the column, which loses every trader's opt-in
-- choice. Only run it if you are actually reverting the feature — they will
-- each have to turn it back on.
-- ---------------------------------------------------------------------------

update public.profiles set auto_journal_provider_trades = false;

-- alter table public.profiles drop column if exists auto_journal_provider_trades;


-- ---------------------------------------------------------------------------
-- §4 — the indexes. Reversible, destroys nothing, but read the warning.
--
-- Dropping `journal_entries_provider_position_key` removes the ONLY thing
-- preventing a re-sync from filing the same closed trade twice. The service
-- layer also dedupes on read, but that check cannot be correct under
-- concurrency — two tabs both read an empty journal and both insert. That race
-- is exactly what this index exists to lose safely.
--
-- So: do not drop this index as a way of unblocking an import that is hitting
-- 23505. A 23505 here means the row is already journalled and the importer is
-- supposed to treat it as a skip. If it is surfacing as an error instead, the
-- bug is in the service's error handling, not in the constraint.
-- ---------------------------------------------------------------------------

-- drop index if exists public.journal_entries_provider_position_key;
-- drop index if exists public.journal_entries_source_idx;


-- ---------------------------------------------------------------------------
-- §3 — the Storage bucket and its policies. DESTROYS UPLOADED IMAGES.
--
-- ORDER MATTERS AND IT IS THE OPPOSITE OF THE MIGRATION'S.
-- 0015 creates the bucket and its policies in one transaction so that a policy
-- failure cannot leave an unguarded bucket. Reverting has the mirror hazard:
-- dropping the four policies while the bucket still holds objects leaves those
-- objects unreachable by their owners but still present and still billed, and
-- a later re-run of 0015 would re-expose them to whoever the new policies let
-- in. So EMPTY THE BUCKET FIRST, then delete the bucket, then drop the
-- policies. If you stop halfway, stop after the delete, never after the policy
-- drops.
--
-- `delete from storage.objects` does NOT free the underlying bytes on every
-- Supabase storage backend — it removes the metadata row. Prefer emptying the
-- bucket through the Storage API or the dashboard, which deletes both. The
-- statement is written here because the SQL Editor is where you will be, and
-- because a metadata row with no policy is the specific state to avoid.
--
-- THERE IS NO BACKUP OF THESE IMAGES. A trader's annotated chart from the day
-- they took a trade cannot be reconstructed. Export first if there is any
-- chance the revert is temporary.
-- ---------------------------------------------------------------------------

-- delete from storage.objects where bucket_id = 'journal-images';
-- delete from storage.buckets where id = 'journal-images';
--
-- drop policy if exists "journal images are readable by their owner"  on storage.objects;
-- drop policy if exists "journal images are writable by their owner"  on storage.objects;
-- drop policy if exists "journal images are updatable by their owner" on storage.objects;
-- drop policy if exists "journal images are deletable by their owner" on storage.objects;


-- ---------------------------------------------------------------------------
-- §2 — journal_entry_images. DESTROYS THE ATTACHMENT RECORDS.
--
-- Run AFTER §3, not before. The rows are the only index of which object
-- belongs to which entry; drop the table first and the objects in Storage
-- become unattributable, so you can no longer tell whose they are or which
-- trade they illustrated, and §3's targeted cleanup is no longer possible.
-- ---------------------------------------------------------------------------

-- drop table if exists public.journal_entry_images;


-- ---------------------------------------------------------------------------
-- §1 — the journal_entries columns. THIS IS THE DESTRUCTIVE ONE.
--
-- Dropping `source` and the two provider ids is not a shape change. It is the
-- deletion of the only record of which entries came from a broker, which means
-- afterwards you cannot find them again to remove them, and you cannot tell a
-- trader which of their entries the importer created. Every subsequent re-run
-- of the importer will re-file all of them, because the dedupe key is gone.
--
-- IF WHAT YOU ACTUALLY WANT IS "UNDO THE IMPORT", DO NOT DROP THE COLUMNS.
-- Delete the imported rows first, while you can still identify them, and leave
-- the columns in place:
--
--     -- inspect before deleting
--     select count(*), provider_account_id
--       from public.journal_entries
--      where source = 'provider'
--      group by provider_account_id;
--
--     -- then, if that is really what you want:
--     -- delete from public.journal_entries where source = 'provider';
--
-- That deletion cascades to trade_adherence (0001:212) and
-- adherence_violations (0001:237), which is correct — those are derived from
-- the entry — and it also cascades to journal_entry_images, which is NOT
-- necessarily what you want: a trader may have attached their own chart to an
-- imported trade, and that image is their work, not the broker's. Check for
-- them before deleting:
--
--     select count(*) from public.journal_entry_images i
--       join public.journal_entries e on e.id = i.entry_id
--      where e.source = 'provider';
--
-- Dropping the columns below leaves every imported row in place, indelibly
-- mixed in with the trader's hand-written ones. That is a worse end state than
-- either keeping the feature or deleting the rows first, and it is why these
-- statements are commented out and last.
-- ---------------------------------------------------------------------------

-- alter table public.journal_entries drop column if exists provider_position_external_id;
-- alter table public.journal_entries drop column if exists provider_account_id;
-- alter table public.journal_entries
--   drop constraint if exists journal_entries_source_check;
-- alter table public.journal_entries drop column if exists source;


-- ---------------------------------------------------------------------------
-- WHAT THIS FILE DELIBERATELY DOES NOT REVERT
--
-- `journal_entries.screenshot_path` is untouched here because 0015 did not
-- create it — it has existed since 0001:203, dormant, and 0015 only added a
-- comment saying so. Nothing to roll back.
--
-- The comments 0015 added to columns and tables are left in place. They
-- describe things that may no longer exist after a full revert, which is
-- untidy, but a `comment on column` for a dropped column disappears with the
-- column and the rest are harmless. Cleaning them up is not worth another
-- statement in a file whose every line is a hazard.
-- ---------------------------------------------------------------------------
