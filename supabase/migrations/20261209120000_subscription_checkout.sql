begin;
create table public.subscription_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  plan public.subscription_plan not null,
  amount_rial bigint not null check (amount_rial > 0),
  minutes integer not null check (minutes > 0),
  track_id bigint unique,
  receipt_id uuid unique references public.signup_requests(id) on delete set null,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
alter table public.subscription_orders enable row level security;
revoke all on public.subscription_orders from public, anon, authenticated;
grant select,insert,update on public.subscription_orders to service_role;
create index subscription_orders_lookup on public.subscription_orders(user_id,created_at desc);

-- Serialize checkout creation for this account, including requests from a second device.
create function public.reserve_subscription_order(request_id uuid, owner_id uuid, chosen_plan public.subscription_plan,
  price bigint, duration integer) returns uuid language plpgsql set search_path='' as $$
declare selected uuid;
begin
  perform 1 from public.profiles where id=owner_id and status <> 'rejected' for update;
  if not found then raise exception 'account unavailable'; end if;
  select id into selected from public.subscription_orders where id=request_id and user_id=owner_id;
  if selected is not null then return selected; end if;
  select o.id into selected from public.subscription_orders o
    left join public.signup_requests r on r.id=o.receipt_id
    where o.user_id=owner_id and o.plan=chosen_plan and o.amount_rial=price and o.minutes=duration
      and o.paid_at is null and (r.status='pending' or (o.receipt_id is null and o.created_at > now()-interval '10 minutes'))
    order by o.created_at desc limit 1;
  if selected is null then
    insert into public.subscription_orders(id,user_id,plan,amount_rial,minutes)
      values(request_id,owner_id,chosen_plan,price,duration) returning id into selected;
  end if;
  return selected;
end $$;
revoke all on function public.reserve_subscription_order(uuid,uuid,public.subscription_plan,bigint,integer) from public,anon,authenticated;
grant execute on function public.reserve_subscription_order(uuid,uuid,public.subscription_plan,bigint,integer) to service_role;

create function public.apply_subscription_order(order_id uuid) returns void
language plpgsql set search_path = '' as $$
declare o public.subscription_orders;
begin
  select * into strict o from public.subscription_orders where id=order_id for update;
  if o.paid_at is not null then return; end if;
  update public.profiles set plan=o.plan, status='active',
    start_date=case when end_date > now() then coalesce(start_date,now()) else now() end,
    end_date=greatest(now(),end_date) + make_interval(mins=>o.minutes)
    where id=o.user_id and status <> 'rejected';
  if not found then raise exception 'account unavailable'; end if;
  update public.subscription_orders set paid_at=now() where id=o.id;
end $$;
revoke all on function public.apply_subscription_order(uuid) from public, anon, authenticated;
grant execute on function public.apply_subscription_order(uuid) to service_role;

create table public.checkout_recovery (
  user_id uuid primary key references auth.users(id) on delete cascade,
  digest text not null unique
);
alter table public.checkout_recovery enable row level security;
revoke all on public.checkout_recovery from public,anon,authenticated;
grant select,insert,delete on public.checkout_recovery to service_role;
create function public.attach_checkout_receipt(order_id uuid, owner_id uuid, receipt_path text, note text)
returns uuid language plpgsql set search_path='' as $$
declare o public.subscription_orders; p public.profiles; rid uuid;
begin
  select * into strict o from public.subscription_orders where id=order_id and user_id=owner_id for update;
  if o.paid_at is not null then raise exception 'order already paid'; end if;
  if o.receipt_id is not null then return o.receipt_id; end if;
  select * into strict p from public.profiles where id=owner_id and status <> 'rejected';
  if receipt_path is not null and (split_part(receipt_path,'/',1) <> left(regexp_replace(lower(p.username),'[^a-z0-9_.-]','','g'),60)
    or receipt_path !~ '^[a-z0-9_.-]+/renew-[0-9]+-[a-z0-9]+[.](jpg|jpeg|png|gif|webp|heic|heif)$') then
    raise exception 'invalid receipt path';
  end if;
  insert into public.signup_requests(first_name,last_name,username,plan,payment_confirmed,password_set,
    request_type,target_user_id,receipt_url,receipt_note)
    values(coalesce(p.first_name,''),coalesce(p.last_name,''),p.username,o.plan,true,true,
    'renewal',p.id,receipt_path,concat_ws(' — ',note, (o.amount_rial/10)::text || ' تومان')) returning id into rid;
  update public.subscription_orders set receipt_id=rid where id=o.id;
  return rid;
end $$;
revoke all on function public.attach_checkout_receipt(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.attach_checkout_receipt(uuid,uuid,text,text) to service_role;
commit;
