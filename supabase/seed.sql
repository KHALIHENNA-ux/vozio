-- Vozio Phase 1 - seed: one test merchant + one agent
-- Fixed UUIDs so the backend and Vapi assistant config can reference the
-- agent deterministically during Phase 1 (single hardcoded agent).
--
-- Idempotent: upserts on the fixed ids (safer than delete-then-insert, which
-- would break on the calls -> agents foreign key once test calls are logged).
-- disclosure_line is a pure-ASCII E'...' literal (\uXXXX escapes for Arabic):
-- copy/pasting through browsers reorders raw RTL text and breaks the SQL, so
-- the file must stay free of raw Arabic. Decodes to:
-- "Salam!" greeting in Arabic script + French + English disclosure.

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
    E'\u0633\u0644\u0627\u0645! \u0623\u0646\u0627 \u0645\u0633\u0627\u0639\u062F \u0635\u0648\u062A\u064A \u062F\u064A\u0627\u0644 Caf\u00E9 Atlas\u060C \u0648\u0643\u0646\u0647\u0636\u0631 \u0645\u0639\u0627\u0643 \u0628\u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064A. / Bonjour, je suis l''assistant vocal IA de Caf\u00E9 Atlas. / Hi, I''m the AI voice assistant for Caf\u00E9 Atlas.',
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
