-- ===========================================================================
-- 0015 — pictures on journal entries, and a journal entry that knows where it
-- came from.
--
-- Run after 0014. Three changes that travel together because they are one
-- feature from the trader's side — journalling a trade properly — and because
-- the third is what keeps the second safe to run twice:
--   1. journal_entries learns its own provenance, and gains the broker keys a
--      synced trade is identified by.
--   2. a partial unique index makes importing a broker's closed trade
--      idempotent in the database rather than in the browser.
--   3. journal_entry_images, plus a PRIVATE Storage bucket, so a trader can
--      attach the chart they were looking at.
--
-- Idempotent. Every add carries `if not exists`, every index and policy is
-- dropped before it is created, and the bucket insert carries `on conflict do
-- nothing`. Re-running this file against a project that already has it changes
-- nothing.
--
-- WHAT THIS WIDENS, STATED PLAINLY
-- It creates one new table with the same `own rows` policy every other
-- user-owned table here carries, and four policies on `storage.objects`
-- scoped to a single new bucket. It relaxes nothing that already exists: no
-- existing policy is dropped, altered or re-created, and the tables that
-- deliberately run RLS-enabled-with-no-policy — provider_credentials
-- (0008:1271-1274), connector_devices and connector_pairings (0012:247-258) —
-- are not touched.
--
-- WHY THE BUCKET AND ITS POLICIES ARE IN THE SAME TRANSACTION AS EACH OTHER
-- `supabase db push` runs a migration file in a transaction. If the four
-- `storage.objects` policies cannot be created — that table is owned by
-- `supabase_storage_admin` and the migration role's rights over it are a
-- property of the project, not of this file — the bucket creation rolls back
-- with them. So the failure mode is "no bucket", never "a bucket nobody is
-- guarding". That ordering is the whole reason they are not split into two
-- migrations.
--
-- It is belt-and-braces in any case: the bucket is created with
-- `public = false`, Supabase ships `storage.objects` with RLS enabled, and a
-- private bucket with no matching policy denies everyone. Both the presence of
-- the policies and their absence fail closed. What the policies add is the
-- ability for the owner — and only the owner — to get in.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 1. journal_entries.source — where the row came from.
--
-- Until now every journal entry looked identical in the schema regardless of
-- whether a trader typed it, uploaded it in a CSV, or a broker reported it.
-- That was tolerable while only the first two existed, because both were the
-- trader's own assertion about their own trade. It stops being tolerable the
-- moment a row's prices and P&L are the *broker's* record: an edit screen that
-- cannot tell the difference cannot warn that it is about to overwrite one.
--
-- CHECKED TEXT RATHER THAN A NEW ENUM TYPE
-- The same choice 0008 made for its status columns. An enum value cannot be
-- removed in Postgres and adding one could not be done inside a transaction
-- until 12; a check constraint is alterable by an ordinary migration. Three
-- values with a fourth plausible later is exactly the case where that matters.
--
-- `default 'manual'`, AND WHAT THAT DOES AND DOES NOT CLAIM ABOUT OLD ROWS
-- Every row written before this migration gets `'manual'`. For a CSV import
-- that is not strictly true, and it is worth being exact about why it is still
-- the right default rather than pretending otherwise: the schema never recorded
-- the distinction, so there is nothing to recover it from. `tradeImport.ts`
-- writes `Ticket <n>` into `notes` and a regex over prose is a guess, not a
-- provenance record.
--
-- What the default IS guaranteed to get right is the only value with
-- consequences. No pre-0015 row can be `'provider'`, because nothing in the
-- codebase could produce one until this migration existed. So on a historical
-- row `'manual'` should be read as "not from the broker importer", which is
-- certainly true, rather than "definitely typed by hand", which is merely
-- probable. Every behaviour keyed off this column keys off `'provider'`.
-- ---------------------------------------------------------------------------

