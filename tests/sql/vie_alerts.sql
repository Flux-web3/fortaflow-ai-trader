-- ===========================================================================
-- FFR-070 (0026): VIE alerts, watchlists, recurrence history — database behaviour.
--
-- One transaction ending in ROLLBACK, run against a database at the latest migration
-- (scripts/local-supabase/stack.sh test). Every block raises on the first violation.
--
--   1. Tenant isolation (RLS): Bob sees, changes and deletes none of Alice's rows in any
--      0026 table; anon sees nothing and can write nothing.
--   2. Least privilege: authenticated cannot write events, evaluations, deliveries,
--      observations or runs, and cannot execute any server function.
--   3. Trusted ownership: Bob cannot attach an item or a rule to Alice's watchlist
--      (composite FK); vie_alert_apply derives the owner from the rule, never its input.
--   4. Constraints: MAVI fx venues/products, inverse perpetuals, non-in-app channels,
--      negative or malformed turnover, out-of-range thresholds and > 5 attempts refused.
--   5. Idempotency and dedupe: the same window applied twice is a replay; a second
--      "open" for the same episode, or a second OPEN episode for one rule and market, is
--      deduplicated; one delivery row per event.
--   6. Lifecycle: extend, invalidate, expiry (inline and by sweep); rule edits bump the
--      version and an evaluation computed under an older version is refused.
--   7. Delivery: claims are leased and counted, a stale finish is ignored, retries stop
--      at five, and suppression records its reason.
--   8. Retention: purge removes only unlinked evaluations past the window.
-- Real concurrency (separate sessions) is in tests/db/vie-alerts.test.ts.
-- ===========================================================================
\set alice 'cccccccc-0000-4000-8000-00000000a070'
\set bob   'cccccccc-0000-4000-8000-00000000b070'
begin;

insert into auth.users (id, email) values
  (:'alice', 'vie-alice@fortaflow.invalid'), (:'bob', 'vie-bob@fortaflow.invalid');
select set_config('vie.alice', :'alice', true), set_config('vie.bob', :'bob', true);

create function pg_temp.as_user(p uuid) returns void language plpgsql as $f$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p::text, ''), true);
  perform set_config('request.jwt.claims',
    case when p is null then json_build_object('role', 'anon')
         else json_build_object('sub', p, 'role', 'authenticated') end::text, true);
end $f$;
grant execute on function pg_temp.as_user(uuid) to anon, authenticated;

create function pg_temp.expect_error(label text, stmt text, expected text) returns void
language plpgsql as $f$
begin
  execute stmt;
  raise exception 'VIE FAIL: % — succeeded; expected an error containing "%"', label, expected;
exception
  when raise_exception then
    if sqlerrm like 'VIE FAIL:%' then raise; end if;
    if position(expected in sqlerrm) = 0 then
      raise exception 'VIE FAIL: % — raised "%"; expected "%"', label, sqlerrm, expected;
    end if;
  when others then
    if position(expected in sqlerrm) = 0 then
      raise exception 'VIE FAIL: % — raised "%"; expected "%"', label, sqlerrm, expected;
    end if;
end $f$;
grant execute on function pg_temp.expect_error(text, text, text) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Alice's data, created as Alice through RLS (the UI path).
-- ---------------------------------------------------------------------------
select pg_temp.as_user(:'alice');
set local role authenticated;
insert into public.vie_watchlists (id, user_id, name)
values ('aaaaaaaa-0070-4000-8000-000000000001', :'alice', 'Majors');
insert into public.vie_watchlist_items (watchlist_id, user_id, venue, product_type, venue_symbol, base_asset, quote_asset)
values ('aaaaaaaa-0070-4000-8000-000000000001', :'alice', 'binance', 'spot', 'BTCUSDT', 'BTC', 'USDT'),
       ('aaaaaaaa-0070-4000-8000-000000000001', :'alice', 'okx', 'spot', 'BTCUSDT', 'BTC', 'USDT'),
       ('aaaaaaaa-0070-4000-8000-000000000001', :'alice', 'bybit', 'linear_perpetual', 'BTCUSDT', 'BTC', 'USDT');
insert into public.vie_alert_rules (id, user_id, watchlist_id, name, timeframe, min_multiple, min_venues,
                                    cooldown_minutes, expiry_minutes, version)
values ('aaaaaaaa-0070-4000-8000-000000000002', :'alice', 'aaaaaaaa-0070-4000-8000-000000000001',
        'BTC 5m', '5m', 3, 2, 60, 30, 99);
reset role;

