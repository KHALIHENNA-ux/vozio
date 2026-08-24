-- Vozio Phase 3 step 3 - order status history.
--
-- The orders screen needs to answer "what happened to this order", and the row
-- itself only carries the CURRENT status. Every earlier transition - pending ->
-- calling -> no_answer -> calling -> confirmed - was previously unrecoverable.
--
-- History is written by a trigger rather than by the routes that change status.
-- There are four writers already (the machine trigger, the record_order_outcome
-- tool, the end-of-call webhook, and now the dashboard), and any of them could
-- forget to log. A trigger cannot be forgotten, and it also captures changes
-- made by hand in the SQL editor, which is exactly when history matters most.

create table if not exists order_events (
  id uuid primary key default gen_random_uuid(),
  -- cascade, unlike the call/order pointers in 0003: history is part of the
  -- order, so deleting the order for a GDPR request must take it along rather
  -- than leaving orphaned rows behind.
  order_id uuid not null references orders_sync(id) on delete cascade,
  merchant_id uuid not null references merchants(id) on delete cascade,
  from_status text,
  to_status text not null,
  source text not null,
  note text,
  attempts int,
  call_id uuid references calls(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists order_events_order_idx on order_events (order_id, created_at);

-- security definer: the merchant role has no INSERT privilege on order_events
-- (below), and must not - history is append-only and machine-written. The
-- trigger therefore writes as the owner. search_path is pinned for the same
-- reason as user_merchant_ids().
create or replace function public.log_order_status_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_claims jsonb;
  v_role text;
  v_source text;
begin
  -- Who changed it. NOT current_user: inside a security-definer function that
  -- is always the function owner, so every row would read 'postgres' and the
  -- column would be worthless. PostgREST puts the caller's JWT claims in this
  -- setting, which distinguishes a merchant acting in the dashboard from a
  -- machine route holding the service-role key. A direct psql session has no
  -- claims at all and falls back to the login role.
  begin
    v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception
    when others then v_claims := null;
  end;

  v_role := coalesce(v_claims ->> 'role', session_user);
  v_source := case v_role
    when 'authenticated' then 'dashboard'
    when 'service_role' then 'machine'
    else v_role
  end;

  if TG_OP = 'INSERT' then
    insert into order_events (order_id, merchant_id, from_status, to_status, source, note, attempts, call_id)
    values (NEW.id, NEW.merchant_id, null, NEW.status, v_source, 'order created', NEW.attempts, NEW.last_call_id);
    return NEW;
  end if;

  if NEW.status is distinct from OLD.status then
    insert into order_events (order_id, merchant_id, from_status, to_status, source, note, attempts, call_id)
    values (
      NEW.id,
      NEW.merchant_id,
      OLD.status,
      NEW.status,
      v_source,
      -- callback_note first: when a customer asked for a callback that note is
      -- the thing the merchant needs to read, and outcome_reason is often null.
      coalesce(nullif(NEW.callback_note, ''), nullif(NEW.outcome_reason, '')),
      NEW.attempts,
      NEW.last_call_id
    );
  end if;

  return NEW;
end
$$;

drop trigger if exists orders_sync_status_history on orders_sync;
create trigger orders_sync_status_history
  after insert or update on orders_sync
  for each row execute function public.log_order_status_change();

-- Same posture as every other table: revoke Supabase's default grants first,
-- then hand back only select. No insert/update/delete for anyone but the
-- trigger, so history cannot be edited or quietly pruned by a merchant.
alter table order_events enable row level security;
revoke all on order_events from anon, authenticated;
grant select on order_events to authenticated;

drop policy if exists order_events_select on order_events;
create policy order_events_select on order_events
  for select to authenticated
  using (merchant_id in (select public.user_merchant_ids()));

-- Orders that already existed get one synthetic event so their detail page is
-- not blank. Marked 'backfill' rather than pretending to be a real transition.
insert into order_events (order_id, merchant_id, from_status, to_status, source, note, attempts, call_id, created_at)
select o.id, o.merchant_id, null, o.status, 'backfill',
       'status when history was introduced - earlier transitions were not recorded',
       o.attempts, o.last_call_id, coalesce(o.updated_at, o.created_at, now())
from orders_sync o
where not exists (select 1 from order_events e where e.order_id = o.id);
