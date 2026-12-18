-- HaulLane — PostgreSQL schema for Supabase.
-- Optional: server.js creates these tables automatically on first start.
-- Run this in Supabase Dashboard -> SQL Editor if you prefer to create
-- them manually (or to inspect what will be created).

create table if not exists users (
  id bigserial primary key,
  username text unique not null,
  pass_hash text not null,
  salt text not null,
  role text not null check (role in ('admin','dispatcher','driver','shipper')),
  driver_id text,
  created_at timestamptz not null default now()
);

create table if not exists sessions (
  token_hash text primary key,
  user_id bigint not null references users(id) on delete cascade,
  expires_at timestamptz not null
);

create table if not exists drivers (
  id text primary key,
  name text not null,
  truck text not null default ''
);

create table if not exists orders (
  id text primary key,
  status text not null,
  driver_id text,
  price numeric not null default 0,
  miles numeric not null default 0,
  payload jsonb not null,           -- vehicle, pickup, delivery, inspections, photos, signatures
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_orders_status on orders(status);
create index if not exists idx_orders_driver on orders(driver_id);

create table if not exists invoices (
  id text primary key,
  order_id text not null,
  amount numeric not null default 0,
  status text not null,
  issued date,
  due date,
  payload jsonb not null
);
create index if not exists idx_invoices_order on invoices(order_id);

create table if not exists activity (
  id bigserial primary key,
  at date not null,
  text_ru text not null,
  text_en text not null
);

create table if not exists meta (
  key text primary key,
  value text not null
);

-- IMPORTANT: tables in the public schema are exposed through Supabase's
-- REST API. Row Level Security with no policies = anon/authenticated
-- roles can read/write nothing. Only the HaulLane server (direct
-- Postgres connection via DATABASE_URL) accesses the data.
alter table users enable row level security;
alter table sessions enable row level security;
alter table drivers enable row level security;
alter table orders enable row level security;
alter table invoices enable row level security;
alter table activity enable row level security;
alter table meta enable row level security;