do $$
declare r record;
begin
  select version into r from public.vie_alert_rules where id = 'aaaaaaaa-0070-4000-8000-000000000002';
  if r.version <> 1 then raise exception 'VIE FAIL: a caller-supplied version (99) was kept: %', r.version; end if;
  if (select string_agg(instrument_id || '|' || market_key, ',' order by instrument_id)
        from public.vie_watchlist_items where user_id = current_setting('vie.alice')::uuid)
     <> 'binance:spot:BTCUSDT|spot:BTC/USDT,bybit:linear_perpetual:BTCUSDT|linear_perpetual:BTC/USDT,okx:spot:BTCUSDT|spot:BTC/USDT' then
    raise exception 'VIE FAIL: generated instrument_id/market_key wrong (spot and perpetual must be separate markets)';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Constraints (as Alice, so RLS is not what refuses them)
-- ---------------------------------------------------------------------------
select pg_temp.as_user(:'alice');
set local role authenticated;
do $$
declare
  a uuid := current_setting('vie.alice')::uuid;
  wl constant text := 'aaaaaaaa-0070-4000-8000-000000000001';
  item constant text := 'insert into public.vie_watchlist_items (watchlist_id, user_id, venue, product_type, venue_symbol, base_asset, quote_asset) values (%L, %L, %L, %L, %L, %L, %L)';
  rule constant text := 'insert into public.vie_alert_rules (user_id, watchlist_id, name, timeframe, min_multiple, cooldown_minutes, expiry_minutes, channel) values (%L, %L, %L, %L, %s, %s, %s, %L)';
begin
  perform pg_temp.expect_error('MAVI fx venue refused',
    format(item, wl, a, 'fx_otc', 'spot', 'EURUSD', 'EUR', 'USD'), 'vie_watchlist_items_venue_check');
  perform pg_temp.expect_error('fx_spot product refused',
    format(item, wl, a, 'binance', 'fx_spot', 'EURUSD', 'EUR', 'USD'), 'vie_watchlist_items_product_type_check');
  perform pg_temp.expect_error('inverse perpetual refused (unsupported in v1)',
    format(item, wl, a, 'bybit', 'inverse_perpetual', 'BTCUSD', 'BTC', 'USD'), 'vie_watchlist_items_product_type_check');
  perform pg_temp.expect_error('lower-case or suffixed symbol refused',
    format(item, wl, a, 'binance', 'spot', 'btcusdt.m', 'BTC', 'USDT'), 'vie_watchlist_items_venue_symbol_check');
  perform pg_temp.expect_error('trailing separator refused',
    format(item, wl, a, 'okx', 'spot', 'BTC-USDT-', 'BTC', 'USDT'), 'vie_watchlist_items_venue_symbol_check');
  -- OKX's own published spelling is accepted as-is.
  execute format(item, wl, a, 'okx', 'linear_perpetual', 'BTC-USDT-SWAP', 'BTC', 'USDT');
  perform pg_temp.expect_error('duplicate instrument in one watchlist refused',
    format(item, wl, a, 'binance', 'spot', 'BTCUSDT', 'BTC', 'USDT'), 'vie_watchlist_items_unique');
  perform pg_temp.expect_error('email channel refused',
    format(rule, a, wl, 'r', '5m', 3, 10, 10, 'email'), 'vie_alert_rules_channel_check');
  perform pg_temp.expect_error('web push channel refused',
    format(rule, a, wl, 'r', '5m', 3, 10, 10, 'web_push'), 'vie_alert_rules_channel_check');
  perform pg_temp.expect_error('multiple <= 1 refused',
    format(rule, a, wl, 'r', '5m', 1, 10, 10, 'in_app'), 'vie_alert_rules_min_multiple_check');
  perform pg_temp.expect_error('unsupported timeframe refused',
    format(rule, a, wl, 'r', '4h', 3, 10, 10, 'in_app'), 'vie_alert_rules_timeframe_check');
  perform pg_temp.expect_error('zero expiry refused',
    format(rule, a, wl, 'r', '5m', 3, 10, 0, 'in_app'), 'vie_alert_rules_expiry_minutes_check');
  perform pg_temp.expect_error('half a quiet window refused',
    format('insert into public.vie_alert_rules (user_id, watchlist_id, name, timeframe, min_multiple, cooldown_minutes, expiry_minutes, quiet_start_minute) values (%L, %L, %L, %L, 3, 10, 10, 60)', a, wl, 'r', '5m'),
    'vie_alert_rules_quiet_pair');
end $$;
reset role;

