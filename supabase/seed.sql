-- Vozio Phase 1 - seed: one test merchant + one agent
-- Fixed UUIDs so the backend and Vapi assistant config can reference the
-- agent deterministically during Phase 1 (single hardcoded agent).
--
-- Idempotent: upserts on the fixed ids (safer than delete-then-insert, which
-- would break on the calls -> agents foreign key once test calls are logged).
-- disclosure_line is a pure-ASCII E'...' literal (\uXXXX escapes for Arabic):
-- copy/pasting through browsers reorders raw RTL text and breaks the SQL, so
-- the file must stay free of raw Arabic. Decodes to:
-- "Salam!" greeting in Arabic script + French + English AI disclosure, each
-- followed by "this call is recorded" - every call stores a recording url, so
-- the greeting has to say so (Law 09-08), exactly as the cod_confirm
-- disclosure below always has.

insert into merchants (id, name) values
  ('00000000-0000-0000-0000-000000000001', E'Caf\u00E9 Atlas (test)')
on conflict (id) do update set name = excluded.name;

insert into agents (id, merchant_id, name, languages, voice_id, disclosure_line, business_info) values
  (
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000001',
    E'Caf\u00E9 Atlas Reception',
    '{darija,french,english}',
    null,  -- ElevenLabs voice id: set during Vapi provisioning (step 3)
    E'\u0633\u0644\u0627\u0645! \u0623\u0646\u0627 \u0645\u0633\u0627\u0639\u062F \u0635\u0648\u062A\u064A \u062F\u064A\u0627\u0644 Caf\u00E9 Atlas\u060C \u0648\u0643\u0646\u0647\u0636\u0631 \u0645\u0639\u0627\u0643 \u0628\u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A. \u0647\u0627\u062F \u0627\u0644\u0645\u0643\u0627\u0644\u0645\u0629 \u0645\u0633\u062C\u0644\u0629. / Bonjour, je suis l''assistant vocal IA de Caf\u00E9 Atlas. Cet appel est enregistr\u00E9. / Hi, I''m the AI voice assistant for Caf\u00E9 Atlas. This call is recorded.',
    $${
      "hours": {
        "monday_to_friday": "08:00 - 22:00",
        "saturday": "09:00 - 23:00",
        "sunday": "10:00 - 20:00"
      },
      "address": "12 Rue Atlas, Gueliz, Marrakech",
      "phone": "+212 5 24 00 00 00",
      "services": ["dine-in", "takeaway", "private events"],
      "pricing": {
        "espresso": "14 MAD",
        "nous-nous": "12 MAD",
        "breakfast_formula": "45 MAD",
        "fresh_orange_juice": "20 MAD"
      },
      "notes": "Terrace available. No reservations needed except for groups of 8+."
    }$$::jsonb
  )
on conflict (id) do update set
  merchant_id = excluded.merchant_id,
  name = excluded.name,
  languages = excluded.languages,
  disclosure_line = excluded.disclosure_line,
  business_info = excluded.business_info;

-- Phase 2 - cod_confirm flow config for the test agent.
--
-- The flow row is the whole "config-driven, toggleable" contract: enabled flips
-- the service on for this agent, and config carries the tunables + the spoken
-- disclosure. The system prompt itself lives in lib/flows/cod-confirm.ts (code,
-- not data) so it is reviewable in diffs.
--
-- disclosure_lines are pure-ASCII \uXXXX escapes, decoded by Postgres when the
-- jsonb is parsed. Same reason as disclosure_line above: raw RTL text reorders
-- when pasted through a browser and corrupts the file.
--
-- Outbound differs from inbound on language: nobody has spoken yet, so there is
-- no first utterance to detect from. language_hint on the order picks the
-- opening language (default_language when absent); the agent switches from the
-- customer's first reply onward.
insert into flows (id, agent_id, type, enabled, config) values (
  '00000000-0000-0000-0000-000000000003',
  '00000000-0000-0000-0000-000000000002',
  'cod_confirm',
  true,
  $${      "default_language": "ar",
      "max_attempts": 3,
      "timezone": "Africa/Casablanca",
      "calling_hours": {
            "start": "09:00",
            "end": "20:00"
      },
      "max_duration_seconds": 180,
      "disclosure_lines": {
            "ar": "\u0627\u0644\u0633\u0644\u0627\u0645 \u0639\u0644\u064A\u0643\u0645\u060C \u0623\u0646\u0627 \u0645\u0633\u0627\u0639\u062F \u0635\u0648\u062A\u064A \u0628\u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A \u0643\u0646\u0639\u064A\u0637 \u0644\u064A\u0643 \u0645\u0646 \u0639\u0646\u062F {{merchant_name}} \u0628\u062E\u0635\u0648\u0635 \u0627\u0644\u0637\u0644\u0628\u064A\u0629 \u062F\u064A\u0627\u0644\u0643. \u0647\u0627\u062F \u0627\u0644\u0645\u0643\u0627\u0644\u0645\u0629 \u0645\u0633\u062C\u0644\u0629. \u0648\u0627\u0634 \u0639\u0646\u062F\u0643 \u0634\u064A \u062F\u0642\u064A\u0642\u0629\u061F",
            "fr": "Bonjour, je suis un assistant vocal \u00E0 intelligence artificielle qui vous appelle de la part de {{merchant_name}} au sujet de votre commande. Cet appel est enregistr\u00E9. Avez-vous un instant ?",
            "en": "Hello, this is an AI voice assistant calling on behalf of {{merchant_name}} about your order. This call is recorded. Do you have a moment?"
      }
}$$::jsonb
)
on conflict (agent_id, type) do update set
  enabled = excluded.enabled,
  config = excluded.config,
  updated_at = now();

