-- Additive reservation checkout migration CANDIDATE. Do not apply to production
-- before explicit release approval, schema/legacy-session review, sandbox and rollback.
begin;
alter table public.order_lines add column if not exists reservation_position integer;
create unique index if not exists reservation_line_position on public.order_lines(order_id,reservation_position)
  where reservation_position is not null;
create table if not exists public.reservation_attempts(
  id uuid primary key references public.orders(id),
  owner_hash text unique not null check(owner_hash ~ '^[0-9a-f]{64}$'),
  fingerprint text not null check(fingerprint ~ '^[0-9a-f]{64}$'),
  account text not null, livemode boolean not null, expires_at bigint not null,
  site_origin text not null, currency text not null default 'dkk' check(currency='dkk'),
  amount bigint not null check(amount>0),
  state text not null default 'reserved' check(state in ('reserved','unknown','bound','paid','terminal_unpaid','reconcile')),
  session_id text unique, payment_intent_id text unique,
  cancellation_requested boolean not null default false
);
create table if not exists public.reservation_holds(
  order_id uuid not null references public.reservation_attempts(id),
  product_key text not null, variant_key text not null, quantity integer not null check(quantity>0),
  primary key(order_id,product_key,variant_key)
);
create index if not exists reservation_holds_product on public.reservation_holds(product_key,variant_key);
create table if not exists public.reservation_events(
  event_id text primary key, order_id uuid not null references public.reservation_attempts(id),
  kind text not null, session_id text not null, payment_intent_id text, result text not null
);
create table if not exists public.reservation_fulfilment(
  order_id uuid primary key references public.reservation_attempts(id),
  claimed_at timestamptz, acknowledged_at timestamptz
);
alter table public.reservation_attempts enable row level security;
alter table public.reservation_holds enable row level security;
alter table public.reservation_events enable row level security;
alter table public.reservation_fulfilment enable row level security;
revoke all on public.reservation_attempts, public.reservation_holds, public.reservation_events, public.reservation_fulfilment from public, anon, authenticated;

-- Exact catalog projection used by the existing v44 server pricing. Stable array
-- order permits equality check with the same snapshot inside reservation.
create or replace function public.reservation_catalog() returns jsonb
language sql stable security definer set search_path=pg_catalog,public as $$
 select jsonb_build_object(
   'products',coalesce((select jsonb_agg(jsonb_build_object('legacy_id',p.legacy_id,'title',p.title,'brand',p.brand,'price',p.price,'stock',p.stock,'sku',p.sku,'variants',p.variants) order by p.id) from public.products p where p.status='live'),'[]'::jsonb),
   'giftboxes',coalesce((select jsonb_agg(jsonb_build_object('legacy_id',g.legacy_id,'title',g.title,'box_price',g.box_price) order by g.id) from public.giftboxes g where g.status='live'),'[]'::jsonb),
   'giftboxLinks',coalesce((select jsonb_agg(jsonb_build_object('giftboxes',jsonb_build_object('legacy_id',g.legacy_id),'products',jsonb_build_object('legacy_id',p.legacy_id)) order by l.giftbox_id,l.product_id) from public.giftbox_products l join public.products p on p.id=l.product_id join public.giftboxes g on g.id=l.giftbox_id),'[]'::jsonb)
 );
$$;

-- Server-only attempt snapshot: no duplicate customer/recipient record; use
-- existing authoritative order and lines. Reservation line positions fix retries.
create or replace function public.reservation_attempt(p_id uuid default null,p_owner text default null)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$
 select jsonb_build_object('id',a.id,'orderNumber',o.order_number,'ownerHash',a.owner_hash,
 'fingerprint',a.fingerprint,'state',a.state,'account',a.account,'livemode',a.livemode,
 'expiresAt',a.expires_at,'siteOrigin',a.site_origin,'amount',a.amount,'currency',a.currency,
 'sessionId',a.session_id,'paymentIntentId',a.payment_intent_id,'cancellationRequested',a.cancellation_requested,
 'priced',jsonb_build_object('total',o.total,'customer',jsonb_build_object('email',o.customer_email),
 'delivery',jsonb_build_object('method',o.delivery_method),
 'lines',(select coalesce(jsonb_agg(jsonb_build_object('title',l.title,'note',l.note,'cardText',l.card_text,'items',l.items,'total',l.total) order by l.reservation_position),'[]'::jsonb)
 from public.order_lines l where l.order_id=a.id)))
 from public.reservation_attempts a join public.orders o on o.id=a.id
 where (p_id is not null and a.id=p_id) or (p_owner is not null and a.owner_hash=p_owner);