do $$
declare
  obs constant text := 'insert into public.vie_observations (instrument_id, venue, product_type, venue_symbol, base_asset, quote_asset, timeframe, window_start, window_end, quote_turnover, quote_currency, quality, complete, source_time, receive_time, provider, synthetic) values (%L, ''binance'', ''spot'', ''BTCUSDT'', ''BTC'', ''USDT'', ''5m'', %L, %L, %L, ''USDT'', %L, true, now(), now(), ''test'', true)';
begin
  perform pg_temp.expect_error('negative turnover refused',
    format(obs, 'binance:spot:BTCUSDT', '2026-01-01T00:00Z', '2026-01-01T00:05Z', '-1', 'ok'), 'vie_observations_quote_turnover_check');
  perform pg_temp.expect_error('float-formatted turnover refused',
    format(obs, 'binance:spot:BTCUSDT', '2026-01-01T00:00Z', '2026-01-01T00:05Z', '1e9', 'ok'), 'vie_observations_quote_turnover_check');
  perform pg_temp.expect_error('instrument id inconsistent with venue/product/symbol refused',
    format(obs, 'okx:spot:BTCUSDT', '2026-01-01T00:00Z', '2026-01-01T00:05Z', '1', 'ok'), 'vie_observations_instrument_id_check');
  perform pg_temp.expect_error('unknown quality refused',
    format(obs, 'binance:spot:BTCUSDT', '2026-01-01T00:00Z', '2026-01-01T00:05Z', '1', 'fine'), 'vie_observations_quality_check');
  perform pg_temp.expect_error('empty window refused',
    format(obs, 'binance:spot:BTCUSDT', '2026-01-01T00:05Z', '2026-01-01T00:05Z', '1', 'ok'), 'vie_observations_window');
  -- NULL turnover is allowed: it is how MISSING is recorded (never zero).
  execute format(obs, 'binance:spot:BTCUSDT', '2026-01-01T00:00Z', '2026-01-01T00:05Z', null, 'missing');
  perform pg_temp.expect_error('second row for the same instrument window refused',
    format(obs, 'binance:spot:BTCUSDT', '2026-01-01T00:00Z', '2026-01-01T00:05Z', '5', 'ok'), 'vie_observations_unique');
end $$;

-- ---------------------------------------------------------------------------
-- 5/6. Server functions as service_role: idempotency, dedupe, lifecycle, trusted owner
-- ---------------------------------------------------------------------------
create function pg_temp.payload(p_key text, p_user uuid default null) returns jsonb language sql as $f$
  select jsonb_build_object(
    'signal_rule_id', 'vie.rvol-7d-mean', 'signal_rule_version', 1,
    'product_type', 'spot', 'base_asset', 'BTC', 'quote_asset', 'USDT',
    'dedupe_key', 'vie1:' || repeat(p_key, 64), 'expires_at', now() + interval '30 minutes',
    'peak_multiple', 4.2, 'severity', 'threshold', 'synthetic', true,
    'reference_venue', 'binance', 'first_close', '100.5',
    'title', '[Synthetic] Unusual 5m turnover', 'body', 'Test',
    'evidence', jsonb_build_object('schema', 'fortaflow.vie-alert-evidence/1'),
    'user_id', p_user)
$f$;
grant execute on function pg_temp.payload(text, uuid) to service_role;

set local role service_role;
do $$
declare
  a uuid := current_setting('vie.alice')::uuid;
  b uuid := current_setting('vie.bob')::uuid;
  r constant uuid := 'aaaaaaaa-0070-4000-8000-000000000002';
  w1 constant timestamptz := date_trunc('hour', now()) - interval '10 minutes';
  w2 constant timestamptz := date_trunc('hour', now()) - interval '5 minutes';
  res jsonb;
  ev uuid;
  n int;
