create table if not exists public.store_item_reservations (
  item_id uuid primary key references public.gallery_images(id) on delete cascade,
  reservation_id uuid not null,
  expires_at timestamptz not null
);

create index if not exists store_item_reservations_reservation_id_idx
  on public.store_item_reservations(reservation_id);

alter table public.store_item_reservations enable row level security;
revoke all on public.store_item_reservations from public, anon, authenticated;
grant all on public.store_item_reservations to service_role;

create table if not exists public.store_orders (
  id uuid primary key default gen_random_uuid(),
  stripe_session_id text not null unique,
  stripe_payment_intent_id text,
  customer_email text,
  customer_name text,
  amount_total bigint not null check (amount_total >= 0),
  currency text not null default 'usd',
  item_ids uuid[] not null,
  items jsonb not null default '[]'::jsonb,
  shipping_details jsonb,
  status text not null default 'paid' check (status in ('paid', 'refunded', 'disputed')),
  paid_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

alter table public.store_orders enable row level security;
revoke all on public.store_orders from public, anon, authenticated;
grant all on public.store_orders to service_role;

create or replace function public.reserve_bright_moments_items(
  p_item_ids uuid[],
  p_reservation_id uuid
)
returns table(id uuid, title text, price_cents integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_valid integer;
  v_reserved integer;
  v_distinct integer;
begin
  if p_reservation_id is null
     or p_item_ids is null
     or cardinality(p_item_ids) < 1
     or cardinality(p_item_ids) > 10 then
    return;
  end if;

  select count(distinct item_id)
    into v_distinct
    from unnest(p_item_ids) as supplied(item_id);

  if v_distinct <> cardinality(p_item_ids) then
    return;
  end if;

  delete from public.store_item_reservations
    where expires_at <= now();

  select count(*)
    into v_valid
    from public.gallery_images
    where gallery_images.id = any(p_item_ids)
      and gallery_images.section = 'store'
      and gallery_images.available = true
      and gallery_images.price_cents >= 50;

  if v_valid <> cardinality(p_item_ids) then
    return;
  end if;

  insert into public.store_item_reservations(item_id, reservation_id, expires_at)
    select gallery_images.id, p_reservation_id, now() + interval '36 minutes'
    from public.gallery_images
    where gallery_images.id = any(p_item_ids)
    on conflict (item_id) do nothing;

  get diagnostics v_reserved = row_count;

  if v_reserved <> cardinality(p_item_ids) then
    delete from public.store_item_reservations
      where reservation_id = p_reservation_id;
    return;
  end if;

  return query
    select gallery_images.id, gallery_images.title, gallery_images.price_cents
    from public.gallery_images
    where gallery_images.id = any(p_item_ids);
end;
$$;

revoke all on function public.reserve_bright_moments_items(uuid[], uuid) from public, anon, authenticated;
grant execute on function public.reserve_bright_moments_items(uuid[], uuid) to service_role;

create or replace function public.complete_bright_moments_order(
  p_reservation_id uuid,
  p_stripe_session_id text,
  p_stripe_payment_intent_id text,
  p_customer_email text,
  p_customer_name text,
  p_amount_total bigint,
  p_currency text,
  p_shipping_details jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item_ids uuid[];
  v_items jsonb;
begin
  if exists (
    select 1 from public.store_orders
    where stripe_session_id = p_stripe_session_id
  ) then
    delete from public.store_item_reservations
      where reservation_id = p_reservation_id;
    return;
  end if;

  select
    array_agg(gallery_images.id order by gallery_images.sort_order, gallery_images.created_at),
    jsonb_agg(
      jsonb_build_object(
        'id', gallery_images.id,
        'title', gallery_images.title,
        'price_cents', gallery_images.price_cents
      )
      order by gallery_images.sort_order, gallery_images.created_at
    )
  into v_item_ids, v_items
  from public.store_item_reservations
  join public.gallery_images
    on gallery_images.id = store_item_reservations.item_id
  where store_item_reservations.reservation_id = p_reservation_id;

  if coalesce(cardinality(v_item_ids), 0) = 0 then
    raise exception 'Bright Moments item reservation was not found';
  end if;

  insert into public.store_orders(
    stripe_session_id,
    stripe_payment_intent_id,
    customer_email,
    customer_name,
    amount_total,
    currency,
    item_ids,
    items,
    shipping_details,
    status
  )
  values (
    p_stripe_session_id,
    p_stripe_payment_intent_id,
    p_customer_email,
    p_customer_name,
    p_amount_total,
    coalesce(nullif(p_currency, ''), 'usd'),
    v_item_ids,
    coalesce(v_items, '[]'::jsonb),
    p_shipping_details,
    'paid'
  )
  on conflict (stripe_session_id) do nothing;

  update public.gallery_images
    set available = false
    where id = any(v_item_ids)
      and section = 'store';

  delete from public.store_item_reservations
    where reservation_id = p_reservation_id;
end;
$$;

revoke all on function public.complete_bright_moments_order(uuid, text, text, text, text, bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.complete_bright_moments_order(uuid, text, text, text, text, bigint, text, jsonb) to service_role;

create or replace function public.release_bright_moments_reservation(
  p_reservation_id uuid
)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.store_item_reservations
  where reservation_id = p_reservation_id;
$$;

revoke all on function public.release_bright_moments_reservation(uuid) from public, anon, authenticated;
grant execute on function public.release_bright_moments_reservation(uuid) to service_role;
