-- Vozio Phase 3 step 1 - merchant identity and real RLS.
--
-- Until now every table was "RLS enabled, no policies", which is secure only
-- because the sole caller was the backend holding the service-role key (which
-- bypasses RLS entirely). Phase 3 puts a browser on the other end of the
-- connection, carrying a user JWT. From here the policies below ARE the
-- security boundary between one merchant and another's customer data.

-- Who may see which merchant. A join table rather than merchants.owner_id:
-- merchants will have staff, and retrofitting that onto live data is worse than
-- paying for it now.
create table if not exists merchant_users (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references merchants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'owner',
  created_at timestamptz default now(),
  unique (merchant_id, user_id),
  constraint merchant_users_role_check check (role in ('owner', 'staff'))
);

create index if not exists merchant_users_user_idx on merchant_users (user_id);

-- Which merchants the CURRENT user belongs to.
--
-- security definer on purpose: this is called from inside the policies of other
-- tables, and a plain query against merchant_users there would re-enter
-- merchant_users' own policy. Postgres tolerates that but it is a well-known
-- source of infinite recursion once the policy set grows, and it is slower.
-- search_path is pinned so the function cannot be hijacked by a caller-set path.
create or replace function public.user_merchant_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select merchant_id from merchant_users where user_id = auth.uid()
$$;

revoke all on function public.user_merchant_ids() from public, anon;
grant execute on function public.user_merchant_ids() to authenticated;

alter table merchant_users enable row level security;

-- ---------------------------------------------------------------------------
-- Privileges. RLS filters rows; GRANT decides whether the role may touch the
-- table at all. Both are needed - a policy on a table the role cannot select
-- from is dead weight, and a grant without a policy exposes everything.
--
-- anon is revoked outright: an unauthenticated visitor has no business reading
-- any of this, and relying on "the policies will return zero rows" is a thinner
-- defence than not granting access in the first place.
--
-- authenticated is revoked FIRST for the same reason. Supabase's default
-- privileges grant ALL on new public tables to anon/authenticated, so these
-- tables already carried DELETE and UPDATE everywhere; granting the intended
-- subset afterwards does not take the rest away. Without this revoke, a
-- merchant could DELETE their own orders (destroying the call/billing audit
-- trail) purely because no DELETE policy existed to stop them — RLS would
-- silently match zero rows, which is safe by accident rather than by design.
-- ---------------------------------------------------------------------------
revoke all on merchants, agents, flows, orders_sync, calls, merchant_users
  from anon, authenticated;

grant select on merchants, agents, calls, merchant_users to authenticated;
grant select, update on flows to authenticated;
grant select, insert, update on orders_sync to authenticated;

-- ---------------------------------------------------------------------------
-- Policies. Read access follows merchant membership everywhere. Writes are
-- deliberately narrow: a merchant may add orders (manual entry, CSV upload) and
-- edit their flow config, and nothing else. calls, agents and merchants are
-- written only by the backend with the service-role key.
-- ---------------------------------------------------------------------------

drop policy if exists merchant_users_select on merchant_users;
create policy merchant_users_select on merchant_users
  for select to authenticated
  using (user_id = auth.uid());

drop policy if exists merchants_select on merchants;
create policy merchants_select on merchants
  for select to authenticated
  using (id in (select public.user_merchant_ids()));

drop policy if exists agents_select on agents;
create policy agents_select on agents
  for select to authenticated
  using (merchant_id in (select public.user_merchant_ids()));

drop policy if exists flows_select on flows;
create policy flows_select on flows
  for select to authenticated
  using (agent_id in (select id from agents where merchant_id in (select public.user_merchant_ids())));

-- USING picks which rows may be updated; WITH CHECK validates the result. Both
-- are required: without WITH CHECK a merchant could update their own flow row
-- and reassign it to another merchant's agent on the way out.
drop policy if exists flows_update on flows;
create policy flows_update on flows
  for update to authenticated
  using (agent_id in (select id from agents where merchant_id in (select public.user_merchant_ids())))
  with check (agent_id in (select id from agents where merchant_id in (select public.user_merchant_ids())));

drop policy if exists orders_select on orders_sync;
create policy orders_select on orders_sync
  for select to authenticated
  using (merchant_id in (select public.user_merchant_ids()));

drop policy if exists orders_insert on orders_sync;
create policy orders_insert on orders_sync
  for insert to authenticated
  with check (merchant_id in (select public.user_merchant_ids()));

drop policy if exists orders_update on orders_sync;
create policy orders_update on orders_sync
  for update to authenticated
  using (merchant_id in (select public.user_merchant_ids()))
  with check (merchant_id in (select public.user_merchant_ids()));

drop policy if exists calls_select on calls;
create policy calls_select on calls
  for select to authenticated
  using (merchant_id in (select public.user_merchant_ids()));