alter table public.journal_entries
  add column if not exists source text not null default 'manual';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'journal_entries_source_check'
  ) then
    alter table public.journal_entries
      add constraint journal_entries_source_check
      check (source in ('manual', 'import', 'provider'));
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 2. The broker keys: which synced account, and which position.
--
-- `provider_position_external_id` is MetaTrader's DEAL_POSITION_ID — the id
-- every deal belonging to one round turn shares, which is what
-- `buildProviderRoundTrips` in `src/lib/analysis/providerStats.ts` groups on.
-- It is text because it is somebody else's identifier and we do not get to
-- decide its shape; `provider_executions.external_id` (0008) is text for the
-- same reason.
--
-- `on delete set null` ON THE ACCOUNT REFERENCE, NOT CASCADE
-- Deleting a broker connection must not delete a trader's journal. The journal
-- is their own written record — notes, rules, what they were thinking — and a
-- trade they analysed in March does not stop having happened because they
-- disconnected that account in June. Cascade here would mean "remove
-- connection" silently destroys months of writing, which is the single worst
-- thing this schema could do to somebody. The entry survives, its numbers
-- survive, and it loses only the pointer to an account that no longer exists.
--
-- The consequence is deliberate and has to be lived with: after the account row
-- is gone, `provider_position_external_id` no longer has an account to be
-- unique within, so the index in §3 stops protecting those rows. Re-connecting
-- the same MT5 account creates a new `provider_accounts` row with a new uuid,
-- so a re-sync can file the same historical trade a second time. That is the
-- price of not cascading, it is the right side to err on, and §3 says where it
-- shows up.
-- ---------------------------------------------------------------------------

alter table public.journal_entries
  add column if not exists provider_account_id uuid
    references public.provider_accounts (id) on delete set null;

alter table public.journal_entries
  add column if not exists provider_position_external_id text;


-- ---------------------------------------------------------------------------
-- 3. Import idempotency, in the database.
--
-- PARTIAL, BECAUSE THE COLUMN IS NULL ON ALMOST EVERY ROW
-- A plain unique index over three columns would treat NULLs as distinct and so
-- permit unlimited manual entries, which is correct but means the index carries
-- an entry for every manual row it can never reject. `where
-- provider_position_external_id is not null` indexes only the rows the
-- constraint is about.
--
-- WHY A CONSTRAINT AND NOT JUST A READ-SIDE CHECK
-- `tradeImport.ts` already dedupes in the browser, by regex-scanning `notes`
-- for `Ticket <n>` (`existingKeys`, :407-421), and that is all it could do
-- because no column held the identifier. A read-then-write check cannot be
-- correct under concurrency: two tabs, or a page load racing a retry, both read
-- an empty journal and both insert. The trader gets every closed trade twice,
-- their win rate and expectancy are computed over duplicated rows, and nothing
-- errors. This index makes the second insert fail instead.
--
-- THE IMPORTER IS STILL EXPECTED TO DEDUPE ON READ
-- PostgREST cannot express a partial index in `on_conflict`, so the service
-- layer filters against what it has already filed and treats a `23505` from
-- this index as "already journalled, skip" rather than as an error. The read
-- check is the normal path; this is the one that holds when the read check
-- loses a race.
--
-- IT DOES NOT COVER EVERY CASE, AND HERE IS THE ONE IT MISSES
-- Per §2, an entry whose `provider_account_id` was nulled by a disconnect is no
-- longer constrained against the account it came from, so reconnecting the same
-- MT5 account can re-file those trades. Detecting that would mean keying off
-- the broker's own login instead of our account uuid, which would in turn mean
-- storing a broker account identifier on every journal row and keeping it
-- correct. Not worth it for a disconnect-and-reconnect, and written down so
-- that finding the duplicates later is a known limitation rather than a
-- mystery.
-- ---------------------------------------------------------------------------

drop index if exists public.journal_entries_provider_position_key;

create unique index journal_entries_provider_position_key
  on public.journal_entries (user_id, provider_account_id, provider_position_external_id)
  where provider_position_external_id is not null;

-- The importer's read path: "which broker positions have I already filed for
-- this account". Narrow and partial for the same reason as above.
drop index if exists public.journal_entries_source_idx;

create index journal_entries_source_idx
  on public.journal_entries (user_id, source, traded_at desc);


