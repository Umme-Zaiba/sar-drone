-- Run once in Supabase Dashboard -> SQL Editor. Also create a PRIVATE Storage bucket named "sar-images".
create table if not exists public.incidents (
  id bigint generated always as identity primary key,
  flight_id text not null,
  local_id bigint not null,
  first_seen double precision not null,
  last_seen double precision not null,
  lat double precision not null,
  lon double precision not null,
  hits int not null default 1,
  best_confidence real not null,
  image_path text,
  verified boolean,
  description text,
  status text not null default 'new',
  created_at timestamptz not null default now(),
  unique (flight_id, local_id)
);
-- Lock the table down: only the service-role key (used by the laptop) can write.
alter table public.incidents enable row level security;
