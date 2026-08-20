-- Vozio Phase 1 — seed: one test merchant + one agent
-- Fixed UUIDs so the backend and Vapi assistant config can reference the
-- agent deterministically during Phase 1 (single hardcoded agent).

insert into merchants (id, name) values
  ('00000000-0000-0000-0000-000000000001', 'Café Atlas (test)');

insert into agents (id, merchant_id, name, languages, voice_id, disclosure_line, business_info) values
  (
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000001',
    'Café Atlas Reception',
    '{darija,french,english}',
    null,  -- ElevenLabs voice id: set during Vapi provisioning (step 3)
    'Salam! Ana l''assistant sawti dyal Café Atlas — كنخدم بالذكاء الاصطناعي. / Bonjour, je suis l''assistant vocal IA de Café Atlas. / Hi, I''m the AI voice assistant for Café Atlas.',
    '{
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
    }'::jsonb
  );
