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
- `wismo` — order-status lookup: inbound built, outbound later (e-com/dropshipping)
- `cart_recovery` — outbound call for abandoned checkouts (e-com)
- `after_call_summary` — cross-cutting: recap to merchant via WhatsApp/email

### Inbound flows are compiled in; outbound flows are overridden per call

An outbound flow (`cod_confirm`) owns the call it places, so it ships its whole
personality — disclosure, prompt, tools — as `assistantOverrides` on
`POST /call`. Its toggle takes effect immediately.

An inbound flow (`wismo`) has no such moment: Vapi answers with whatever the
assistant itself says, and an inbound call carries no overrides. So enabled
inbound flows are COMPILED INTO the provisioned assistant by
`scripts/provision-vapi.ts` — each contributes a prompt block and a tool. One
number then answers FAQ and order questions on the same call.

The consequence: **switching an inbound flow ON needs `npm run provision:vapi`**.
Switching one OFF is immediate, because the tool route re-checks the flow row on
every request. Never put an outbound flow's tool on the inbound assistant —
`record_order_outcome` in the hands of a random caller settles someone's order.

Identity on an inbound call is the hard part, and `app/api/tools/lookup-order`
is the reference implementation: the caller's number comes from the Vapi payload
and is never a model argument; a spoken order reference alone is not identity, so
it is paired with the name on the order; and an unknown reference is answered
exactly like a known one whose name has not been given yet, so the line cannot be
used to discover which order numbers exist.

## Build order

1. **Phase 1 — Engine.** ✅ Done. One inbound call end-to-end: Vapi number →
   Claude → one tool → TTS reply → logged in Supabase.
2. **Phase 2 — Services.** ✅ `cod_confirm` (outbound) and `wismo` (inbound)
   done. Add the remaining flows one by one, config-driven, toggleable per agent.
3. **Phase 3 — Integration + frontends.** Shopify app + web dashboard, same
   backend. **Web dashboard first; correctness and security only.**
4. **Phase 3.5 — Design Pass.** ✅ Done. A bold, electric, modern redesign of the
   landing page and the entire dashboard, on a dark electric-violet identity.
   This was a dedicated phase precisely so Phase 3 did not spend time on looks.
5. **Phase 4 — Billing.** ✅ Stripe subscriptions, three plans, metered overage,
   pricing page, billing screen, webhook sync. Enforcement ships behind
   `BILLING_ENFORCEMENT=off`. Remaining Phase 4 polish: trial-ending and
   usage-threshold emails, onboarding.

**Styling rule, from 3.5 onward:** the design system is the source of truth.
Every colour, space, radius, shadow and type size is a token in
`app/globals.css`; shared primitives (buttons, fields, cards, tables, status
badges, topbar) live in `app/ui.module.css`. Build a new screen out of those,
and add to them rather than hardcoding a one-off. Status is always shown as a
label plus a dot shape as well as a colour, never colour alone.

## Billing

Stripe holds the truth about money. `subscriptions` in Supabase is a PROJECTION
of it, written only by the Stripe webhook holding the service-role key — a
merchant has SELECT on their own row and nothing else, so nobody can award
themselves a plan with an UPDATE.

**The included bundle lives in Stripe, not in our code.** Each plan has two
prices: a flat monthly one, and a metered one whose graduated tiers give the
plan's included minutes at $0 and everything above at $0.35. Stripe therefore
computes overage and the invoice explains itself. Our code reports MINUTES and
never prices them — the worst a metering bug can do is report the wrong number of
minutes, never the wrong money for a given number.

**The minute rule** (printed on /pricing, so it is a promise): a connected call
bills `ceil(seconds / 60)` with a floor of 1; a call nobody answered bills
nothing. It is written in `lib/billing/usage.ts` and once more in migration
0008's backfill. If one changes, the other must.

**Usage is read from our own `calls` rows**, not from Stripe — Stripe processes
meter events asynchronously and its summaries lag, so a dashboard built on them
would disagree with the merchant's own call list. `metered_at` on the call is
what makes double-reporting structurally impossible; `npm run meter:usage` is the
catch-up sweep for anything the end-of-call webhook could not send (Stripe accepts
meter events up to 35 days old).

**Stripe's portal cannot change our plans.** Its documented limitations exclude
subscriptions that use usage-based billing or multiple products, and ours is
both. The portal does cards, invoices and cancellation; plan changes go through
`changePlan` in `app/billing/actions.ts`, which swaps BOTH items at once — flat
and metered prices must always belong to the same plan, or a merchant pays one
plan's rate against another's bundle.

### The enforcement asymmetry

- **Outbound** (`cod_confirm` dialling) may be hard-blocked on `canceled`/`unpaid`
  after a grace period. We initiate those calls and each one spends money.
- **Inbound is NEVER silently blocked.** That number is on the merchant's
  storefront and their Google listing. A billing lapse turning it into dead air
  is a catastrophe we caused. `canAnswerInboundCall()` returns allowed
  unconditionally, and there is deliberately no code path that can degrade
  inbound. Any inbound fallback needs an explicit founder decision.
- **Overage never blocks.** It bills.
- All of it is inert unless `BILLING_ENFORCEMENT=on`.

Plan entitlement is separate from payment enforcement and applies regardless of
that flag — except that a merchant with NO plan is not gated at all, because they
predate billing rather than being restricted to Starter.

## Non-negotiables

- **Pricing covers variable cost.** Monthly plan + minute bundle + usage overage.
  Never flat pricing — every call costs telephony + STT + TTS + LLM minutes.
- **AI disclosure, and the recording notice.** Every agent opens with a
  `disclosure_line` (EU AI Act, Aug 2026), and because every call stores
  `artifact.recordingUrl`, that line also says the call is recorded (Law 09-08).
  Both are baked into the greeting, in all three languages, not an afterthought.
- **Secrets.** Every provider key set in Netlify env vars before deploy; verify
  they load in production.
- **STT quality is the whole game.** Benchmark Deepgram vs Soniox on real
  darija/code-switched recordings.
- **Never raw Arabic in a SQL or TS file.** Store Darija as u-escapes in
  `E'...'` literals (or build it from code points in TS): raw RTL text reorders
  when pasted through a browser, and a corrupted greeting is spoken to every
  caller. `npm run db:apply` prints the stored text back — read it before
  trusting it.
- **Stripe: TEST KEYS ONLY in development.** This Stripe account also runs
  another product with real customers. `lib/billing/stripe.ts` refuses an
  `sk_live_` key unless `VOZIO_ALLOW_LIVE_STRIPE=true` AND `NODE_ENV=production`.
  Never relax that guard to make something work locally.
- **Provider API shapes change often.** Check current official Vapi/Deepgram/
  ElevenLabs/Stripe docs for exact field names before writing integration code.
  Two that have already moved: `current_period_start/end` live on subscription
  ITEMS as of Stripe's dahlia API, not on the subscription; and Stripe now steers
  new usage-based integrations toward Metronome rather than Billing Meters.