begin
  -- RUN LEASE (fencing). Without the lease nothing is written; one holder at a time; a
  -- crashed holder's lease expires; renew/release only work for the holder.
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w1, 'opened', 'open', pg_temp.payload('b', b));
  if res ->> 'status' <> 'lease_lost' or exists (select 1 from public.vie_alert_evaluations where rule_id = r) then
    raise exception 'VIE FAIL: apply without the lease was %', res;
  end if;
  if public.vie_alert_expire_due('cccccccc-0070-4000-8000-0000000000f1') <> -1 then raise exception 'VIE FAIL: expiry sweep ran without the lease'; end if;
  if not public.vie_alert_acquire_lease('cccccccc-0070-4000-8000-0000000000f2', 60) then
    raise exception 'VIE FAIL: a free lease was not granted';
  end if;
  if public.vie_alert_acquire_lease('cccccccc-0070-4000-8000-0000000000f1', 60) then raise exception 'VIE FAIL: a held lease was granted to another run'; end if;
  if public.vie_alert_renew_lease('cccccccc-0070-4000-8000-0000000000f1', 60) then raise exception 'VIE FAIL: a non-holder renewed the lease'; end if;
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w1, 'opened', 'open', pg_temp.payload('b', b));
  if res ->> 'status' <> 'lease_lost' then raise exception 'VIE FAIL: a non-holder wrote: %', res; end if;
  -- the holder crashes: its lease expires, and the next run takes it over
  update public.vie_alert_run_lease set expires_at = now() - interval '1 second';
  if not public.vie_alert_acquire_lease('cccccccc-0070-4000-8000-0000000000f1', 60) then raise exception 'VIE FAIL: an expired lease was not taken over'; end if;
  if not public.vie_alert_renew_lease('cccccccc-0070-4000-8000-0000000000f1', 60) then raise exception 'VIE FAIL: the holder could not renew'; end if;
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f2', r, 1, 'spot:BTC/USDT', w1, 'opened', 'open', pg_temp.payload('b', b));
  if res ->> 'status' <> 'lease_lost' then raise exception 'VIE FAIL: the previous holder wrote after takeover: %', res; end if;
  perform pg_temp.expect_error('lease length bounded', 'select public.vie_alert_acquire_lease(gen_random_uuid(), 5)', 'lease seconds');

  -- open, with a hostile user_id in the payload: ownership must come from the rule.
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w1, 'opened', 'open', pg_temp.payload('b', b));
  if res ->> 'status' <> 'applied' then raise exception 'VIE FAIL: open not applied: %', res; end if;
  ev := (res ->> 'event_id')::uuid;
  if (select user_id from public.vie_alert_events where id = ev) <> a then
    raise exception 'VIE FAIL: event owner came from the payload, not the rule';
  end if;
  if (select count(*) from public.vie_alert_deliveries where event_id = ev and user_id = a and status = 'pending') <> 1 then
    raise exception 'VIE FAIL: open did not create exactly one pending in-app delivery';
  end if;

  -- retry of the same window: a replay, nothing new
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w1, 'opened', 'open', pg_temp.payload('b'));
  if res ->> 'status' <> 'replayed' then raise exception 'VIE FAIL: same-window retry was %', res; end if;
  if (select count(*) from public.vie_alert_events where rule_id = r) <> 1 then
    raise exception 'VIE FAIL: retry created a second event';
  end if;

  -- a different evaluator trying to open another episode while one is open: deduplicated
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2, 'opened', 'open', pg_temp.payload('c'));
  if res ->> 'status' <> 'deduplicated' then raise exception 'VIE FAIL: second open episode was %', res; end if;
  if (select outcome from public.vie_alert_evaluations where rule_id = r and window_start = w2) <> 'deduplicated' then
    raise exception 'VIE FAIL: dedupe was not recorded on the evaluation';
  end if;
  delete from public.vie_alert_evaluations where rule_id = r and window_start = w2;

  -- extend: same event, one more window, no new delivery
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2, 'continued', 'extend',
           jsonb_build_object('event_id', ev, 'expires_at', now() + interval '40 minutes',
                              'peak_multiple', 6.1, 'last_close', '101.0',
                              'evidence', jsonb_build_object('schema', 'fortaflow.vie-alert-evidence/1')));
  if res ->> 'status' <> 'applied' then raise exception 'VIE FAIL: extend was %', res; end if;
  select window_count into n from public.vie_alert_events where id = ev;
  if n <> 2 then raise exception 'VIE FAIL: window_count % after extend', n; end if;
  if (select peak_multiple from public.vie_alert_events where id = ev) <> 6.1 then
    raise exception 'VIE FAIL: peak multiple not raised';
  end if;
  if (select count(*) from public.vie_alert_deliveries where event_id = ev) <> 1 then
    raise exception 'VIE FAIL: a sustained burst produced a second delivery';
  end if;

  -- invalidate on the next clean below-threshold window
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2 + interval '5 minutes', 'invalidated', 'invalidate',
           jsonb_build_object('event_id', ev, 'reason', 'fewer than 2 venues'));
  if (select status from public.vie_alert_events where id = ev) <> 'invalidated'
     or (select closed_at from public.vie_alert_events where id = ev) is null then
    raise exception 'VIE FAIL: invalidation not applied: %', res;
  end if;

  -- data time: an invalidation closes the episode at the invalidating window's end
  if (select closed_at from public.vie_alert_events where id = ev) <> w2 + interval '10 minutes' then
    raise exception 'VIE FAIL: invalidation closed_at is not the invalidating window end';
  end if;

  -- a late extend of a CLOSED episode is refused WITHOUT recording the window (it is not a
  -- replay: the evaluator decides that window again on the true state)
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2 + interval '20 minutes', 'continued', 'extend',
           jsonb_build_object('event_id', ev, 'expires_at', now() + interval '60 minutes', 'peak_multiple', 5,
                              'evidence', jsonb_build_object('schema', 'fortaflow.vie-alert-evidence/1')));
  if res ->> 'status' <> 'episode_closed' or res ->> 'event_status' <> 'invalidated' then
    raise exception 'VIE FAIL: late extend of a closed episode was %', res;
  end if;
  if exists (select 1 from public.vie_alert_evaluations where rule_id = r and window_start = w2 + interval '20 minutes') then
    raise exception 'VIE FAIL: a refused late extend recorded its window';
  end if;
  -- same for a late invalidate
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2 + interval '20 minutes', 'invalidated', 'invalidate',
           jsonb_build_object('event_id', ev, 'reason', 'x'));
  if res ->> 'status' <> 'episode_closed' then raise exception 'VIE FAIL: late invalidate was %', res; end if;

  -- a new episode may now open (cooldown is the evaluator's decision, tested in TS)
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2 + interval '10 minutes', 'opened', 'open', pg_temp.payload('d'));
  if res ->> 'status' <> 'applied' then raise exception 'VIE FAIL: re-open after close was %', res; end if;

  -- dedupe key is global: the same key for another market is refused
  perform pg_temp.expect_error('dedupe key unique',
    format('insert into public.vie_alert_events (user_id, rule_id, rule_version, signal_rule_id, signal_rule_version, market_key, product_type, base_asset, quote_asset, timeframe, dedupe_key, episode_start, last_window_start, expires_at, severity, synthetic, title, body, evidence) values (%L, %L, 1, ''vie.rvol-7d-mean'', 1, ''spot:ETH/USDT'', ''spot'', ''ETH'', ''USDT'', ''5m'', %L, now(), now(), now(), ''threshold'', true, ''t'', ''b'', ''{"schema":"fortaflow.vie-alert-evidence/1"}'')',
           a, r, 'vie1:' || repeat('d', 64)), 'vie_alert_events_dedupe_key');

  -- expiry: an open event past expires_at is closed by the sweep
  update public.vie_alert_events set expires_at = now() - interval '1 second', episode_start = episode_start
   where rule_id = r and status = 'open';
  n := public.vie_alert_expire_due('cccccccc-0070-4000-8000-0000000000f1');
  if n <> 1 or exists (select 1 from public.vie_alert_events where rule_id = r and status = 'open') then
    raise exception 'VIE FAIL: expiry sweep closed % event(s)', n;
  end if;

  -- data-time expiry: an episode whose expiry falls before a window's end cannot be
  -- extended by that window; it is expired at its own expires_at, and the window is not recorded
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2 + interval '30 minutes', 'opened', 'open', pg_temp.payload('e'));
  ev := (res ->> 'event_id')::uuid;
  update public.vie_alert_events set expires_at = w2 + interval '39 minutes 59 seconds' where id = ev;
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2 + interval '35 minutes', 'continued', 'extend',
           jsonb_build_object('event_id', ev, 'expires_at', w2 + interval '70 minutes', 'peak_multiple', 5,
                              'evidence', jsonb_build_object('schema', 'fortaflow.vie-alert-evidence/1')));
  if res ->> 'status' <> 'episode_closed' or res ->> 'event_status' <> 'expired' then
    raise exception 'VIE FAIL: extend after data-time expiry was %', res;
  end if;
  if (select closed_at from public.vie_alert_events where id = ev) <> w2 + interval '39 minutes 59 seconds' then
    raise exception 'VIE FAIL: data-time expiry did not close at expires_at';
  end if;
  if exists (select 1 from public.vie_alert_evaluations where rule_id = r and window_start = w2 + interval '35 minutes') then
    raise exception 'VIE FAIL: an extend refused after expiry recorded its window';
  end if;
  -- ...while an expiry exactly at the window's end still lets that window extend it
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2 + interval '45 minutes', 'opened', 'open', pg_temp.payload('f'));
  ev := (res ->> 'event_id')::uuid;
  update public.vie_alert_events set expires_at = w2 + interval '55 minutes' where id = ev;
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', r, 1, 'spot:BTC/USDT', w2 + interval '50 minutes', 'continued', 'extend',
           jsonb_build_object('event_id', ev, 'expires_at', w2 + interval '85 minutes', 'peak_multiple', 5,
                              'evidence', jsonb_build_object('schema', 'fortaflow.vie-alert-evidence/1')));
  if res ->> 'status' <> 'applied' or (select window_count from public.vie_alert_events where id = ev) <> 2 then
    raise exception 'VIE FAIL: extend at exactly the expiry boundary was %', res;
  end if;

  -- unknown action refused
  perform pg_temp.expect_error('unknown action',
    format('select public.vie_alert_apply(%L, %L, 1, %L, now(), %L, %L, %L)', 'cccccccc-0070-4000-8000-0000000000f1'::uuid, r, 'spot:BTC/USDT', 'opened', 'place_order', '{}'),
    'unknown action');