-- Phase 2 - wismo (inbound "where is my order") for the test agent.
--
-- Enabled here because this is the dogfooding merchant. provision_merchant()
-- gives a real new merchant the same row DISABLED (migration 0007), so nobody
-- starts reading order details to callers without deciding to.
--
-- No disclosure_lines: wismo is answered on the inbound number, and the caller
-- has already heard the agent's own greeting - the AI disclosure and the
-- recording notice are spoken there. A second disclosure would be one the
-- caller hears twice.
--
-- Nothing in this config is spoken; it is all limits. The prompt and the
-- vocabulary live in lib/flows/wismo.ts (code, not data) so they show up in
-- diffs.
insert into flows (id, agent_id, type, enabled, config) values (
  '00000000-0000-0000-0000-000000000004',
  '00000000-0000-0000-0000-000000000002',
  'wismo',
  true,
  $${
      "lookup_window_days": 90,
      "max_matches": 3,
      "require_name_verification": true,
      "share_tracking_ref": true
}$$::jsonb
)
on conflict (agent_id, type) do update set
  enabled = excluded.enabled,
  config = excluded.config,
  updated_at = now();

-- Phase 3 - defaults handed to a newly provisioned merchant's cod_confirm flow.
-- Same three-beat disclosure as above, merchant-agnostic via {{merchant_name}}.
insert into flow_defaults (type, config) values (
  'cod_confirm',
  $${      "default_language": "ar",
      "max_attempts": 3,
      "timezone": "Africa/Casablanca",
      "calling_hours": {
            "start": "09:00",
            "end": "20:00"
      },
      "max_duration_seconds": 180,
      "disclosure_lines": {
            "ar": "\u0627\u0644\u0633\u0644\u0627\u0645 \u0639\u0644\u064A\u0643\u0645\u060C \u0623\u0646\u0627 \u0645\u0633\u0627\u0639\u062F \u0635\u0648\u062A\u064A \u0628\u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A \u0643\u0646\u0639\u064A\u0637 \u0644\u064A\u0643 \u0645\u0646 \u0639\u0646\u062F {{merchant_name}} \u0628\u062E\u0635\u0648\u0635 \u0627\u0644\u0637\u0644\u0628\u064A\u0629 \u062F\u064A\u0627\u0644\u0643. \u0647\u0627\u062F \u0627\u0644\u0645\u0643\u0627\u0644\u0645\u0629 \u0645\u0633\u062C\u0644\u0629. \u0648\u0627\u0634 \u0639\u0646\u062F\u0643 \u0634\u064A \u062F\u0642\u064A\u0642\u0629\u061F",
            "fr": "Bonjour, je suis un assistant vocal \u00E0 intelligence artificielle qui vous appelle de la part de {{merchant_name}} au sujet de votre commande. Cet appel est enregistr\u00E9. Avez-vous un instant ?",
            "en": "Hello, this is an AI voice assistant calling on behalf of {{merchant_name}} about your order. This call is recorded. Do you have a moment?"
      }
}$$::jsonb
)
on conflict (type) do update set config = excluded.config, updated_at = now();

-- Phase 3 - defaults handed to a newly provisioned merchant's wismo flow.
insert into flow_defaults (type, config) values (
  'wismo',
  $${
      "lookup_window_days": 90,
      "max_matches": 3,
      "require_name_verification": true,
      "share_tracking_ref": true
}$$::jsonb
)
on conflict (type) do update set config = excluded.config, updated_at = now();

-- Founder dogfooding claim: the first login from this address is handed the
-- existing Cafe Atlas merchant (with its Phase 1/2 call history and TEST-1001)
-- instead of a fresh empty business. Single-use - provision_merchant() stamps
-- claimed_by. DELETE this row once real signups begin.
insert into bootstrap_merchant_claims (email, merchant_id, note) values (
  'dropioai1@gmail.com',
  '00000000-0000-0000-0000-000000000001',
  'Founder account - keeps TEST-1001 and call history for dogfooding'
)
on conflict (email) do nothing;
