-- Test-only reservation primitive. Do NOT install in Supabase or production.
create schema inventory_test;
revoke all on schema inventory_test from public, anon, authenticated;
create table inventory_test.holds (
  order_id uuid not null references public.orders(id),
  product_key text not null,
  variant_key text not null,
  qty integer not null check (qty > 0),
  primary key(order_id, product_key, variant_key)
);
alter table inventory_test.holds enable row level security;
revoke all on inventory_test.holds from public, anon, authenticated;

-- Prototype only: orders/lines already staged; no Stripe identity or release state.
create function inventory_test.try_hold(p_order uuid) returns boolean
language plpgsql security invoker set search_path = pg_catalog, public, inventory_test as $$
declare
  product_key text;
  prod public.products%rowtype;
  needed record;
  requested bigint;
  held bigint;
  available integer;
  variant_count integer;
begin
  perform 1 from public.orders where id = p_order and status = 'new' for update;
  if not found or exists(select 1 from inventory_test.holds h where h.order_id=p_order) then
    return false;
  end if;
  if not exists(
    select 1 from public.order_lines ol cross join lateral jsonb_array_elements(ol.items) item
    where ol.order_id=p_order
  ) or exists(
    select 1 from public.order_lines ol cross join lateral jsonb_array_elements(ol.items) item
    where ol.order_id=p_order and coalesce(item->>'id','')=''
  ) then return false; end if;
  -- Canonical order for all product locks, kept until the caller commits.
  for product_key in
    select distinct item->>'id' from public.order_lines ol
      cross join lateral jsonb_array_elements(ol.items) item
      where ol.order_id=p_order order by 1
  loop
    select * into prod from public.products p where p.legacy_id=product_key for update;
    if not found or prod.status<>'live' then return false; end if;
  end loop;
  -- Re-read under lock using READ COMMITTED; validate all before inserting any holds.
  for product_key in
    select distinct item->>'id' from public.order_lines ol
      cross join lateral jsonb_array_elements(ol.items) item
      where ol.order_id=p_order order by 1
  loop
    select * into strict prod from public.products p where p.legacy_id=product_key;
    select count(*) into requested from public.order_lines ol
      cross join lateral jsonb_array_elements(ol.items) item
      where ol.order_id=p_order and item->>'id'=product_key;
    select coalesce(sum(h.qty),0) into held from inventory_test.holds h where h.product_key=prod.legacy_id;
    if requested+held>prod.stock then return false; end if;
    for needed in
      select coalesce(item#>>'{selectedVariant,id}','') as variant_key, count(*) as qty
      from public.order_lines ol cross join lateral jsonb_array_elements(ol.items) item
      where ol.order_id=p_order and item->>'id'=prod.legacy_id group by 1
    loop
      if needed.variant_key='' then
        if jsonb_array_length(prod.variants)>0 then return false; end if;
      else
        select count(*), min((v->>'stock')::int) into variant_count,available
        from jsonb_array_elements(prod.variants) v where v->>'id'=needed.variant_key;
        if variant_count<>1 or available is null then return false; end if;
        select coalesce(sum(h.qty),0) into held from inventory_test.holds h
          where h.product_key=prod.legacy_id and h.variant_key=needed.variant_key;
        if needed.qty+held>available then return false; end if;
      end if;
    end loop;
  end loop;
  insert into inventory_test.holds(order_id,product_key,variant_key,qty)
    select p_order,item->>'id',coalesce(item#>>'{selectedVariant,id}',''),count(*)::int
    from public.order_lines ol cross join lateral jsonb_array_elements(ol.items) item
    where ol.order_id=p_order group by 2,3;
  return true;
end $$;
revoke all on function inventory_test.try_hold(uuid) from public, anon, authenticated;

insert into public.products(legacy_id,slug,title,brand,category,description,price,stock,variants,status) values
 ('old-last','old-last','Synthetic old','test','test','test',100,1,'[{"id":"s","stock":1}]','live'),
 ('new-last','new-last','Synthetic new','test','test','test',100,1,'[{"id":"s","stock":1}]','live'),
 ('mixed-good','mixed-good','Synthetic good','test','test','test',100,3,'[]','live'),
 ('mixed-bad','mixed-bad','Synthetic bad','test','test','test',100,0,'[]','live');
insert into public.orders(id,order_number,total) values
 ('00000000-0000-0000-0000-000000000001','CI-1',100),
 ('00000000-0000-0000-0000-000000000002','CI-2',100),
 ('00000000-0000-0000-0000-000000000003','CI-3',100),
 ('00000000-0000-0000-0000-000000000004','CI-4',100),
 ('00000000-0000-0000-0000-000000000005','CI-5',200),
 ('00000000-0000-0000-0000-000000000006','CI-6',200);
insert into public.order_lines(order_id,title,total,items) values
 ('00000000-0000-0000-0000-000000000001','Synthetic old 1',100,'[{"id":"old-last","selectedVariant":{"id":"s"}}]'),
 ('00000000-0000-0000-0000-000000000002','Synthetic old 2',100,'[{"id":"old-last","selectedVariant":{"id":"s"}}]'),
 ('00000000-0000-0000-0000-000000000003','Synthetic new 1',100,'[{"id":"new-last","selectedVariant":{"id":"s"}}]'),
 ('00000000-0000-0000-0000-000000000004','Synthetic new 2',100,'[{"id":"new-last","selectedVariant":{"id":"s"}}]'),
 ('00000000-0000-0000-0000-000000000005','Synthetic mixed',200,'[{"id":"mixed-good"},{"id":"mixed-bad"}]'),
 ('00000000-0000-0000-0000-000000000006','Synthetic two',200,'[{"id":"mixed-good"},{"id":"mixed-good"}]');

-- Phase 2 test-only: atomic order creation and provider-state gate.
create table inventory_test.attempts (
  request_key uuid primary key,
  fingerprint text not null,
  order_id uuid unique not null references public.orders(id),
  provider_state text not null default 'not_started'
    check (provider_state in ('not_started','unknown','open','async_pending','terminal_unpaid','paid')),
  provider_account text not null default 'synthetic-account',
  provider_live boolean not null default false check (not provider_live),
  currency text not null default 'dkk' check (currency='dkk'),
  session_id text unique,
  deadline timestamptz not null default clock_timestamp()+interval '30 minutes'
);
alter table inventory_test.attempts enable row level security;
revoke all on inventory_test.attempts from public, anon, authenticated;

-- Synthetic cart only: a JSON array of {id,selectedVariant:{id}} items.
-- Preserve grouping in a single line, derive item prices under product locks.
-- Full gift pricing, shipping, recipient/identity and immutable checkout payload
-- need production-specific implementation; never use this function in live checkout.
create function inventory_test.atomic_create(p_request uuid,p_items jsonb)
returns text language plpgsql security invoker
set search_path = pg_catalog, public, inventory_test as $$
declare
  f text;
  existing inventory_test.attempts%rowtype;
  product_key text;
  prod public.products%rowtype;
  total_price numeric(10,2) := 0;
  n integer;
  oid uuid;
begin
  if p_request is null or p_items is null or jsonb_typeof(p_items)<>'array'
    or jsonb_array_length(p_items) not between 1 and 50
    or exists(select 1 from jsonb_array_elements(p_items) i
      where jsonb_typeof(i)<>'object' or coalesce(i->>'id','')=''
      or (i ? 'selectedVariant' and coalesce(i#>>'{selectedVariant,id}','')=''))
    then return 'invalid'; end if;
  f := encode(digest(convert_to(p_items::text,'UTF8'),'sha256'),'hex');
  -- Serialize retries for the same key before acquiring inventory locks.
  -- Hash collisions only serialize distinct keys; the durable PK is authoritative.
  perform pg_advisory_xact_lock(hashtextextended(p_request::text,0));
  select * into existing from inventory_test.attempts where request_key=p_request;
  if found then
    if existing.fingerprint<>f then return 'conflict'; end if;
    return 'retry:'||existing.order_id::text;
  end if;
  for product_key in select distinct i->>'id' from jsonb_array_elements(p_items) i order by 1
  loop
    select * into prod from public.products p where p.legacy_id=product_key for update;
    if not found or prod.status<>'live' or prod.price<0 then return 'unavailable'; end if;
    select count(*) into n from jsonb_array_elements(p_items) i where i->>'id'=product_key;
    total_price := total_price + prod.price*n;
  end loop;
  -- Savepoint exception rolls back all staged rows if reservation fails.
  begin
    insert into public.orders(order_number,total)
      values('CI-ATOMIC-'||p_request::text,total_price) returning id into oid;
    insert into public.order_lines(order_id,title,total,items)
      values(oid,'Synthetic cart',total_price,p_items);
    if not inventory_test.try_hold(oid) then
      raise exception using errcode='P0002',message='synthetic reservation unavailable';
    end if;
    insert into inventory_test.attempts(request_key,fingerprint,order_id)
      values(p_request,f,oid);
  exception when no_data_found then return 'unavailable';
  end;
  return 'created:'||oid::text;
end $$;
revoke all on function inventory_test.atomic_create(uuid,jsonb) from public,anon,authenticated;

-- Test-only state machine accepts synthetic authoritative observations.
-- 'begin_create' must be durable before contacting a provider; unknown is sticky.
-- Never treat a deadline/cancel/network error as evidence of terminal nonpayment.
-- Only verified provider adapter code may supply binding/terminal observations.
create function inventory_test.observe_provider(p_request uuid,p_observation text,
 p_session text default null,p_verified boolean default false,
 p_account text default 'synthetic-account',p_live boolean default false,
 p_currency text default 'dkk',p_amount integer default null)
returns text language plpgsql security invoker
set search_path = pg_catalog, public, inventory_test as $$
declare
  a inventory_test.attempts%rowtype;
  o public.orders%rowtype;
  k text;
begin
  select * into a from inventory_test.attempts where request_key=p_request for update;
  if not found then return 'unknown_attempt'; end if;
  select * into strict o from public.orders where id=a.order_id for update;
  if p_observation='begin_create' and a.provider_state='not_started' then
    update inventory_test.attempts set provider_state='unknown' where request_key=p_request;
    return 'unknown';
  end if;
  if p_observation in ('timeout','local_deadline','browser_cancel','admin_cancel','begin_create')
    then return a.provider_state; end if;
  if p_verified is distinct from true or p_account is distinct from a.provider_account
    or p_live is distinct from a.provider_live or p_currency is distinct from a.currency
    or p_amount is distinct from (o.total*100)::integer
    or coalesce(p_session,'')='' then return 'unverified'; end if;
  if a.session_id is not null and a.session_id<>p_session then return 'mismatch'; end if;
  if a.provider_state in ('not_started','terminal_unpaid','paid') then return a.provider_state; end if;
  if p_observation='bound' and a.provider_state='unknown' then
    update inventory_test.attempts set provider_state='open',session_id=p_session where request_key=p_request;
    return 'open';
  end if;
  -- Early webhook must wait for binding/reconciliation, not release inventory.
  if a.session_id is null then return 'unbound'; end if;
  if p_observation='async_pending' then
    update inventory_test.attempts set provider_state='async_pending' where request_key=p_request;
    return 'async_pending';
  end if;
  -- The adapter must independently verify a terminal unpaid provider outcome,
  -- including payment intent state and absence of pending delayed payment.
  if p_observation='terminal_unpaid' then
    if exists(select 1 from inventory_test.attempts t where t.request_key=p_request and t.reconciliation_required) then return 'reconcile'; end if;
    for k in select distinct h.product_key from inventory_test.holds h where h.order_id=a.order_id order by 1
    loop
      perform 1 from public.products p where p.legacy_id=k for update;
      if not found then raise exception 'missing held product'; end if;
    end loop;
    delete from inventory_test.holds where order_id=a.order_id;
    update public.orders set status='cancelled' where id=a.order_id;
    update inventory_test.attempts set provider_state='terminal_unpaid' where request_key=p_request;
    return 'terminal_unpaid';
  end if;
  -- Paid consumption is deliberately deferred to phase 3; never release it.
  return a.provider_state;
end $$;
revoke all on function inventory_test.observe_provider(uuid,text,text,boolean,text,boolean,text,integer) from public,anon,authenticated;

insert into public.products(legacy_id,slug,title,brand,category,description,price,stock,variants,status) values
 ('atomic-last','atomic-last','Synthetic atomic','test','test','test',100,1,'[{"id":"s","stock":1}]','live'),
 ('atomic-good','atomic-good','Synthetic atomic good','test','test','test',120,4,'[]','live'),
 ('atomic-bad','atomic-bad','Synthetic atomic bad','test','test','test',100,0,'[]','live');

-- Phase 3 test-only paid consumption and fulfilment ownership.
alter table inventory_test.attempts add column expected_pi text unique;
alter table inventory_test.attempts add column reconciliation_required boolean not null default false;
create table inventory_test.paid_events (
  event_id text primary key,
  request_key uuid not null references inventory_test.attempts(request_key),
  session_id text not null,
  payment_intent text not null,
  outcome text not null
);
create table inventory_test.fulfilment_claims (
  order_id uuid primary key references public.orders(id),
  owner_token uuid not null unique
);
alter table inventory_test.paid_events enable row level security;
alter table inventory_test.fulfilment_claims enable row level security;
revoke all on inventory_test.paid_events,inventory_test.fulfilment_claims from public,anon,authenticated;

-- Mock provider adapter binds PI only after authoritative session association.
create function inventory_test.bind_pi(p_request uuid,p_session text,p_pi text,p_verified boolean)
returns text language plpgsql security invoker
set search_path=pg_catalog,public,inventory_test as $$
declare a inventory_test.attempts%rowtype;
begin
  select * into a from inventory_test.attempts where request_key=p_request for update;
  if not found or p_verified is distinct from true or a.session_id is null
    or a.session_id is distinct from p_session or coalesce(p_pi,'')=''
    or a.provider_state not in ('open','async_pending') then return 'unverified'; end if;
  if a.expected_pi is not null then
    if a.expected_pi=p_pi then return 'bound'; else return 'mismatch'; end if;
  end if;
  begin
    update inventory_test.attempts set expected_pi=p_pi where request_key=p_request;
  exception when unique_violation then return 'mismatch';
  end;
  return 'bound';
end $$;
revoke all on function inventory_test.bind_pi(uuid,text,text,boolean) from public,anon,authenticated;

-- The caller models a trusted verified paid event, not arbitrary client data.
-- Check identity + amount before deduplicating. Unknown/early events await binding.
create function inventory_test.consume_paid(p_request uuid,p_event text,p_session text,p_pi text,
 p_verified boolean,p_account text,p_live boolean,p_currency text,p_amount integer)
returns text language plpgsql security invoker
set search_path=pg_catalog,public,inventory_test as $$
declare
  a inventory_test.attempts%rowtype;
  o public.orders%rowtype;
  e inventory_test.paid_events%rowtype;
  k text;
  prod public.products%rowtype;
  needed record;
  required_qty bigint;
  variant_count integer;
  variant_stock integer;
  outcome text;
begin
  select * into a from inventory_test.attempts where request_key=p_request for update;
  if not found or p_verified is distinct from true then return 'unverified'; end if;
  select * into strict o from public.orders where id=a.order_id for update;
  if p_account is distinct from a.provider_account or p_live is distinct from a.provider_live
    or p_currency is distinct from a.currency or p_amount is distinct from (o.total*100)::integer
    or coalesce(p_event,'')='' or coalesce(p_session,'')='' or coalesce(p_pi,'')=''
    then return 'unverified'; end if;
  if a.session_id is null or a.expected_pi is null then return 'unbound'; end if;
  if a.session_id<>p_session or a.expected_pi<>p_pi then return 'mismatch'; end if;
  -- Event-ID collision across attempts cannot authorize a second payment.
  perform pg_advisory_xact_lock(hashtextextended(p_event,1));
  select * into e from inventory_test.paid_events where event_id=p_event;
  if found then
    if e.request_key<>p_request or e.session_id<>p_session or e.payment_intent<>p_pi
      then return 'mismatch'; end if;
    return 'duplicate:'||e.outcome;
  end if;
  if a.provider_state='paid' then
    insert into inventory_test.paid_events values(p_event,p_request,p_session,p_pi,'already_paid');
    return 'already_paid';
  end if;
  if a.provider_state='terminal_unpaid' or a.reconciliation_required then
    update inventory_test.attempts set reconciliation_required=true where request_key=p_request;
    insert into inventory_test.paid_events values(p_event,p_request,p_session,p_pi,'reconcile');
    return 'reconcile';
  end if;
  if a.provider_state not in ('open','async_pending') or o.status<>'new'
    then return 'unbound'; end if;
  -- Lock all keys deterministically and validate all stock/variants first.
  -- Savepoint ensures no partial decrement or paid status on inconsistency.
  outcome := 'paid';
  begin
    if not exists(select 1 from inventory_test.holds h where h.order_id=a.order_id)
      then raise exception using errcode='P0002',message='missing hold'; end if;
    for k in select distinct h.product_key from inventory_test.holds h
      where h.order_id=a.order_id order by 1
    loop
      select * into prod from public.products p where p.legacy_id=k for update;
      if not found then raise exception using errcode='P0002',message='missing product'; end if;
      select sum(qty) into required_qty from inventory_test.holds h
        where h.order_id=a.order_id and h.product_key=k;
      if prod.stock<(select sum(h.qty) from inventory_test.holds h where h.product_key=k) then raise exception using errcode='P0002',message='stock mismatch'; end if;
      for needed in select h.variant_key,h.qty from inventory_test.holds h
        where h.order_id=a.order_id and h.product_key=k
      loop
        if needed.variant_key='' then
          if jsonb_array_length(prod.variants)>0 then
            raise exception using errcode='P0002',message='variant mismatch'; end if;
        else
          select count(*),min((v->>'stock')::int) into variant_count,variant_stock
            from jsonb_array_elements(prod.variants) v where v->>'id'=needed.variant_key;
          if variant_count<>1 or variant_stock is null or variant_stock<(select sum(h.qty) from inventory_test.holds h where h.product_key=k and h.variant_key=needed.variant_key) then
            raise exception using errcode='P0002',message='variant stock mismatch'; end if;
        end if;
      end loop;
      -- Exact decrement, not clamping. Other held orders remain held.
      update public.products p set stock=p.stock-required_qty::int,
        variants=(select coalesce(jsonb_agg(case when h.qty is null then v.item
          else jsonb_set(v.item,'{stock}',to_jsonb((v.item->>'stock')::int-h.qty)) end
          order by v.ordinality),'[]'::jsonb)
          from jsonb_array_elements(p.variants) with ordinality v(item,ordinality)
          left join inventory_test.holds h on h.order_id=a.order_id and h.product_key=k
            and h.variant_key=v.item->>'id')
        where p.legacy_id=k;
    end loop;
    delete from inventory_test.holds where order_id=a.order_id;
    update public.orders set status='paid' where id=a.order_id;
    update inventory_test.attempts set provider_state='paid' where request_key=p_request;
  exception when no_data_found then
    outcome := 'reconcile';
    update inventory_test.attempts set reconciliation_required=true where request_key=p_request;
  end;
  insert into inventory_test.paid_events values(p_event,p_request,p_session,p_pi,outcome);
  return outcome;
end $$;
revoke all on function inventory_test.consume_paid(uuid,text,text,text,boolean,text,boolean,text,integer)
  from public,anon,authenticated;

-- Fulfilment claim models durable exclusive outbox ownership, not actual delivery.
-- A lost worker leaves a retained claim; no blind resend. Future outbox retry
-- must reconcile the downstream provider acknowledgement/idempotency first.
create function inventory_test.claim_fulfilment(p_request uuid,p_owner uuid)
returns text language plpgsql security invoker
set search_path=pg_catalog,public,inventory_test as $$
declare
  a inventory_test.attempts%rowtype;
  owner uuid;
begin
  select * into a from inventory_test.attempts where request_key=p_request for update;
  if not found or p_owner is null or a.provider_state<>'paid' or a.reconciliation_required
    then return 'not_eligible'; end if;
  if not exists (select 1 from public.orders where id=a.order_id and status='paid')
    then return 'not_eligible'; end if;
  select owner_token into owner from inventory_test.fulfilment_claims where order_id=a.order_id;
  if found then
    if owner=p_owner then return 'already_owned'; else return 'owned_elsewhere'; end if;
  end if;
  insert into inventory_test.fulfilment_claims values(a.order_id,p_owner);
  return 'claimed';
end $$;
revoke all on function inventory_test.claim_fulfilment(uuid,uuid) from public,anon,authenticated;

insert into public.products(legacy_id,slug,title,brand,category,description,price,stock,variants,status) values
 ('paid-last','paid-last','Synthetic paid last','test','test','test',100,1,'[{"id":"s","stock":1},{"id":"m","stock":0}]','live'),
 ('paid-mixed','paid-mixed','Synthetic paid mixed','test','test','test',120,3,'[]','live'),
 ('paid-a','paid-a','Synthetic paid rollback first','test','test','test',100,1,'[]','live'),
 ('paid-z','paid-z','Synthetic paid rollback second','test','test','test',100,1,'[]','live');