end $$;
reset role;

-- Rule edits bump the version; an evaluation computed under the old version is refused.
select pg_temp.as_user(:'alice');
set local role authenticated;
update public.vie_alert_rules set name = 'renamed' where id = 'aaaaaaaa-0070-4000-8000-000000000002';
do $$ begin
  if (select version from public.vie_alert_rules where id = 'aaaaaaaa-0070-4000-8000-000000000002') <> 1 then
    raise exception 'VIE FAIL: a rename changed the rule version';
  end if;
end $$;
update public.vie_alert_rules set min_multiple = 4, version = 1 where id = 'aaaaaaaa-0070-4000-8000-000000000002';
do $$ begin
  if (select version from public.vie_alert_rules where id = 'aaaaaaaa-0070-4000-8000-000000000002') <> 2 then
    raise exception 'VIE FAIL: a threshold change did not bump the version (or the caller set it)';
  end if;
end $$;
reset role;
set local role service_role;
do $$
declare res jsonb;
begin
  res := public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', 'aaaaaaaa-0070-4000-8000-000000000002', 1, 'spot:BTC/USDT',
           date_trunc('hour', now()) + interval '1 day', 'not_qualified', 'none', '{}');
  if res ->> 'status' <> 'rule_changed' then raise exception 'VIE FAIL: stale-version evaluation was %', res; end if;
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- 7. Delivery: lease, bounded attempts, stale finish, suppression reason
-- ---------------------------------------------------------------------------
set local role service_role;
do $$
declare
  d uuid;
  att int;
  st text;
  i int;
