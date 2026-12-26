#!/usr/bin/env bash
# Run only against a fresh disposable local Unix-socket cluster on the Actions runner.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${CI:-}" == true ]] || { echo "CI-only isolated DB test"; exit 1; }
bins=(/usr/lib/postgresql/*/bin/initdb)
[[ -x "${bins[0]}" ]] || { echo "PostgreSQL runner binary missing"; exit 1; }
bin="${bins[0]%/initdb}"
tmp="$(mktemp -d "${RUNNER_TEMP:-/tmp}/gp-inventory.XXXXXX")"
cleanup() { "$bin/pg_ctl" -D "$tmp/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf -- "$tmp"; }
trap cleanup EXIT
mkdir -m 700 "$tmp/socket"
"$bin/initdb" -D "$tmp/db" -A trust --no-locale >/dev/null
"$bin/pg_ctl" -D "$tmp/db" -l "$tmp/log" -o "-k $tmp/socket -p 55439 -c listen_addresses=''" -w start >/dev/null
# Clear externally supplied PG settings and use ONLY the explicit local socket with this cluster.
p() { env -i PATH="$PATH" HOME="$HOME" PGAPPNAME="${APP:-gp-ci-check}" "$bin/psql" --no-psqlrc --host="$tmp/socket" --port=55439 --dbname=postgres --username="$(id -un)" -v ON_ERROR_STOP=1 "$@"; }
scalar() { p -Atq -c "$1"; }
assert_eq() { local actual; actual="$(scalar "$1")"; [[ "$actual" == "$2" ]] || { echo "FAIL: expected $2 got $actual"; exit 1; }; }
p -q -c 'create role anon; create role authenticated; create role service_role;'
p -q -f supabase/schema.sql -f supabase/security-hardening.sql -f tests/inventory-reservation-db.sql
# Both checkouts independently see one available unit, before either payment RPC runs.
assert_eq "select stock from public.products where legacy_id='old-last'" 1
assert_eq "select stock from public.products where legacy_id='old-last'" 1
p -Atq -c "select processed from public.process_stripe_checkout_payment('ci-event-1','00000000-0000-0000-0000-000000000001',10000)" >"$tmp/old1" &
a=$!
p -Atq -c "select processed from public.process_stripe_checkout_payment('ci-event-2','00000000-0000-0000-0000-000000000002',10000)" >"$tmp/old2" &
b=$!
wait "$a"; wait "$b"
[[ "$(cat "$tmp/old1")" == t && "$(cat "$tmp/old2")" == t ]]
assert_eq "select count(*) from public.orders where order_number in ('CI-1','CI-2') and status='paid'" 2
assert_eq "select stock from public.products where legacy_id='old-last'" 0
echo "Confirmed existing RPC accepts two synthetic paid events for one unit (no Stripe calls)."
# Two actual independent transactions. The first is demonstrably holding a product lock while the second waits.
APP=gp-ci-first p -Atq <<'SQL' >"$tmp/hold1" &
begin;
select inventory_test.try_hold('00000000-0000-0000-0000-000000000003');
select pg_sleep(5);
commit;
SQL
a=$!
for i in {1..60}; do
  [[ "$(scalar "select count(*) from pg_stat_activity where application_name='gp-ci-first' and wait_event='PgSleep'")" == 1 ]] && break
  sleep .05
done
assert_eq "select count(*) from pg_stat_activity where application_name='gp-ci-first' and wait_event='PgSleep'" 1
APP=gp-ci-second p -Atq -c "select inventory_test.try_hold('00000000-0000-0000-0000-000000000004')" >"$tmp/hold2" &
b=$!
for i in {1..40}; do
  [[ "$(scalar "select count(*) from pg_stat_activity where application_name='gp-ci-second' and wait_event_type='Lock'")" == 1 ]] && break
  sleep .05
done
assert_eq "select count(*) from pg_stat_activity where application_name='gp-ci-second' and wait_event_type='Lock'" 1
wait "$a"; wait "$b"
[[ "$(head -n1 "$tmp/hold1")" == t && "$(cat "$tmp/hold2")" == f ]]
assert_eq "select count(*) from inventory_test.holds where product_key='new-last'" 1
assert_eq "select stock from public.products where legacy_id='new-last'" 1
echo "Prototype: observed actual lock contention; one hold succeeds, second is rejected."
assert_eq "select inventory_test.try_hold('00000000-0000-0000-0000-000000000005')" f
assert_eq "select count(*) from inventory_test.holds where order_id='00000000-0000-0000-0000-000000000005'" 0
assert_eq "select inventory_test.try_hold('00000000-0000-0000-0000-000000000006')" t
assert_eq "select qty from inventory_test.holds where product_key='mixed-good'" 2
assert_eq "select inventory_test.try_hold('00000000-0000-0000-0000-000000000006')" f
echo "Prototype: multi-product failure atomic, duplicate item counts aggregated, repeat rejected."

# Phase 2 actual concurrent transactions: same last unit, distinct request IDs.
create1="inventory_test.atomic_create('10000000-0000-0000-0000-000000000001','[{\"id\":\"atomic-last\",\"selectedVariant\":{\"id\":\"s\"}}]')"
create2="inventory_test.atomic_create('10000000-0000-0000-0000-000000000002','[{\"id\":\"atomic-last\",\"selectedVariant\":{\"id\":\"s\"}}]')"
APP=gp-atomic-first p -Atq <<SQL >"$tmp/atomic1" &
begin;
select $create1;
select pg_sleep(5);
commit;
SQL
a=$!
for i in {1..60}; do
  [[ "$(scalar "select count(*) from pg_stat_activity where application_name='gp-atomic-first' and wait_event='PgSleep'")" == 1 ]] && break
  sleep .05
done
assert_eq "select count(*) from pg_stat_activity where application_name='gp-atomic-first' and wait_event='PgSleep'" 1
APP=gp-atomic-second p -Atq -c "select $create2" >"$tmp/atomic2" &
b=$!
APP=gp-atomic-retry p -Atq -c "select $create1" >"$tmp/atomic-retry" &
c=$!
for i in {1..40}; do
  [[ "$(scalar "select count(*) from pg_stat_activity where application_name in ('gp-atomic-second','gp-atomic-retry') and wait_event_type='Lock'")" == 2 ]] && break
  sleep .05
done
assert_eq "select count(*) from pg_stat_activity where application_name in ('gp-atomic-second','gp-atomic-retry') and wait_event_type='Lock'" 2
wait "$a"; wait "$b"; wait "$c"
created="$(head -n1 "$tmp/atomic1")"
[[ "$created" == created:* && "$(cat "$tmp/atomic2")" == unavailable && "$(cat "$tmp/atomic-retry")" == "retry:${created#created:}" ]]
assert_eq "select count(*) from inventory_test.attempts" 1
assert_eq "select count(*) from public.orders where order_number like 'CI-ATOMIC-%'" 1
assert_eq "select count(*) from public.order_lines l join public.orders o on o.id=l.order_id where o.order_number like 'CI-ATOMIC-%'" 1
assert_eq "select count(*) from inventory_test.holds where product_key='atomic-last'" 1
assert_eq "select stock from public.products where legacy_id='atomic-last'" 1
assert_eq "select inventory_test.atomic_create('10000000-0000-0000-0000-000000000001','[{\"id\":\"atomic-good\"}]')" conflict
assert_eq "select inventory_test.atomic_create('10000000-0000-0000-0000-000000000003','[{\"id\":\"atomic-good\"},{\"id\":\"atomic-bad\"}]')" unavailable
assert_eq "select count(*) from public.orders where order_number like 'CI-ATOMIC-%'" 1
assert_eq "select count(*) from inventory_test.holds where product_key='atomic-good'" 0
assert_eq "select count(*) from inventory_test.attempts" 1
echo "Phase 2: two observed lock waits; one order and one line and hold, same-key retry returns same order, failed mixed cart and mismatched fingerprint leave no rows."

req="10000000-0000-0000-0000-000000000001"
obs() { scalar "select inventory_test.observe_provider('$req',$*)"; }
[[ "$(obs "'begin_create'")" == unknown ]]
[[ "$(obs "'timeout'")" == unknown ]]
# Force only the synthetic local deadline to pass; this must not release stock.
p -q -c "update inventory_test.attempts set deadline=clock_timestamp()-interval '1 second' where request_key='$req'"
[[ "$(obs "'local_deadline'")" == unknown ]]
[[ "$(obs "'terminal_unpaid','synthetic-session',false,'synthetic-account',false,'dkk',10000")" == unverified ]]
[[ "$(obs "'terminal_unpaid','synthetic-session',true,'synthetic-account',false,'dkk',10000")" == unbound ]]
assert_eq "select count(*) from inventory_test.holds where product_key='atomic-last'" 1
[[ "$(obs "'bound','synthetic-session',true,'synthetic-account',false,'dkk',10000")" == open ]]
[[ "$(obs "'browser_cancel'")" == open ]]
[[ "$(obs "'admin_cancel'")" == open ]]
[[ "$(obs "'terminal_unpaid','wrong-session',true,'synthetic-account',false,'dkk',10000")" == mismatch ]]
[[ "$(obs "'terminal_unpaid','synthetic-session',true,'wrong-account',false,'dkk',10000")" == unverified ]]
[[ "$(obs "'terminal_unpaid','synthetic-session',true,'synthetic-account',true,'dkk',10000")" == unverified ]]
[[ "$(obs "'terminal_unpaid','synthetic-session',true,'synthetic-account',false,'usd',10000")" == unverified ]]
[[ "$(obs "'terminal_unpaid','synthetic-session',true,'synthetic-account',false,'dkk',9999")" == unverified ]]
[[ "$(obs "'async_pending','synthetic-session',true,'synthetic-account',false,'dkk',10000")" == async_pending ]]
[[ "$(obs "'local_deadline'")" == async_pending ]]
assert_eq "select count(*) from inventory_test.holds where product_key='atomic-last'" 1
assert_eq "select $create2" unavailable
[[ "$(obs "'terminal_unpaid','synthetic-session',true,'synthetic-account',false,'dkk',10000")" == terminal_unpaid ]]
[[ "$(obs "'terminal_unpaid','synthetic-session',true,'synthetic-account',false,'dkk',10000")" == terminal_unpaid ]]
assert_eq "select count(*) from inventory_test.holds where product_key='atomic-last'" 0
assert_eq "select stock from public.products where legacy_id='atomic-last'" 1
assert_eq "select status from public.orders where order_number='CI-ATOMIC-$req'" cancelled
[[ "$(scalar "select $create2")" == created:* ]]
assert_eq "select count(*) from inventory_test.holds where product_key='atomic-last'" 1
echo "Phase 2: unknown/expired-local/delayed/cancelled-navigation keep holds; unverified and mismatched observations reject; only bound verified terminal unpaid releases once."