-- ---------------------------------------------------------------------------
-- 4. profiles.auto_journal_provider_trades — the opt-in.
--
-- On `profiles` because that is where this schema already keeps per-user
-- preferences: 0005 added the trading ones as columns here rather than making a
-- separate table, and 0010 and 0013 followed. A new table for one boolean would
-- be the odd one out.
--
-- `default false`, AND THE DEFAULT IS THE SAFE DIRECTION
-- A trader connecting MT5 has, typically, months of closed trades inside the
-- connector's history window. Importing them without being asked would drop
-- hundreds of rows into a journal that is supposed to be their own writing, and
-- would move every number on the analytics screen. Off by default means the
-- import is something a trader turns on, having been told how many entries it
-- is about to create.
--
-- It gates only whether entries are CREATED automatically. It is not a
-- visibility flag and turning it back off deletes nothing: entries already
-- filed are the trader's rows to keep or delete themselves.
-- ---------------------------------------------------------------------------

alter table public.profiles
  add column if not exists auto_journal_provider_trades boolean not null default false;


-- ---------------------------------------------------------------------------
-- 5. journal_entry_images — the attachment rows.
--
-- A CHILD TABLE RATHER THAN A COLUMN ON journal_entries
-- `screenshot_path text` has existed on journal_entries since 0001:203 and has
-- never been written or read by anything — `toJournalEntry` and
-- `toJournalEntryInsert` (`src/lib/supabase/rows.ts:562-616`) both skip it. It
-- is deliberately LEFT IN PLACE here: dropping a column is destructive and
-- unverifiable against production from this file, and a dormant column costs
-- nothing. It is not the mechanism this feature uses, for two reasons. It holds
-- one path where traders routinely have several charts per trade, and it has no
-- room for a caption, dimensions or an order. Widening it into a jsonb array
-- would put file metadata beyond the reach of a foreign key and of RLS.
--
-- `user_id` IS DENORMALISED ONTO THIS TABLE ON PURPOSE
-- It duplicates what `entry_id` already implies. It is here because the RLS
-- policy below must decide ownership without a join: a policy that reached
-- through to journal_entries would run a subquery per row, and more
-- importantly, on INSERT a `with check` that validates the parent requires a
-- readable parent — which is true here but makes the policy's correctness
-- depend on a second table's policy. `(select auth.uid()) = user_id` is one
-- comparison against a column on the row being written. The foreign key to
-- journal_entries keeps the two honest together.
--
-- `storage_path` IS UNIQUE ACROSS THE TABLE
-- One object, one row. Two rows pointing at one object means deleting either
-- entry removes the bytes the other still renders, and the broken-image that
-- results is indistinguishable from a storage outage. The uniqueness is global
-- rather than per-user because a path's first segment IS the user id, so two
-- users cannot collide without one of them having written outside their own
-- prefix — which the bucket policies in §6 forbid.
--
-- NOT NULL ON byte_size AND content_type, NULLABLE ON THE DIMENSIONS
-- The first two are known at upload time from the File itself, so there is no
-- honest reason for either to be absent. Width and height need the image
-- decoded, which the browser may fail at for a format it cannot render, and a
-- zero there would be a measurement rather than a missing one. Same reasoning
-- as 0014's commission and swap: NULL renders as unknown, 0 renders as a fact.
-- ---------------------------------------------------------------------------

create table if not exists public.journal_entry_images (
  id           uuid primary key default gen_random_uuid(),
  entry_id     uuid not null references public.journal_entries (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  storage_path text not null unique,
  caption      text not null default '',
  position     integer not null default 0,
  width        integer,
  height       integer,
  byte_size    bigint not null,
  content_type text not null,
  created_at   timestamptz not null default now(),
  check (byte_size > 0),
  check (position >= 0),
  check (char_length(caption) <= 500)
);

-- The only read this table gets: every image for one entry, in display order.
drop index if exists public.journal_entry_images_entry_idx;

create index journal_entry_images_entry_idx
  on public.journal_entry_images (entry_id, position);

alter table public.journal_entry_images enable row level security;

-- The same `own rows` policy, in the same subquery form, as every other
-- user-owned table in this schema. `(select auth.uid())` rather than bare
-- `auth.uid()` so the function is evaluated once per statement instead of once
-- per row — 0001:294-295 sets out the reasoning and every policy since has
-- followed it.
drop policy if exists "own rows" on public.journal_entry_images;

create policy "own rows" on public.journal_entry_images
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);


