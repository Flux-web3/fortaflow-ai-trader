-- Local acceptance users (auth.users is the shim's; the profile row comes from the real trigger).
insert into auth.users (id, email, raw_user_meta_data) values
 ('11111111-1111-4111-8111-111111111111','trader-a@local.test','{"name":"Trader A"}'),
 ('22222222-2222-4222-8222-222222222222','new-trader@local.test','{"name":"New Trader"}'),
 ('33333333-3333-4333-8333-333333333333','other-tenant@local.test','{"name":"Other Tenant"}');
update public.profiles set onboarded = true, markets = '{Forex,Crypto}', styles = '{Swing}', risk_pct = 0.5
 where id in ('11111111-1111-4111-8111-111111111111','33333333-3333-4333-8333-333333333333');
grant usage on schema public to authenticator;
