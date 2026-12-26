#!/usr/bin/env bash
# CI-only disposable local UNIX-socket cluster. No external credentials/endpoints.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${CI:-}" == true ]] || { echo "CI-only DB test"; exit 1; }
bins=(/usr/lib/postgresql/*/bin/initdb)
[[ -x "${bins[0]}" ]] || exit 1
bin="${bins[0]%/initdb}"
tmp="$(mktemp -d "${RUNNER_TEMP:-/tmp}/gp-route.XXXXXX")"
cleanup(){ "$bin/pg_ctl" -D "$tmp/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf -- "$tmp"; }
trap cleanup EXIT
mkdir -m 700 "$tmp/socket"
"$bin/initdb" -D "$tmp/db" -A trust --no-locale >/dev/null
"$bin/pg_ctl" -D "$tmp/db" -l "$tmp/log" -o "-k $tmp/socket -p 55441 -c listen_addresses=''" -w start >/dev/null
p(){ env -i PATH="$PATH" HOME="$HOME" "$bin/psql" --no-psqlrc --host="$tmp/socket" --port=55441 --dbname=postgres --username="$(id -un)" -v ON_ERROR_STOP=1 "$@"; }
p -q -c 'create role anon; create role authenticated; create role service_role;'
p -q -f supabase/schema.sql -f supabase/security-hardening.sql -f supabase/reservation-checkout-candidate.sql
p -q <<'SQL'
insert into public.products(legacy_id,slug,title,brand,category,description,price,stock,variants,status) values
 ('p1','synthetic-p1','Synthetic activewear','Test','test','test',50,1,'[{"id":"s","title":"Small","stock":1,"sku":"TEST-S","price":199.95,"status":"live"}]','live'),
 ('p2','synthetic-p2','Synthetic soap','Test','test','test',10.25,4,'[]','live');
insert into public.giftboxes(legacy_id,slug,title,category,description,box_price,status) values
 ('g1','synthetic-g1','Synthetic gift','test','test',37.5,'live');
insert into public.giftbox_products(giftbox_id,product_id) select g.id,p.id from public.giftboxes g cross join public.products p;
insert into public.mail_templates(slug,subject,body) values ('order_confirmation','Synthetic confirmation','Synthetic {{order_number}}'),('customer_welcome','Synthetic welcome','Synthetic welcome'),('admin_order_notification','Synthetic admin','Synthetic admin');
SQL
# Verify service-only RPC gate even in disposable database.
if p -q -c 'set role anon; select public.reservation_catalog();' >/dev/null 2>&1; then echo "anonymous RPC unexpectedly allowed"; exit 1; fi
if p -q -c 'set role authenticated; select public.reservation_attempt(null,null);' >/dev/null 2>&1; then echo "authenticated RPC unexpectedly allowed"; exit 1; fi
p -q -c "set role service_role; select jsonb_array_length(public.reservation_catalog()->'products');"
GP_TEST_PSQL="$bin/psql" GP_TEST_SOCKET="$tmp/socket" GP_TEST_USER="$(id -un)" node --experimental-strip-types --test tests/reservation-route-db.test.ts