-- ---------------------------------------------------------------------------
-- 6. The `journal-images` bucket, and the four policies that guard it.
--
-- PRIVATE. `public = false` is the first of three independent reasons a
-- stranger cannot read a trader's charts, and it is the one that does not
-- depend on a policy being written correctly: a public bucket serves every
-- object at a guessable-shaped URL with no auth at all, and object keys are not
-- secrets. Private means the only route to the bytes is a signed URL minted for
-- an authenticated caller, which is why `journal_entry_images.storage_path`
-- stores a key and never a URL.
--
-- THE PATH CONVENTION IS THE AUTHORISATION, SO IT IS STATED HERE
--     {user_id}/{uuid}.{ext}
-- `storage.foldername(name)` returns the path segments above the filename, so
-- `[1]` is the first segment. All four policies require it to equal the
-- caller's own uid as text. The effect: a trader may write, read, rename and
-- delete only inside a prefix named after themselves, and the check is on the
-- KEY rather than on any row, so it holds even for an object with no
-- journal_entry_images row yet.
--
-- That last property is why the path is flat under the user id rather than
-- nested under an entry id. An image is chosen while a trade is still being
-- typed, before the entry exists and therefore before it has an id. Uploading
-- first and recording the row when the entry saves is what makes the attach
-- control work on the create form as well as the edit form. The cost is that
-- abandoning a half-filled form can leave an object with no row — a few
-- kilobytes in the trader's own prefix, unreferenced and unreachable by anyone
-- else. Worth naming; not worth a temp-prefix-and-move dance to avoid.
--
-- LIMITS ARE SET ON THE BUCKET, NOT ONLY IN THE CLIENT
-- 5 MiB matches `MAX_IMAGE_BYTES` in `src/lib/services/chartVisionService.ts:47`
-- and the MIME list matches `acceptedImageTypes` there, deliberately, so the
-- app has one idea of what an acceptable image is. The difference is that these
-- are enforced by the Storage API: a client check is a courtesy to the user,
-- and this is the one a crafted request cannot talk its way past. `image/svg+xml`
-- is NOT in the list — an SVG is a script-bearing document, and one served back
-- to the uploader's own browser is a stored-XSS primitive rather than a chart.
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'journal-images',
  'journal-images',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/gif', 'image/webp']
)
on conflict (id) do nothing;

drop policy if exists "journal images are readable by their owner" on storage.objects;
drop policy if exists "journal images are writable by their owner" on storage.objects;
drop policy if exists "journal images are updatable by their owner" on storage.objects;
drop policy if exists "journal images are deletable by their owner" on storage.objects;

create policy "journal images are readable by their owner"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'journal-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "journal images are writable by their owner"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'journal-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- `update` is needed because the Storage API's upsert path issues one. Both
-- `using` and `with check` are required and both are the same test: `using`
-- decides which existing objects may be targeted, `with check` decides what
-- they may become. Omitting the second would let an owner rename an object into
-- somebody else's prefix.
create policy "journal images are updatable by their owner"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'journal-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'journal-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "journal images are deletable by their owner"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'journal-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );


-- ---------------------------------------------------------------------------
-- 7. Column documentation, so the next reader does not have to find this file.
-- ---------------------------------------------------------------------------

comment on column public.journal_entries.source is
  'Where the entry came from: manual (typed), import (CSV) or provider (built from broker deals). '
  'On rows predating migration 0015 this reads manual, which is guaranteed to mean "not from the '
  'broker importer" and only probably means "typed by hand" — the distinction was never stored.';

comment on column public.journal_entries.provider_position_external_id is
  'MetaTrader DEAL_POSITION_ID for the round turn this entry was built from. The import '
  'idempotency key, enforced by journal_entries_provider_position_key. Null on manual and CSV rows.';

comment on column public.journal_entries.screenshot_path is
  'DORMANT since 0001 and never read or written by the application. Superseded by '
  'journal_entry_images. Left in place because dropping a column is destructive; do not start '
  'writing it.';

comment on table public.journal_entry_images is
  'Charts attached to a journal entry. storage_path is an object key in the PRIVATE journal-images '
  'bucket, shaped {user_id}/{uuid}.{ext}, and never a URL — the first path segment is what the '
  'bucket policies authorise against.';