begin
  -- the first event's delivery (still pending)
  select dl.id into d from public.vie_alert_deliveries dl
    join public.vie_alert_events e on e.id = dl.event_id
   where e.rule_id = 'aaaaaaaa-0070-4000-8000-000000000002' order by e.episode_start limit 1;
  update public.vie_alert_deliveries set next_attempt_at = now() - interval '1 second' where id = d;

  select attempt into att from public.vie_alert_claim_deliveries(10, 30) where delivery_id = d;
  if att <> 1 then raise exception 'VIE FAIL: first claim attempt %', att; end if;
  if exists (select 1 from public.vie_alert_claim_deliveries(10, 30) where delivery_id = d) then
    raise exception 'VIE FAIL: a leased delivery was claimed twice';
  end if;
  if public.vie_alert_finish_delivery(d, 99, 'delivered', null, null, null) <> 'stale' then
    raise exception 'VIE FAIL: a finish for the wrong attempt was applied';
  end if;
  perform public.vie_alert_finish_delivery(d, 1, 'failed', 'transient: test', null, 1);
  select status into st from public.vie_alert_deliveries where id = d;
  if st <> 'pending' then raise exception 'VIE FAIL: first failure status %', st; end if;

  for i in 2..5 loop
    update public.vie_alert_deliveries set next_attempt_at = now() - interval '1 second', lease_until = null where id = d;
    select attempt into att from public.vie_alert_claim_deliveries(10, 30) where delivery_id = d;
    if att <> i then raise exception 'VIE FAIL: attempt % claimed as %', i, att; end if;
    perform public.vie_alert_finish_delivery(d, i, 'failed', 'transient: test ' || i, null, 1);
  end loop;
  select status into st from public.vie_alert_deliveries where id = d;
  if st <> 'failed' then raise exception 'VIE FAIL: after 5 failures status is %', st; end if;
  if (select last_error from public.vie_alert_deliveries where id = d) <> 'transient: test 5' then
    raise exception 'VIE FAIL: last failure reason not kept';
  end if;
  update public.vie_alert_deliveries set next_attempt_at = now() - interval '1 second' where id = d;
  if exists (select 1 from public.vie_alert_claim_deliveries(10, 30) where delivery_id = d) then
    raise exception 'VIE FAIL: a failed delivery was claimed a sixth time';
  end if;
  perform pg_temp.expect_error('attempts capped at 5',
    format('update public.vie_alert_deliveries set attempts = 6 where id = %L', d), 'vie_alert_deliveries_attempts_check');

  -- the later event's delivery is suppressed with a reason
  select dl.id into d from public.vie_alert_deliveries dl
    join public.vie_alert_events e on e.id = dl.event_id
   where e.rule_id = 'aaaaaaaa-0070-4000-8000-000000000002' order by e.episode_start desc limit 1;
  update public.vie_alert_deliveries set next_attempt_at = now() - interval '1 second' where id = d;
  perform 1 from public.vie_alert_claim_deliveries(10, 30) where delivery_id = d;
  perform public.vie_alert_finish_delivery(d, 1, 'suppressed', null, 'expired', null);
  if (select status || ':' || suppression_reason from public.vie_alert_deliveries where id = d) <> 'suppressed:expired' then
    raise exception 'VIE FAIL: suppression not recorded with its reason';
  end if;
  perform pg_temp.expect_error('suppressed without a reason refused',
    format('update public.vie_alert_deliveries set suppression_reason = null where id = %L', d), 'vie_alert_deliveries_states');
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- 1/2/3. Isolation, least privilege and ownership, as Bob and as anon
-- ---------------------------------------------------------------------------
select pg_temp.as_user(:'bob');
set local role authenticated;
do $$
declare
  a uuid := current_setting('vie.alice')::uuid;
  b uuid := current_setting('vie.bob')::uuid;
  t text;
  n bigint;
