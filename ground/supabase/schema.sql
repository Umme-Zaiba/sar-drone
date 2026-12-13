-- Cloud copy of REAL drone flights (simulation runs are never uploaded).
-- Run once in Supabase Dashboard -> SQL Editor -> New query -> paste -> Run.
-- Safe to run again after an update: it only adds what is missing.
-- Also create a PRIVATE Storage bucket named "sar-images" (Storage -> New bucket).

create table if not exists public.flights (
  id text primary key,                     -- e.g. F20261213-161014 (same id as on the laptop)
  mode text not null default 'drone',
  started_at double precision not null,    -- Unix time (seconds)
  ended_at double precision,
  edge_url text,
  summary jsonb,                           -- people found, confirmed, false alarms, battery ...
  updated_at timestamptz not null default now()
);

create table if not exists public.incidents (
  id bigint generated always as identity primary key,
  flight_id text not null,
  local_id bigint not null,                -- person number on the laptop (#1, #2 ...)
  first_seen double precision not null,
  last_seen double precision not null,
  lat double precision not null,
  lon double precision not null,
  hits int not null default 1,
  best_confidence real not null,           -- detector score 0-1
  image_path text,                         -- path inside the sar-images bucket
  verified boolean,                        -- AI double-check: true person, false no person
  description text,
  status text not null default 'new',      -- new / confirmed / dismissed / rescued
  created_at timestamptz not null default now(),
  unique (flight_id, local_id)
);
-- columns added after the first version
alter table public.incidents add column if not exists ai_confidence real;
alter table public.incidents add column if not exists assessment jsonb;

-- Lock the tables down: only the service-role key (used by the laptop) can read or write.
alter table public.flights enable row level security;
alter table public.incidents enable row level security;

-- Handy view for the Supabase Table Editor: every person with their flight.
create or replace view public.people_found as
select i.flight_id, i.local_id as person, i.status, i.lat, i.lon,
       round(i.best_confidence::numeric, 2) as detector_score, i.verified as ai_says_person,
       i.ai_confidence, i.description, i.hits as times_seen,
       to_timestamp(i.first_seen) as first_seen, to_timestamp(i.last_seen) as last_seen,
       'https://www.google.com/maps/search/?api=1&query=' || i.lat || ',' || i.lon as google_maps,
       f.mode, to_timestamp(f.started_at) as flight_started
from public.incidents i left join public.flights f on f.id = i.flight_id;
