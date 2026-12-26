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
assert_eq "select inventory_test.bind_pi('$req','synthetic-session','synthetic-pi-terminal',true)" bound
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

# Phase 3: a late paid outcome after a verified terminal release cannot consume
# the newly assigned reservation or claim fulfilment. It becomes reconciliation.
assert_eq "select inventory_test.consume_paid('$req','late-paid','synthetic-session','synthetic-pi-terminal',true,'synthetic-account',false,'dkk',10000)" reconcile
assert_eq "select reconciliation_required from inventory_test.attempts where request_key='$req'" t
assert_eq "select count(*) from inventory_test.holds where product_key='atomic-last'" 1
assert_eq "select stock from public.products where legacy_id='atomic-last'" 1
assert_eq "select inventory_test.claim_fulfilment('$req','20000000-0000-0000-0000-000000000001')" not_eligible

paid_req="10000000-0000-0000-0000-000000000011"
paid_cart='[{"id":"paid-last","selectedVariant":{"id":"s"}},{"id":"paid-mixed"},{"id":"paid-mixed"}]'
[[ "$(scalar "select inventory_test.atomic_create('$paid_req','$paid_cart')")" == created:* ]]
assert_eq "select inventory_test.atomic_create('10000000-0000-0000-0000-000000000012','[{\"id\":\"paid-last\",\"selectedVariant\":{\"id\":\"s\"}}]')" unavailable
assert_eq "select inventory_test.observe_provider('$paid_req','begin_create')" unknown
pay() { scalar "select inventory_test.consume_paid('$paid_req',$*)"; }
[[ "$(pay "'paid-early','paid-session','paid-pi',true,'synthetic-account',false,'dkk',34000")" == unbound ]]
assert_eq "select count(*) from inventory_test.holds h join inventory_test.attempts a on a.order_id=h.order_id where a.request_key='$paid_req'" 2
assert_eq "select inventory_test.observe_provider('$paid_req','bound','paid-session',true,'synthetic-account',false,'dkk',34000)" open
assert_eq "select inventory_test.bind_pi('$paid_req','paid-session','paid-pi',true)" bound
assert_eq "select inventory_test.bind_pi('$paid_req','paid-session','wrong-pi',true)" mismatch
assert_eq "select inventory_test.observe_provider('$paid_req','async_pending','paid-session',true,'synthetic-account',false,'dkk',34000)" async_pending
[[ "$(pay "'paid-wrong','paid-session','wrong-pi',true,'synthetic-account',false,'dkk',34000")" == mismatch ]]
[[ "$(pay "'paid-wrong','paid-session','paid-pi',true,'synthetic-account',false,'dkk',33999")" == unverified ]]
[[ "$(pay "'paid-wrong','paid-session','paid-pi',true,'synthetic-account',false,'usd',34000")" == unverified ]]
[[ "$(pay "'paid-wrong','paid-session','paid-pi',false,'synthetic-account',false,'dkk',34000")" == unverified ]]
assert_eq "select inventory_test.claim_fulfilment('$paid_req','20000000-0000-0000-0000-000000000002')" not_eligible

# Concurrent same and distinct paid event IDs. Only one transaction consumes.
pay1="inventory_test.consume_paid('$paid_req','paid-event-1','paid-session','paid-pi',true,'synthetic-account',false,'dkk',34000)"
pay2="inventory_test.consume_paid('$paid_req','paid-event-2','paid-session','paid-pi',true,'synthetic-account',false,'dkk',34000)"
APP=gp-paid-first p -Atq <<SQL >"$tmp/pay1" &
begin;
select $pay1;
select pg_sleep(5);
commit;
SQL
a=$!
for i in {1..60}; do
  [[ "$(scalar "select count(*) from pg_stat_activity where application_name='gp-paid-first' and wait_event='PgSleep'")" == 1 ]] && break
  sleep .05
done
assert_eq "select count(*) from pg_stat_activity where application_name='gp-paid-first' and wait_event='PgSleep'" 1
APP=gp-paid-duplicate p -Atq -c "select $pay1" >"$tmp/paydup" &
b=$!
APP=gp-paid-distinct p -Atq -c "select $pay2" >"$tmp/pay2" &
c=$!
for i in {1..40}; do
  [[ "$(scalar "select count(*) from pg_stat_activity where application_name in ('gp-paid-duplicate','gp-paid-distinct') and wait_event_type='Lock'")" == 2 ]] && break
  sleep .05
