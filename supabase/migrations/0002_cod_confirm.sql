-- Vozio Phase 2 - cod_confirm (outbound COD order confirmation)
--
-- Adds the two tables the flow needs (flows, orders_sync) and links calls to
-- the order they were placed for. Idempotent, like 0001.

-- Per-agent, per-flow config. This is what makes a service "config-driven and
-- toggleable" instead of a separate product: the engine is one Vapi assistant,
-- and a flow row supplies the prompt/disclosure/limits it runs with.
create table if not exists flows (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references agents(id) on delete cascade,
  type text not null,          -- cod_confirm | inbound_faq | wismo | ...
  enabled boolean not null default false,
  config jsonb not null default '{}'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique (agent_id, type)
);

create table if not exists orders_sync (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references merchants(id),
  -- Free-form for the manual/API trigger; the Shopify order id in Phase 3.
  external_order_id text not null,
  customer_name text,
  customer_phone text not null,       -- E.164
  -- Chooses which disclosure language opens the call. The agent still switches
  -- to whatever the customer actually answers in.
  language_hint text,
  items jsonb not null default '[]'::jsonb,   -- [{ name, qty }]
  total_amount numeric(12, 2),
  currency text not null default 'MAD',
  status text not null default 'pending',
  attempts int not null default 0,
  last_call_id uuid references calls(id),
  -- Vapi's call id, written when the call is placed. Without it, a row stuck in
  -- 'calling' cannot be traced back to a call in the Vapi dashboard.
  last_vapi_call_id text,
  outcome_reason text,
  callback_note text,
  confirmed_at timestamptz,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  -- Idempotency: re-triggering the same order updates the row, never duplicates
  -- it, so a customer cannot be called twice for one order.
  unique (merchant_id, external_order_id),
  constraint orders_sync_status_check check (
    status in (
      'pending',            -- never called
      'calling',            -- a call is live right now
      'confirmed',          -- customer said yes
      'cancelled',          -- customer said no
      'callback_requested', -- bad time / wrong person / asked for a human
      'no_answer',          -- rang out, busy, or voicemail
      'failed'              -- the call itself errored
    )
  )
);

-- The trigger endpoint's working query: "what is callable for this merchant".
create index if not exists orders_sync_merchant_status_idx
  on orders_sync (merchant_id, status);

-- Outbound calls need to say which flow they ran and which order they were for.
-- calls.direction already exists and carries 'out'.
alter table calls add column if not exists flow text;
alter table calls add column if not exists order_id uuid references orders_sync(id);

-- Same posture as 0001: backend-only access via the service-role key, which
-- bypasses RLS. RLS on with no policies keeps the public anon key out.
alter table flows enable row level security;
alter table orders_sync enable row level security;
