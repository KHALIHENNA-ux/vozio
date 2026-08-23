-- Vozio Phase 3 step 2 - merchant provisioning.
--
-- Signup must produce a WHOLE merchant: a merchant row, an agent, a flow config
-- and the membership that grants access. If any part is missing the user lands
-- on a dashboard with no data and no way to fix it, so all of it happens inside
-- one function - one statement from the client, therefore one transaction.

-- Defaults for a newly provisioned flow, in one place rather than embedded in
-- the function body. The settings UI can also offer "reset to defaults" from
-- here later, and updating a default no longer means editing a migration.
create table if not exists flow_defaults (
  type text primary key,
  config jsonb not null,
  updated_at timestamptz default now()
);

-- A one-shot mapping from an email address to an EXISTING merchant, so a
-- specific person can be handed an existing business on first login instead of
-- getting a fresh empty one.
--
-- This exists for founder dogfooding: the seeded Cafe Atlas merchant already
-- carries the Phase 1/2 call history and TEST-1001. It is deliberately a table
-- and not an env var so the claim is auditable, single-use (claimed_by), and
-- removable with a DELETE rather than a redeploy. Drop the row - or the whole
-- table - once real signups begin.
create table if not exists bootstrap_merchant_claims (
  email text primary key,
  merchant_id uuid not null references merchants(id) on delete cascade,
  claimed_by uuid references auth.users(id) on delete set null,
  claimed_at timestamptz,
  note text
);

alter table flow_defaults enable row level security;
alter table bootstrap_merchant_claims enable row level security;

-- Neither table is ever read by a browser. No grants, no policies: only the
-- service role and the security-definer function below can see them.
revoke all on flow_defaults, bootstrap_merchant_claims from anon, authenticated;

/**
 * Provisions the calling user's merchant, and returns its id.
 *
 * Idempotent: if the user already belongs to a merchant it returns that one and
 * changes nothing, so it is safe to call on every dashboard load. That is also
 * what makes it work for both signup paths - email-confirmation callback, or an
 * admin-confirmed account logging in directly.
 *
 * security definer because it writes to merchants/agents/flows, which
 * authenticated users have no privileges on by design (migration 0004). The
 * pinned search_path stops a caller-set path from redirecting these writes.
 */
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
      format(E'\u0633\u0644\u0627\u0645! \u0623\u0646\u0627 \u0645\u0633\u0627\u0639\u062F \u0635\u0648\u062A\u064A \u062F\u064A\u0627\u0644 %1$s\u060C \u0648\u0643\u0646\u0647\u0636\u0631 \u0645\u0639\u0627\u0643 \u0628\u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A. / Bonjour, je suis l''assistant vocal IA de %1$s. / Hi, I''m the AI voice assistant for %1$s.', v_name),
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

  insert into merchant_users (merchant_id, user_id, role)
    values (v_merchant, v_user, 'owner');

  return v_merchant;
end
$$;

revoke all on function public.provision_merchant() from public, anon;
grant execute on function public.provision_merchant() to authenticated;