done
assert_eq "select count(*) from pg_stat_activity where application_name in ('gp-paid-duplicate','gp-paid-distinct') and wait_event_type='Lock'" 2
wait "$a"; wait "$b"; wait "$c"
[[ "$(head -n1 "$tmp/pay1")" == paid && "$(cat "$tmp/paydup")" == duplicate:paid && "$(cat "$tmp/pay2")" == already_paid ]]
assert_eq "select stock from public.products where legacy_id='paid-last'" 0
assert_eq "select v->>'stock' from public.products p cross join lateral jsonb_array_elements(p.variants) v where p.legacy_id='paid-last' and v->>'id'='s'" 0
assert_eq "select v->>'stock' from public.products p cross join lateral jsonb_array_elements(p.variants) v where p.legacy_id='paid-last' and v->>'id'='m'" 0
assert_eq "select stock from public.products where legacy_id='paid-mixed'" 1
assert_eq "select count(*) from inventory_test.holds h join inventory_test.attempts a on a.order_id=h.order_id where a.request_key='$paid_req'" 0
assert_eq "select status from public.orders where order_number='CI-ATOMIC-$paid_req'" paid
assert_eq "select count(*) from inventory_test.paid_events where request_key='$paid_req'" 2
assert_eq "select inventory_test.observe_provider('$paid_req','terminal_unpaid','paid-session',true,'synthetic-account',false,'dkk',34000)" paid
assert_eq "select status from public.orders where order_number='CI-ATOMIC-$paid_req'" paid
echo "Phase 3: real concurrent duplicate and distinct paid events consume exact mixed and variant stock once; stale terminal unpaid never undoes payment."

# Persistent single owner claim, competing workers under actual lock wait.
owner1='20000000-0000-0000-0000-000000000003'
owner2='20000000-0000-0000-0000-000000000004'
APP=gp-claim-first p -Atq <<SQL >"$tmp/claim1" &
begin;
select inventory_test.claim_fulfilment('$paid_req','$owner1');
select pg_sleep(5);
commit;
SQL
a=$!
for i in {1..60}; do
  [[ "$(scalar "select count(*) from pg_stat_activity where application_name='gp-claim-first' and wait_event='PgSleep'")" == 1 ]] && break
  sleep .05
done
assert_eq "select count(*) from pg_stat_activity where application_name='gp-claim-first' and wait_event='PgSleep'" 1
APP=gp-claim-second p -Atq -c "select inventory_test.claim_fulfilment('$paid_req','$owner2')" >"$tmp/claim2" &
b=$!
for i in {1..40}; do
  [[ "$(scalar "select count(*) from pg_stat_activity where application_name='gp-claim-second' and wait_event_type='Lock'")" == 1 ]] && break
  sleep .05
done
assert_eq "select count(*) from pg_stat_activity where application_name='gp-claim-second' and wait_event_type='Lock'" 1
wait "$a"; wait "$b"
[[ "$(head -n1 "$tmp/claim1")" == claimed && "$(cat "$tmp/claim2")" == owned_elsewhere ]]
assert_eq "select inventory_test.claim_fulfilment('$paid_req','$owner1')" already_owned
assert_eq "select count(*) from inventory_test.fulfilment_claims" 1
echo "Phase 3: fulfilment ownership granted once under real contention; no actual fulfilment or mail."

# Inconsistent later product stock must roll back earlier decrement, hold all,
# record reconciliation and prevent release/fulfilment even after terminal signal.
bad_req='10000000-0000-0000-0000-000000000021'
[[ "$(scalar "select inventory_test.atomic_create('$bad_req','[{\"id\":\"paid-a\"},{\"id\":\"paid-z\"}]')")" == created:* ]]
assert_eq "select inventory_test.observe_provider('$bad_req','begin_create')" unknown
assert_eq "select inventory_test.observe_provider('$bad_req','bound','bad-session',true,'synthetic-account',false,'dkk',20000)" open
assert_eq "select inventory_test.bind_pi('$bad_req','bad-session','bad-pi',true)" bound
p -q -c "update public.products set stock=0 where legacy_id='paid-z'"
assert_eq "select inventory_test.consume_paid('$bad_req','bad-event','bad-session','bad-pi',true,'synthetic-account',false,'dkk',20000)" reconcile
assert_eq "select stock from public.products where legacy_id='paid-a'" 1
assert_eq "select count(*) from inventory_test.holds h join inventory_test.attempts a on a.order_id=h.order_id where a.request_key='$bad_req'" 2
assert_eq "select reconciliation_required from inventory_test.attempts where request_key='$bad_req'" t
assert_eq "select status from public.orders where order_number='CI-ATOMIC-$bad_req'" new
assert_eq "select inventory_test.observe_provider('$bad_req','terminal_unpaid','bad-session',true,'synthetic-account',false,'dkk',20000)" reconcile
assert_eq "select inventory_test.claim_fulfilment('$bad_req','20000000-0000-0000-0000-000000000005')" not_eligible
echo "Phase 3: inconsistent mixed stock rolls back first decrement, retains both holds and requires reconciliation."