begin
  foreach t in array array['vie_watchlists', 'vie_watchlist_items', 'vie_alert_rules', 'vie_alert_events',
                           'vie_alert_evaluations', 'vie_alert_deliveries'] loop
    execute format('select count(*) from public.%I', t) into n;
    if n <> 0 then raise exception 'VIE FAIL: Bob sees % of Alice''s rows in %', n, t; end if;
  end loop;
  foreach t in array array['vie_observations', 'vie_alert_runs'] loop
    perform pg_temp.expect_error('Bob reads ' || t, format('select * from public.%I', t), 'permission denied');
  end loop;

  update public.vie_alert_rules set enabled = false where user_id = a;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'VIE FAIL: Bob updated % of Alice''s rules', n; end if;
  delete from public.vie_watchlists where user_id = a;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'VIE FAIL: Bob deleted % of Alice''s watchlists', n; end if;

  perform pg_temp.expect_error('Bob writes a row owned by Alice',
    format('insert into public.vie_watchlists (user_id, name) values (%L, %L)', a, 'planted'),
    'row-level security');
  -- His own row pointing at Alice's watchlist: refused by the composite ownership FK.
  perform pg_temp.expect_error('Bob attaches an item to Alice''s watchlist',
    format('insert into public.vie_watchlist_items (watchlist_id, user_id, venue, product_type, venue_symbol, base_asset, quote_asset) values (%L, %L, ''binance'', ''spot'', ''ETHUSDT'', ''ETH'', ''USDT'')',
           'aaaaaaaa-0070-4000-8000-000000000001', b), 'vie_watchlist_items_owner_fk');
  perform pg_temp.expect_error('Bob attaches a rule to Alice''s watchlist',
    format('insert into public.vie_alert_rules (user_id, watchlist_id, name, timeframe, min_multiple, cooldown_minutes, expiry_minutes) values (%L, %L, ''x'', ''5m'', 3, 10, 10)',
           b, 'aaaaaaaa-0070-4000-8000-000000000001'), 'vie_alert_rules_owner_fk');

  -- Server-written tables: no write privilege at all, even for one's own user_id.
  perform pg_temp.expect_error('authenticated inserts an alert event',
    format('insert into public.vie_alert_events (user_id) values (%L)', b), 'permission denied');
  perform pg_temp.expect_error('authenticated updates a delivery',
    'update public.vie_alert_deliveries set status = ''delivered''', 'permission denied');
  perform pg_temp.expect_error('authenticated deletes an evaluation',
    'delete from public.vie_alert_evaluations', 'permission denied');
  perform pg_temp.expect_error('authenticated writes an observation',
    'insert into public.vie_observations (instrument_id) values (''binance:spot:BTCUSDT'')', 'permission denied');
  perform pg_temp.expect_error('authenticated updates a watchlist item',
    'update public.vie_watchlist_items set venue_symbol = ''ETHUSDT''', 'permission denied');
  perform pg_temp.expect_error('authenticated executes vie_alert_apply',
    'select public.vie_alert_apply(gen_random_uuid(), gen_random_uuid(), 1, ''m'', now(), ''opened'', ''none'', ''{}'')', 'permission denied');
  perform pg_temp.expect_error('authenticated claims deliveries',
    'select * from public.vie_alert_claim_deliveries(10, 30)', 'permission denied');
  perform pg_temp.expect_error('authenticated takes the evaluation lease',
    'select public.vie_alert_acquire_lease(gen_random_uuid(), 60)', 'permission denied');
  perform pg_temp.expect_error('authenticated purges',
    'select public.vie_alert_purge(1)', 'permission denied');
