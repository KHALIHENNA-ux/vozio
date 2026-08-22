-- Vozio Phase 1 — minimal schema
-- merchants → agents → calls

create table if not exists merchants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz default now()
);

create table if not exists agents (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid references merchants(id),
  name text not null,
  languages text[] default '{darija,french,english}',
  voice_id text,               -- ElevenLabs voice id
  disclosure_line text,        -- spoken AI disclosure
  business_info jsonb,         -- hours, address, pricing... served by the tool
  created_at timestamptz default now()
);

create table if not exists calls (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid references merchants(id),
  agent_id uuid references agents(id),
  direction text default 'in',
  from_number text,
  to_number text,
  status text,                 -- completed / failed / no-answer
  duration_sec int,
  recording_url text,
  transcript jsonb,
  created_at timestamptz default now()
);

-- Tables are only accessed by the backend via the service-role key (which
-- bypasses RLS). Enabling RLS with no policies blocks the public anon key
-- from reading anything through Supabase's auto-generated REST API.
alter table merchants enable row level security;
alter table agents enable row level security;
alter table calls enable row level security;
