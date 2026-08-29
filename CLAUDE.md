@AGENTS.md

# Vozio — Architecture Spec

A multilingual AI voice agent for merchants. Two distributions from one shared
engine: a standalone web app and a Shopify App Store app.

Target users: regular local merchants, e-commerce merchants, dropshipping merchants.

## Core principle

Build the engine once. Wrap it twice. Add services as flows.

The voice engine, the services layer, and the backend are shared. The two
distributions differ only in the integration/trigger layer and the frontend.
Every service (inbound FAQ, COD confirmation, WISMO, cart recovery) is the same
engine running a different flow — not a separate product.

Do NOT build real-time audio from scratch. Use a managed voice-orchestration
platform (Vapi) for telephony, turn-taking, barge-in, and audio transport. Our
code focuses on backend logic, tools, integrations, and dashboards.

## Stack

| Layer | Choice | Notes |
|---|---|---|
| Voice orchestration + telephony | Vapi | BYOK for LLM/STT/TTS to avoid pass-through markup |
| LLM (the brain) | Claude (Anthropic API) | Sonnet for latency/cost balance; tool-calling into our backend |
| STT | Soniox (`STT_PROVIDER` switches to Deepgram) | Deepgram nova-3 `multi` excludes Arabic — it mistranscribed live Darija as Spanish/Portuguese. Soniox auto-detects and code-switches |
| TTS | ElevenLabs Flash v2.5 | ~75ms latency, 32+ languages incl. Arabic/French |
| Backend | Next.js API routes on Netlify | Hosts tools Vapi calls + config API + webhooks |
| Database + auth | Supabase | Merchants, agents, flows, call logs, transcripts, order sync |
| CDN / edge | Cloudflare | Recordings, static assets |
| Distribution A | Web dashboard (Next.js) | Generic triggers: webhooks, CSV upload, manual |
| Distribution B | Shopify embedded app | Order/checkout webhooks trigger flows; tags synced back |

Both frontends talk to the same backend. Different face, one brain.

## Services layer (flows on the shared engine)

- `inbound_faq` — answers calls 24/7: hours, address, pricing, general Qs
- `appointment` — books/reschedules; writes to calendar (regular merchants)
- `cod_confirm` — outbound call to confirm COD orders; reduces RTO (e-com)
- `wismo` — order-status lookup, inbound or outbound (e-com/dropshipping)
- `cart_recovery` — outbound call for abandoned checkouts (e-com)
- `after_call_summary` — cross-cutting: recap to merchant via WhatsApp/email

## Build order

1. **Phase 1 — Engine.** ✅ Done. One inbound call end-to-end: Vapi number →
   Claude → one tool → TTS reply → logged in Supabase.
2. **Phase 2 — Services.** ✅ `cod_confirm` done and verified. Add remaining
   flows one by one, config-driven, toggleable per agent.
3. **Phase 3 — Integration + frontends.** Shopify app + web dashboard, same
   backend. **Web dashboard first; correctness and security only.**
4. **Phase 3.5 — Design Pass.** ✅ Done. A bold, electric, modern redesign of the
   landing page and the entire dashboard, on a dark electric-violet identity.
   This was a dedicated phase precisely so Phase 3 did not spend time on looks.
5. **Phase 4 — Billing + polish.** Plans, minute bundles, usage metering, onboarding.

**Styling rule, from 3.5 onward:** the design system is the source of truth.
Every colour, space, radius, shadow and type size is a token in
`app/globals.css`; shared primitives (buttons, fields, cards, tables, status
badges, topbar) live in `app/ui.module.css`. Build a new screen out of those,
and add to them rather than hardcoding a one-off. Status is always shown as a
label plus a dot shape as well as a colour, never colour alone.

## Non-negotiables

- **Pricing covers variable cost.** Monthly plan + minute bundle + usage overage.
  Never flat pricing — every call costs telephony + STT + TTS + LLM minutes.
- **AI disclosure.** Every agent opens with a `disclosure_line` (EU AI Act, Aug 2026).
  Baked into the flow, not an afterthought.
- **Secrets.** Every provider key set in Netlify env vars before deploy; verify
  they load in production.
- **STT quality is the whole game.** Benchmark Deepgram vs Soniox on real
  darija/code-switched recordings.
- **Provider API shapes change often.** Check current official Vapi/Deepgram/
  ElevenLabs docs for exact field names before writing integration code.
