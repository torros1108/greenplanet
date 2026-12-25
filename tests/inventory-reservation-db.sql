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