$$;

create or replace function public.reservation_create(p_owner text,p_fingerprint text,p_catalog jsonb,p_priced jsonb,
 p_account text,p_livemode boolean,p_expiry bigint,p_origin text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  prior public.reservation_attempts%rowtype;
  k text; prod public.products%rowtype; needed record; demand bigint; held bigint; available integer; variant_count integer;
  oid uuid:=gen_random_uuid(); total numeric(10,2); lines jsonb:=p_priced->'lines';
  customer jsonb:=p_priced->'customer'; delivery jsonb:=p_priced->'delivery';
begin
  if p_owner is null or p_owner !~ '^[0-9a-f]{64}$' or p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$'
    or p_account is null or p_livemode is null or p_expiry is null or p_origin is null
    or jsonb_typeof(lines) is distinct from 'array' or jsonb_array_length(lines) not between 1 and 21 then
    return to_jsonb('conflict'::text); end if;
  perform pg_advisory_xact_lock(hashtextextended(p_owner,0));
  select * into prior from public.reservation_attempts where owner_hash=p_owner;
  if found then
    if prior.fingerprint<>p_fingerprint then return to_jsonb('conflict'::text); end if;
    return public.reservation_attempt(prior.id,null);
  end if;
  -- Small-shop conservative lock: every catalog writer is excluded until quote
  -- comparison and inventory hold commit. No provider/network call in transaction.
  lock table public.products,public.giftboxes,public.giftbox_products in share row exclusive mode;
  if public.reservation_catalog() is distinct from p_catalog then return to_jsonb('catalog_changed'::text); end if;
  total:=(p_priced->>'total')::numeric;
  if total is null or total<=0 or total is distinct from
    (select sum((l->>'total')::numeric) from jsonb_array_elements(lines) l)
    or exists(select 1 from jsonb_array_elements(lines) l where (l->>'total')::numeric<0 or jsonb_typeof(l->'items') is distinct from 'array')
    then return to_jsonb('conflict'::text); end if;
  if not exists(select 1 from jsonb_array_elements(lines) l cross join lateral jsonb_array_elements(l->'items') i)
    then return to_jsonb('unavailable'::text); end if;
  for k in select distinct i->>'id' from jsonb_array_elements(lines) l cross join lateral jsonb_array_elements(l->'items') i order by 1
  loop
    select * into prod from public.products p where p.legacy_id=k and p.status='live' for update;
    if not found then return to_jsonb('unavailable'::text); end if;
    select count(*) into demand from jsonb_array_elements(lines) l cross join lateral jsonb_array_elements(l->'items') i where i->>'id'=k;
    select coalesce(sum(h.quantity),0) into held from public.reservation_holds h where h.product_key=k;
    if demand+held>prod.stock then return to_jsonb('unavailable'::text); end if;
    for needed in select coalesce(i#>>'{selectedVariant,id}','') as variant_key,count(*) as qty
      from jsonb_array_elements(lines) l cross join lateral jsonb_array_elements(l->'items') i where i->>'id'=k group by 1
    loop
      if needed.variant_key='' then
        if jsonb_array_length(prod.variants)>0 then return to_jsonb('unavailable'::text); end if;
      else
        select count(*),min((v->>'stock')::int) into variant_count,available from jsonb_array_elements(prod.variants) v
          where v->>'id'=needed.variant_key and coalesce(v->>'status','live')='live';
        select coalesce(sum(h.quantity),0) into held from public.reservation_holds h where h.product_key=k and h.variant_key=needed.variant_key;
        if variant_count<>1 or available is null or needed.qty+held>available then return to_jsonb('unavailable'::text); end if;
      end if;
    end loop;
  end loop;
  insert into public.orders(id,order_number,total,customer_name,customer_email,customer_phone,customer_address,customer_postcode,customer_city,
    create_customer_profile,delivery_method,recipient_name,delivery_address,delivery_postcode,delivery_city,requested_delivery_date,delivery_note)
  values(oid,'GP-'||to_char(current_date,'YYYYMMDD')||'-'||replace(oid::text,'-',''),total,
    customer->>'name',customer->>'email',customer->>'phone',customer->>'address',customer->>'postcode',customer->>'city',
    coalesce((customer->>'createProfile')::boolean,false),delivery->>'method',delivery->>'recipientName',delivery->>'address',delivery->>'postcode',
    delivery->>'city',delivery->>'requestedDate',delivery->>'note');
  insert into public.order_lines(order_id,title,note,card_text,total,items,reservation_position)
    select oid,l.item->>'title',l.item->>'note',l.item->>'cardText',(l.item->>'total')::numeric,l.item->'items',l.ordinality::integer
    from jsonb_array_elements(lines) with ordinality l(item,ordinality);
  insert into public.reservation_attempts(id,owner_hash,fingerprint,account,livemode,expires_at,site_origin,amount)
    values(oid,p_owner,p_fingerprint,p_account,p_livemode,p_expiry,p_origin,round(total*100)::bigint);
  insert into public.reservation_holds
    select oid,i->>'id',coalesce(i#>>'{selectedVariant,id}',''),count(*)::integer
    from jsonb_array_elements(lines) l cross join lateral jsonb_array_elements(l->'items') i group by 2,3;
  return public.reservation_attempt(oid,null);
end $$;

create or replace function public.reservation_claim_create(p_id uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  update public.reservation_attempts set state='unknown' where id=p_id and state='reserved' and not cancellation_requested;
  return found;
end $$;


-- Only a still-unstarted reservation can be cancelled without provider proof.
-- Serializes against claim_create; unknown means create may have happened.
create or replace function public.reservation_abandon_unstarted(p_id uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
declare a public.reservation_attempts%rowtype; k text;
begin
 select * into a from public.reservation_attempts where id=p_id for update;
 if not found or a.state<>'reserved' or a.session_id is not null or a.payment_intent_id is not null then return false; end if;
 perform 1 from public.orders where id=p_id and status in ('new','confirmed') for update;
 if not found then return false; end if;
 for k in select distinct h.product_key from public.reservation_holds h where h.order_id=p_id order by 1 loop
   perform 1 from public.products p where p.legacy_id=k for update;
 end loop;
 delete from public.reservation_holds where order_id=p_id;
 update public.orders set status='cancelled' where id=p_id;
 update public.reservation_attempts set state='terminal_unpaid',cancellation_requested=true where id=p_id;
 return true;
end $$;
revoke all on function public.reservation_abandon_unstarted(uuid) from public,anon,authenticated;
grant execute on function public.reservation_abandon_unstarted(uuid) to service_role;

create or replace function public.reservation_bind(p_id uuid,p_session text,p_pi text,p_expiry bigint) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if coalesce(p_session,'')='' then return false; end if;
  update public.reservation_attempts set session_id=p_session,payment_intent_id=coalesce(payment_intent_id,p_pi),
    state=case when state='unknown' then 'bound' else state end
    where id=p_id and state in ('unknown','bound','terminal_unpaid','paid','reconcile')
      and expires_at=p_expiry and (session_id is null or session_id=p_session)
      and (payment_intent_id is null or payment_intent_id=p_pi);
  return found;
exception when unique_violation then return false;
end $$;

create or replace function public.reservation_request_cancel(p_id uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  update public.reservation_attempts set cancellation_requested=true where id=p_id and state in ('bound','unknown');
  return found;
end $$;

-- Existing webhook signature and independent provider evidence are checked in
-- the server adapter BEFORE this restricted RPC. DB correlation is repeated.
create or replace function public.reservation_settle(p_id uuid,p_event text,p_kind text,p_session text,p_pi text,p_amount bigint,
 p_currency text,p_account text,p_livemode boolean)
returns text language plpgsql security definer set search_path=pg_catalog,public as $$
declare
 a public.reservation_attempts%rowtype; o public.orders%rowtype; ev public.reservation_events%rowtype;
 k text; prod public.products%rowtype; needed record; required_qty bigint; variant_count integer; variant_stock integer; outcome text;
begin
 select * into a from public.reservation_attempts where id=p_id for update;
 if not found or p_kind not in ('paid','terminal_unpaid') or coalesce(p_event,'')='' or a.session_id is null
   or a.session_id is distinct from p_session or a.amount is distinct from p_amount or a.currency is distinct from p_currency
   or a.account is distinct from p_account or a.livemode is distinct from p_livemode
   or a.payment_intent_id is distinct from p_pi or (p_kind='paid' and p_pi is null) then return 'mismatch'; end if;
 select * into strict o from public.orders where id=p_id for update;
 perform pg_advisory_xact_lock(hashtextextended(p_event,1));
 select * into ev from public.reservation_events where event_id=p_event;
 if found then
   if ev.order_id<>p_id or ev.kind<>p_kind or ev.session_id<>p_session or ev.payment_intent_id is distinct from p_pi then return 'mismatch'; end if;
   return 'duplicate:'||ev.result;
 end if;
 outcome:=null;
 if a.state='paid' then outcome:='already_paid';
 elsif a.state='reconcile' or (a.state='terminal_unpaid' and p_kind='paid') or o.status not in ('new','confirmed','cancelled') then
   update public.reservation_attempts set state='reconcile' where id=p_id; outcome:='reconcile';
 elsif a.state='terminal_unpaid' then outcome:='already_terminal';
 elsif a.state<>'bound' then return 'unbound';
 elsif p_kind='terminal_unpaid' then
   -- Lock products before deletion to serialize against reservation creation.
   for k in select distinct h.product_key from public.reservation_holds h where h.order_id=p_id order by 1 loop
     perform 1 from public.products p where p.legacy_id=k for update;
   end loop;
   delete from public.reservation_holds where order_id=p_id;
   update public.orders set status='cancelled' where id=p_id;
   update public.reservation_attempts set state='terminal_unpaid' where id=p_id;
   outcome:='terminal_unpaid';
 else
   outcome:='paid';
   begin
    if not exists(select 1 from public.reservation_holds h where h.order_id=p_id)
       or o.status not in ('new','confirmed') then raise exception using errcode='P0002',message='inconsistent order'; end if;
    for k in select distinct h.product_key from public.reservation_holds h where h.order_id=p_id order by 1 loop
      select * into prod from public.products p where p.legacy_id=k for update;
      if not found or prod.stock<(select sum(h.quantity) from public.reservation_holds h where h.product_key=k) then
        raise exception using errcode='P0002',message='stock mismatch'; end if;
      select sum(h.quantity) into required_qty from public.reservation_holds h where h.order_id=p_id and h.product_key=k;
      for needed in select h.variant_key,h.quantity from public.reservation_holds h where h.order_id=p_id and h.product_key=k loop
        if needed.variant_key='' then
          if jsonb_array_length(prod.variants)>0 then raise exception using errcode='P0002',message='variant mismatch'; end if;
        else
          select count(*),min((v->>'stock')::int) into variant_count,variant_stock from jsonb_array_elements(prod.variants) v where v->>'id'=needed.variant_key;
          if variant_count<>1 or variant_stock is null or variant_stock<(select sum(h.quantity) from public.reservation_holds h where h.product_key=k and h.variant_key=needed.variant_key)
            then raise exception using errcode='P0002',message='variant stock mismatch'; end if;
        end if;
      end loop;
      -- The trigger sees other holds only; retain current rows until variant
      -- calculation is complete inside the same transaction.
      update public.products p set stock=p.stock-required_qty::int,
        variants=(select coalesce(jsonb_agg(case when h.quantity is null then v.item
          else jsonb_set(v.item,'{stock}',to_jsonb((v.item->>'stock')::int-h.quantity)) end order by v.ordinality),'[]'::jsonb)
          from jsonb_array_elements(p.variants) with ordinality v(item,ordinality)
          left join public.reservation_holds h on h.order_id=p_id and h.product_key=k and h.variant_key=v.item->>'id')
        where p.legacy_id=k;
    end loop;
    delete from public.reservation_holds where order_id=p_id;
    update public.orders set status='paid' where id=p_id;
    update public.reservation_attempts set state='paid' where id=p_id;
    insert into public.reservation_fulfilment(order_id) values(p_id);
   exception when no_data_found then
     update public.reservation_attempts set state='reconcile' where id=p_id; outcome:='reconcile';
   end;
 end if;
 insert into public.reservation_events values(p_event,p_id,p_kind,p_session,p_pi,outcome);
 return outcome;
end $$;

-- Durable one-time mail ownership. A crashed owner must be reconciled, not
-- automatically retried; use the existing mail idempotency keys and acknowledgement.
create or replace function public.reservation_claim_fulfilment(p_id uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 update public.reservation_fulfilment f set claimed_at=clock_timestamp()
 where f.order_id=p_id and f.claimed_at is null and exists(select 1 from public.reservation_attempts a where a.id=p_id and a.state='paid');
 return found;
end $$;
create or replace function public.reservation_ack_fulfilment(p_id uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 update public.reservation_fulfilment set acknowledged_at=clock_timestamp()
 where order_id=p_id and claimed_at is not null and acknowledged_at is null;
 return found;
end $$;

-- Every function explicitly denied to default public/anon/authenticated roles.
revoke all on function public.reservation_catalog(),public.reservation_attempt(uuid,text),
 public.reservation_create(text,text,jsonb,jsonb,text,boolean,bigint,text),public.reservation_claim_create(uuid),
 public.reservation_bind(uuid,text,text,bigint),public.reservation_request_cancel(uuid),
 public.reservation_settle(uuid,text,text,text,text,bigint,text,text,boolean),public.reservation_claim_fulfilment(uuid),
 public.reservation_ack_fulfilment(uuid) from public,anon,authenticated;
grant execute on function public.reservation_catalog(),public.reservation_attempt(uuid,text),
 public.reservation_create(text,text,jsonb,jsonb,text,boolean,bigint,text),public.reservation_claim_create(uuid),
 public.reservation_bind(uuid,text,text,bigint),public.reservation_request_cancel(uuid),
 public.reservation_settle(uuid,text,text,text,text,bigint,text,text,boolean),public.reservation_claim_fulfilment(uuid),
 public.reservation_ack_fulfilment(uuid) to service_role;

-- Prevent catalogue edits/deletions that would invalidate outstanding holds.
-- Deferred trigger sees the final inventory and hold state at COMMIT, including
-- atomic paid-consumption updates which remove their own holds before commit.
create or replace function public.reservation_guard_product() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
declare p public.products%rowtype; h record; available integer; variant_count integer;
begin
 if not exists(select 1 from public.reservation_holds where product_key=old.legacy_id) then return null; end if;
 select * into p from public.products where legacy_id=old.legacy_id;
 if not found or p.stock<(select sum(quantity) from public.reservation_holds where product_key=old.legacy_id) then
   raise exception 'Inventory is reserved';
 end if;
 for h in select variant_key,sum(quantity) as required from public.reservation_holds
   where product_key=old.legacy_id group by variant_key loop
   if h.variant_key='' then
     if jsonb_array_length(p.variants)>0 then raise exception 'Inventory variant is reserved'; end if;
   else
     select count(*),min((v->>'stock')::int) into variant_count,available from jsonb_array_elements(p.variants) v where v->>'id'=h.variant_key;
     if variant_count<>1 or available is null or available<h.required then raise exception 'Inventory variant is reserved'; end if;
   end if;
 end loop;
 return null;
end $$;
revoke all on function public.reservation_guard_product() from public,anon,authenticated;
drop trigger if exists reservation_product_guard on public.products;
create constraint trigger reservation_product_guard after update or delete on public.products
deferrable initially deferred for each row execute function public.reservation_guard_product();

-- Keep the existing legacy payment RPC body intact except for a fail-closed
-- check: reservation orders can NEVER be consumed by the legacy webhook RPC.
create or replace function public.process_stripe_checkout_payment(
  p_event_id text,
  p_order_id uuid,
  p_amount_total bigint
)
returns table(processed boolean, reason text)
language plpgsql
security definer
set search_path = public
as $$
declare
  inserted_count integer;
  order_total numeric(10, 2);
  order_status text;
  expected_amount bigint;
  stock_item record;
  product_row public.products%rowtype;
  updated_variants jsonb;
begin
  if exists(select 1 from public.reservation_attempts where id=p_order_id) then
    raise exception 'Reservation order requires reservation settlement';
  end if;
  if coalesce(trim(p_event_id), '') = '' then
    raise exception 'Stripe event-id mangler';
  end if;

  insert into public.stripe_webhook_events (event_id, order_id)
  values (p_event_id, p_order_id)
  on conflict (event_id) do nothing;
  get diagnostics inserted_count = row_count;

  if inserted_count = 0 then
    return query select false, 'duplicate'::text;
    return;
  end if;

  select total, status
  into order_total, order_status
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'Ordren findes ikke';
  end if;

  expected_amount := round(order_total * 100)::bigint;
  if p_amount_total <> expected_amount then
    raise exception 'Stripe-beløb stemmer ikke med ordren';
  end if;

  if order_status in ('paid', 'packed', 'sent') then
    return query select false, 'already_paid'::text;
    return;
  end if;

  for stock_item in
    select
      item.value ->> 'id' as product_id,
      item.value #>> '{selectedVariant,id}' as variant_id,
      count(*)::integer as quantity
    from public.order_lines ol
    cross join lateral jsonb_array_elements(ol.items) as item(value)
    where ol.order_id = p_order_id
      and coalesce(item.value ->> 'id', '') <> ''
    group by item.value ->> 'id', item.value #>> '{selectedVariant,id}'
    order by item.value ->> 'id', item.value #>> '{selectedVariant,id}'
  loop
    select *
    into product_row
    from public.products
    where legacy_id = stock_item.product_id
    for update;

    if not found then
      continue;
    end if;

    updated_variants := product_row.variants;
    if coalesce(stock_item.variant_id, '') <> '' then
      select coalesce(
        jsonb_agg(
          case
            when variant.value ->> 'id' = stock_item.variant_id
              then jsonb_set(
                variant.value,
                '{stock}',
                to_jsonb(greatest(0, coalesce((variant.value ->> 'stock')::integer, 0) - stock_item.quantity))
              )
            else variant.value
          end
          order by variant.ordinality
        ),
        '[]'::jsonb
      )
      into updated_variants
      from jsonb_array_elements(coalesce(product_row.variants, '[]'::jsonb))
        with ordinality as variant(value, ordinality);
    end if;

    update public.products
    set
      stock = greatest(0, coalesce(stock, 0) - stock_item.quantity),
      variants = updated_variants
    where id = product_row.id;
  end loop;

  update public.orders
  set status = 'paid'
  where id = p_order_id;

  return query select true, 'processed'::text;
end;
$$;

revoke all on function public.process_stripe_checkout_payment(text, uuid, bigint) from public, anon, authenticated;
grant execute on function public.process_stripe_checkout_payment(text, uuid, bigint) to service_role;

commit;
