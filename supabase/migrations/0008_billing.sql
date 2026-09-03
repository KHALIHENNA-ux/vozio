-- Vozio Phase 4 - billing.
--
-- Stripe holds the truth about money. These tables are a PROJECTION of it, kept
-- current by the webhook, so a dashboard page can answer "what plan am I on and
-- how many minutes have I used" without a Stripe round trip on every render.
-- Nothing here is ever the basis for what a customer is charged - that is
-- Stripe's invoice, computed from prices whose included bundle is expressed as a
-- $0 first tier. We report usage; we do not price it.
--
-- Idempotent, like every migration before it.

-- ---------------------------------------------------------------------------
-- subscriptions - one row per merchant
-- ---------------------------------------------------------------------------
create table if not exists subscriptions (
  id uuid primary key default gen_random_uuid(),
  -- unique: a merchant has one subscription. A second one would mean two
  -- answers to "what am I paying for", and the dashboard would pick one at
  -- random.
  merchant_id uuid not null unique references merchants(id) on delete cascade,

  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  -- The subscription item ids, so a plan change can swap prices in place rather
  -- than guessing which item is which by matching price ids back to config.
  stripe_flat_item_id text,
  stripe_overage_item_id text,

  plan_key text,
  status text,

  -- Read from the subscription ITEM, not the subscription: as of API version
  -- 2026-08-26.dahlia the period fields live on items. Verified against the
  -- current API reference before this was written.
  current_period_start timestamptz,
  current_period_end timestamptz,

  cancel_at_period_end boolean not null default false,
  trial_end timestamptz,

  -- Snapshots, so an invoice from three months ago still explains itself after
  -- the catalogue in lib/billing/plans.ts has moved on.
  included_minutes int,
  overage_cents_per_minute int,

  -- Stripe does not guarantee event order. A stale 'updated' arriving after a
  -- 'deleted' must not resurrect a cancelled subscription, so every write
  -- compares against this first.
  last_event_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint subscriptions_status_check check (
    status is null or status in (
      'trialing', 'active', 'past_due', 'canceled',
      'incomplete', 'incomplete_expired', 'unpaid', 'paused'
    )
  ),
  constraint subscriptions_plan_check check (
    plan_key is null or plan_key in ('starter', 'growth', 'scale')
  )
);

create index if not exists subscriptions_customer_idx on subscriptions (stripe_customer_id);

-- ---------------------------------------------------------------------------
-- billing_events - the idempotency ledger
-- ---------------------------------------------------------------------------
-- Stripe explicitly warns that an endpoint may receive the same event more than
-- once, and that `created` must not be used to order or deduplicate. So the
-- event id is the primary key and the handler inserts it BEFORE doing any work:
-- a duplicate delivery loses the insert and returns 200 without touching
-- anything. This table is also the first place to look when a subscription's
-- state is wrong, because it says exactly what arrived and when.
create table if not exists billing_events (
  stripe_event_id text primary key,
  type text not null,
  merchant_id uuid references merchants(id) on delete set null,
  stripe_created timestamptz,
  received_at timestamptz not null default now(),
  handled_at timestamptz,
  error text
);

create index if not exists billing_events_received_idx on billing_events (received_at desc);

-- ---------------------------------------------------------------------------
-- usage lives on the call that produced it
-- ---------------------------------------------------------------------------
-- No separate usage table on purpose: a call IS the usage record, and a second
-- copy would be free to drift from the first. metered_at is what makes double
-- reporting structurally impossible rather than merely unlikely.
alter table calls add column if not exists billable_minutes int;
alter table calls add column if not exists metered_at timestamptz;
alter table calls add column if not exists meter_event_id text;

-- The usage query is "this merchant's calls inside this billing period".
create index if not exists calls_merchant_created_idx on calls (merchant_id, created_at);
-- The catch-up sweep's query: anything billable that Stripe has not been told
-- about. Partial, because the rows it looks for are a small minority.
create index if not exists calls_unmetered_idx on calls (created_at)
  where metered_at is null and billable_minutes is not null;

-- ---------------------------------------------------------------------------
-- Grants and RLS - the same posture as every other table
-- ---------------------------------------------------------------------------
-- subscriptions: a merchant may READ their own. Nothing may write it from a
-- browser, ever. The only writer is the Stripe webhook holding the service-role
-- key, because the only source of truth is Stripe. A merchant who could write
-- this row could give themselves the Scale plan with an UPDATE.
alter table subscriptions enable row level security;
revoke all on subscriptions from anon, authenticated;
grant select on subscriptions to authenticated;

drop policy if exists subscriptions_select on subscriptions;
create policy subscriptions_select on subscriptions
  for select to authenticated
  using (merchant_id in (select public.user_merchant_ids()));

-- billing_events: no grants at all. Machine-only, like flow_defaults.
alter table billing_events enable row level security;
revoke all on billing_events from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Backfill billable_minutes for calls that already exist
-- ---------------------------------------------------------------------------
-- The same rule the code applies, stated once in SQL so history and future
-- agree: a connected call bills ceil(seconds / 60) with a floor of 1 minute; a
-- call that never connected bills nothing. metered_at stays null, and these are
-- deliberately NOT swept to Stripe - they predate billing, and Stripe only
-- accepts meter events within 35 days anyway.
update calls
   set billable_minutes = case
         when status in ('no-answer', 'failed') then 0
         when coalesce(duration_sec, 0) <= 0 then 0
         else greatest(1, ceil(duration_sec::numeric / 60))::int
       end
 where billable_minutes is null;