end $$;
reset role;

-- Alice sees her own server-written rows (read path of the UI).
select pg_temp.as_user(:'alice');
set local role authenticated;
do $$ begin
  if (select count(*) from public.vie_alert_events) < 2 or (select count(*) from public.vie_alert_deliveries) < 2
     or (select count(*) from public.vie_alert_evaluations) < 4 then
    raise exception 'VIE FAIL: Alice cannot read her own alert history';
  end if;
end $$;
reset role;

select pg_temp.as_user(null);
set local role anon;
do $$
declare t text;
begin
  foreach t in array array['vie_watchlists', 'vie_watchlist_items', 'vie_alert_rules', 'vie_alert_events',
                           'vie_alert_evaluations', 'vie_alert_deliveries', 'vie_observations', 'vie_alert_runs'] loop
    perform pg_temp.expect_error('anon reads ' || t, format('select * from public.%I', t), 'permission denied');
  end loop;
end $$;
reset role;

-- ---------------------------------------------------------------------------
-- Caps and retention
-- ---------------------------------------------------------------------------
select pg_temp.as_user(:'bob');
set local role authenticated;
do $$
declare
  b uuid := current_setting('vie.bob')::uuid;
  i int;
begin
  for i in 1..20 loop
    insert into public.vie_watchlists (user_id, name) values (b, 'w' || i);
  end loop;
  perform pg_temp.expect_error('21st watchlist refused',
    format('insert into public.vie_watchlists (user_id, name) values (%L, ''w21'')', b), 'watchlist limit reached');
end $$;
reset role;

set local role service_role;
do $$
declare n int;
begin
  perform public.vie_alert_apply('cccccccc-0070-4000-8000-0000000000f1', 'aaaaaaaa-0070-4000-8000-000000000002', 2, 'spot:BTC/USDT',
          date_trunc('hour', now()) + interval '2 days', 'suppressed_stale', 'none', '{}');
  if not exists (select 1 from public.vie_alert_evaluations where event_id is null and outcome = 'suppressed_stale') then
    raise exception 'VIE FAIL: a suppressed evaluation was not recorded';
  end if;
  update public.vie_alert_evaluations set evaluated_at = now() - interval '40 days';
  n := public.vie_alert_purge(30);
  if exists (select 1 from public.vie_alert_evaluations where event_id is null) then
    raise exception 'VIE FAIL: purge left unlinked evaluations';
  end if;
  if not exists (select 1 from public.vie_alert_evaluations where event_id is not null) then
    raise exception 'VIE FAIL: purge removed evaluations that are part of an alert''s history';
  end if;
  perform pg_temp.expect_error('purge window bounded', 'select public.vie_alert_purge(0)', 'keep days out of range');
end $$;
reset role;

-- Switching a rule off keeps its version; switching it back on starts a new one, so missed-
-- window recovery (scoped to the current version) never reaches into the time it was off.
select pg_temp.as_user(:'alice');
set local role authenticated;
do $$
declare v0 int; v1 int; v2 int;
begin
  select version into v0 from public.vie_alert_rules where id = 'aaaaaaaa-0070-4000-8000-000000000002';
  update public.vie_alert_rules set enabled = false where id = 'aaaaaaaa-0070-4000-8000-000000000002';
  select version into v1 from public.vie_alert_rules where id = 'aaaaaaaa-0070-4000-8000-000000000002';
  if v1 <> v0 then raise exception 'VIE FAIL: disabling a rule changed its version (% -> %)', v0, v1; end if;
  update public.vie_alert_rules set enabled = true where id = 'aaaaaaaa-0070-4000-8000-000000000002';
  select version into v2 from public.vie_alert_rules where id = 'aaaaaaaa-0070-4000-8000-000000000002';
  if v2 <> v0 + 1 then raise exception 'VIE FAIL: re-enabling a rule did not start a new version (% -> %)', v0, v2; end if;
end $$;
reset role;

\echo 'VIE alerts: RLS, ownership, constraints, idempotency, lifecycle, delivery and retention, run lease and rule re-enable versioning passed.'
rollback;
