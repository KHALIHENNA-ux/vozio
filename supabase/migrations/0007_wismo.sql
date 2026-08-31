-- Vozio Phase 2 - wismo (inbound "where is my order").
--
-- Two things happen here: orders_sync learns to carry a FULFILMENT state, and
-- the inbound greeting learns to say that the call is recorded.
--
-- Idempotent, like every migration before it.

-- ---------------------------------------------------------------------------
-- Fulfilment, as its own axis
-- ---------------------------------------------------------------------------
-- orders_sync.status is the cod_confirm state machine: pending -> calling ->
-- confirmed | cancelled | callback_requested | no_answer | failed. Three pieces
-- of code key off exactly that vocabulary - DIALLABLE and the atomic claim in
-- lib/flows/cod-confirm-runner.ts, and the fallback in the end-of-call webhook.
-- Adding 'shipped' or 'delivered' to it would put an order into a state the
-- dialler has no rule for, and the failure mode of that is phoning a customer
-- who already has their parcel.
--
-- So fulfilment gets its own nullable column and its own check. The two axes are
-- independent on purpose: an order can be confirmed-and-shipped, or
-- confirmed-and-not-yet-packed. wismo reads both - lib/flows/wismo.ts falls back
-- to the cod_confirm status when fulfilment has never been set, which is the
-- case for every order that exists today.
alter table orders_sync add column if not exists fulfillment_status text;
alter table orders_sync add column if not exists expected_delivery_date date;
alter table orders_sync add column if not exists tracking_ref text;
alter table orders_sync add column if not exists carrier text;

-- Dropped and recreated rather than added conditionally, so re-running this file
-- after editing the vocabulary actually applies the edit. The same list lives in
-- FULFILLMENT_STATUSES in lib/flows/wismo.ts - change both together.
alter table orders_sync drop constraint if exists orders_sync_fulfillment_status_check;
alter table orders_sync add constraint orders_sync_fulfillment_status_check check (
  fulfillment_status is null or fulfillment_status in (
    'packed',           -- ready, not yet collected
    'shipped',          -- with the carrier
    'out_for_delivery', -- with the courier today
    'delivered',        -- done
    'failed_delivery',  -- an attempt did not succeed; usually retried
    'returned',         -- came back to the merchant
    'cancelled'         -- fulfilment stopped
  )
);

-- wismo's working query: "which orders belong to the number now on the line".
-- Only (merchant_id, status) existed, and that is the dialler's query, not this
-- one.
create index if not exists orders_sync_merchant_phone_idx
  on orders_sync (merchant_id, customer_phone);

-- ---------------------------------------------------------------------------
-- The inbound greeting now says the call is recorded
-- ---------------------------------------------------------------------------
-- Every call stores artifact.recordingUrl (see the vapi webhook), and the
-- inbound greeting never said so - while the outbound cod_confirm disclosure
-- always has. Morocco's Law 09-08 expects a person to be informed when their
-- data is collected, and the EU AI Act line about being an AI is already spoken,
-- so this is one more clause in the same breath rather than a new sentence.
--
-- provision_merchant() writes the greeting a NEW merchant gets. Postgres cannot
-- patch a function body, so the whole function is replaced. What follows is
-- 0005's function copied verbatim with exactly two changes: the recording clause
-- in the greeting, and a disabled wismo flow row. Everything else - the claim
-- logic, the idempotency check, the pinned search_path - is untouched, because
-- retyping a working security-definer function is how subtle bugs get in.
--
-- The Darija stays pure-ASCII u-escapes inside an E'' literal, for the reason
-- 0005 and the seed both give: raw RTL text reorders when it is pasted through a
-- browser, and a corrupted greeting is spoken to every caller. The clause here
-- is asserted at generation time to be the same escapes the cod_confirm
-- disclosure in seed.sql already uses.

create or replace function public.provision_merchant()
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_email text;
  v_merchant uuid;
  v_agent uuid;
  v_claim bootstrap_merchant_claims%ROWTYPE;
  v_name text;
begin
  if v_user is null then
    raise exception 'provision_merchant: not authenticated';
  end if;

  -- Already provisioned - return, do not duplicate.
  select merchant_id into v_merchant
    from merchant_users where user_id = v_user limit 1;
  if v_merchant is not null then
    return v_merchant;
  end if;

  select email into v_email from auth.users where id = v_user;

  -- Claim an existing merchant if one is waiting for this address. Matching on
  -- the auth email is safe because Supabase has confirmed it before the user
  -- can reach here.
  select * into v_claim from bootstrap_merchant_claims
   where lower(email) = lower(v_email) and claimed_by is null;

  if found then
    insert into merchant_users (merchant_id, user_id, role)
      values (v_claim.merchant_id, v_user, 'owner');
    update bootstrap_merchant_claims
       set claimed_by = v_user, claimed_at = now()
     where email = v_claim.email;
    return v_claim.merchant_id;
  end if;

  -- Otherwise: a whole new business.
  v_name := coalesce(nullif(split_part(v_email, '@', 1), ''), 'My business');

  insert into merchants (name) values (v_name) returning id into v_merchant;

  insert into agents (merchant_id, name, disclosure_line, business_info)
    values (
      v_merchant,
      v_name || ' Reception',
      format(E'\u0633\u0644\u0627\u0645! \u0623\u0646\u0627 \u0645\u0633\u0627\u0639\u062F \u0635\u0648\u062A\u064A \u062F\u064A\u0627\u0644 %1$s\u060C \u0648\u0643\u0646\u0647\u0636\u0631 \u0645\u0639\u0627\u0643 \u0628\u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A. \u0647\u0627\u062F \u0627\u0644\u0645\u0643\u0627\u0644\u0645\u0629 \u0645\u0633\u062C\u0644\u0629. / Bonjour, je suis l''assistant vocal IA de %1$s. Cet appel est enregistr\u00E9. / Hi, I''m the AI voice assistant for %1$s. This call is recorded.', v_name),
      '{}'::jsonb
    )
    returning id into v_agent;

  -- Disabled on purpose: a merchant should consciously turn a calling service
  -- on, having seen the disclosure it will speak, rather than discover that
  -- signing up armed something that phones their customers.
  insert into flows (agent_id, type, enabled, config)
    values (
      v_agent,
      'cod_confirm',
      false,
      coalesce((select config from flow_defaults where type = 'cod_confirm'), '{}'::jsonb)
    );

  -- wismo, off for the same reason. The stakes run the other way round - it
  -- never phones anyone, it answers - but what it must not do before the
  -- merchant has decided is read order details to whoever calls the number.
  insert into flows (agent_id, type, enabled, config)
    values (
      v_agent,
      'wismo',
      false,
      coalesce((select config from flow_defaults where type = 'wismo'), '{}'::jsonb)
    );

  insert into merchant_users (merchant_id, user_id, role)
    values (v_merchant, v_user, 'owner');

  return v_merchant;
end
$$;

revoke all on function public.provision_merchant() from public, anon;
grant execute on function public.provision_merchant() to authenticated;

-- Merchants provisioned BEFORE this migration keep the greeting they already
-- have. It still discloses the AI, and an agent row is the merchant's own data -
-- edited from the dashboard rather than rewritten underneath them. The seeded
-- test agent is the exception: supabase/seed.sql owns that row and updates it.
