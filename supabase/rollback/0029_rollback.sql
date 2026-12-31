-- Rollback for 0029 (SPR-09: account deletion evidence). LOCAL OR STAGING ONLY; never
-- production without a separate owner decision. 0029 has not been applied to production.
-- Undeploy the account-data function (or switch its UI off) first: it needs these objects.
--
-- REFUSES while deletion receipts exist: they are the only record of which deletions must be
-- re-applied after a restore. Export them, then opt in for this transaction:
--   set local fortaflow.rollback_discard_deletion_receipts = 'on';
do $$
begin
  if to_regclass('public.personal_data_registry') is not null then
    raise exception '0029 rollback refused: roll back 0032 first; it uses these objects.' using errcode = '55000';
  end if;
  if coalesce(current_setting('fortaflow.rollback_discard_deletion_receipts', true), '') <> 'on'
     and exists (select 1 from public.account_deletion_receipts) then
    raise exception '0029 rollback refused: account deletion receipts exist. Export them, then set fortaflow.rollback_discard_deletion_receipts = ''on''.'
      using errcode = '55000';
  end if;
end;
$$;
drop function if exists public.accounts_due_for_redeletion();
drop function if exists public.account_footprint(uuid);
drop table if exists public.account_deletion_receipts;
drop function if exists public.account_subject_digest(uuid);
