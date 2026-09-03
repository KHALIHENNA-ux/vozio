import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";
import StatusBadge from "./components/StatusBadge";
import Wordmark from "./components/Wordmark";
import ui from "./ui.module.css";
import styles from "./page.module.css";

/**
 * The landing page.
 *
 * The hero is the product's own artifact: a COD confirmation call, playing
 * itself out line by line. A merchant reading it sees the thing Vozio actually
 * does and hears the thing it is hard to claim in a headline - the customer
 * answering in Darija and finishing in French, with the agent staying with
 * them. The whole page has exactly this one moving moment; everything after it
 * holds still.
 *
 * Timings are compressed: the timestamps are the call's, the animation runs the
 * whole exchange in about nine seconds. Under prefers-reduced-motion the card
 * renders finished, which is why every line animates with fill-mode both.
 */

type Line = {
  at: string;
  who: "agent" | "customer";
  name: string;
  said: ReactNode;
  gloss: string;
};

const CALL: Line[] = [
  {
    at: "0:02",
    who: "agent",
    name: "Vozio",
    said: (
      <>
        السلام عليكم، أنا مساعد صوتي ديال <bdi>Atlas Store</bdi>. واش نتي هي سعاد؟
      </>
    ),
    gloss: "Hello, I am the voice assistant for Atlas Store. Am I speaking to Souad?",
  },
  {
    at: "0:07",
    who: "customer",
    name: "Souad",
    said: (
      <>
        أه، أنا هي. <bdi>C&apos;est pour la commande&nbsp;?</bdi>
      </>
    ),
    gloss: "Yes, that is me. Is this about the order?",
  },
  {
    at: "0:11",
    who: "agent",
    name: "Vozio",
    said: (
      <>
        إيه. عندك طلبية ب <bdi>280</bdi> درهم، الخلاص عند التوصيل. واش نصيفطوها ليك غدا؟
      </>
    ),
    gloss: "Yes. Your order is 280 dirhams, paid on delivery. Shall we send it tomorrow?",
  },
  {
    at: "0:18",
    who: "customer",
    name: "Souad",
    said: (
      <>
        <bdi>Oui</bdi>، صافي، نتسناها.
      </>
    ),
    gloss: "Yes, that is fine. I will be waiting for it.",
  },
];

// The services layer, named the way the product names it. Availability is
// stated plainly rather than implied.
const FLOWS = [
  {
    slug: "cod_confirm",
    status: "live",
    title: "Confirm cash on delivery",
    body: "Calls every COD customer before dispatch and records confirmed, cancelled, no answer or call me back.",
  },
  {
    slug: "inbound_faq",
    status: "testing",
    title: "Answer the shop line",
    body: "Picks up around the clock for hours, address, stock and prices, in whichever language the caller opens with.",
  },
  {
    slug: "wismo",
    status: "planned",
    title: "Say where the order is",
    body: "Looks up the tracking and reads it back, whether the customer rang you or you rang them.",
  },
  {
    slug: "cart_recovery",
    status: "planned",
    title: "Recover an abandoned cart",
    body: "Calls the checkout that was left half finished, while the customer still remembers what was in it.",
  },
  {
    slug: "appointment",
    status: "planned",
    title: "Book the slot",
    body: "Takes, moves and cancels appointments, and writes them into the calendar as it goes.",
  },
  {
    slug: "after_call_summary",
    status: "planned",
    title: "Send you the recap",
    body: "Drops a summary of what was said on WhatsApp or email the moment the call ends.",
  },
];

const STEPS = [
  {
    key: "queued",
    title: "The order arrives",
    body: "From Shopify, a CSV, or typed into the dashboard. Vozio holds it until your calling window opens, in your timezone.",
  },
  {
    key: "dialling",
    title: "Vozio calls",
    body: "It says who it is, reads back the items and the amount due, and listens for a real answer rather than a keypress.",
  },
  {
    key: "synced",
    title: "The status comes back",
    body: "The outcome lands on the order with the recording and the transcript attached, so you can check what was actually said.",
  },
];

export default function Home() {
  return (
    <div className={styles.page}>
      <div className={styles.aura} aria-hidden="true" />

      <header className={ui.topbar}>
        <Link href="/" aria-label="Vozio home">
          <Wordmark />
        </Link>

        <nav className={styles.navLinks} aria-label="Sections">
          <a href="#flows">Flows</a>
          <a href="#languages">Languages</a>
          <a href="#how">How it works</a>
          <Link href="/pricing">Pricing</Link>
        </nav>

        <div className={ui.topbarActions}>
          <Link className={`${ui.btn} ${ui.btnQuiet}`} href="/login">
            Log in
          </Link>
          <Link className={`${ui.btn} ${ui.btnPrimary}`} href="/signup">
            Create account
          </Link>
        </div>
      </header>

      <main>
        {/* --- Hero ----------------------------------------------------- */}
        <section className={styles.hero}>
          <div className={styles.pitch}>
            <p className={ui.eyebrow}>Darija · Français · English</p>

            <h1 className={styles.h1}>
              Confirm every COD order <span className={styles.hlt}>before the parcel leaves</span>.
            </h1>

            <p className={styles.lede}>
              Vozio phones your cash-on-delivery customers, speaks whichever language they answer
              in, and writes the outcome straight onto the order. You ship the ones that will
              actually be paid for.
            </p>

            <div className={styles.heroCtas}>
              <Link className={`${ui.btn} ${ui.btnPrimary} ${ui.btnLg}`} href="/signup">
                Create account
              </Link>
              <Link className={`${ui.btn} ${ui.btnGhost} ${ui.btnLg}`} href="/login">
                Log in
              </Link>
            </div>

            <p className={styles.heroNote}>
              Every call opens by telling the customer it is an AI. Built in, not bolted on.
            </p>
          </div>

          {/* --- Signature: a call playing itself out ------------------- */}
          <figure className={styles.call}>
            <figcaption className={styles.callBar}>
              <span className={styles.liveDot} aria-hidden="true" />
              <span className={styles.callWhat}>
                Outbound · cod_confirm
              </span>
              <span className={styles.callNum}>+212 6 12 •• •• 44</span>
            </figcaption>

            <ol className={styles.lines}>
              {CALL.map((line, i) => (
                <li
                  key={line.at}
                  className={line.who === "agent" ? styles.lineAgent : styles.lineCustomer}
                  style={{ "--at": `${(0.5 + i * 1.6).toFixed(1)}s` } as CSSProperties}
                >
                  <span className={styles.lineTime}>{line.at}</span>
                  <div className={styles.bubble}>
                    <span className={styles.lineWho}>{line.name}</span>
                    <p className={styles.said} dir="rtl" lang="ary">
                      {line.said}
                    </p>
                    <p className={styles.gloss} lang="en">
                      {line.gloss}
                    </p>
                  </div>
                </li>
              ))}
            </ol>

            <div className={styles.callFoot}>
              <span className={styles.callOrder}>
                <span className={ui.mono}>MRC-1042</span> · 280 MAD
              </span>
              <span className={styles.flip}>
                <span className={styles.flipWas}>
                  <StatusBadge status="pending" />
                </span>
                <span className={styles.flipArrow} aria-hidden="true">
                  →
                </span>
                <span className={styles.flipNow}>
                  <StatusBadge status="confirmed" />
                </span>
              </span>
            </div>
          </figure>
        </section>

        {/* --- The cost of a refused parcel ----------------------------- */}
        <section className={styles.quoteBand}>
          <p className={styles.quote}>
            A refused delivery bills you twice, the ride out and the ride back, and leaves your
            stock riding around in a van.{" "}
            <span className={styles.hlt}>A thirty-second call costs less than either leg.</span>
          </p>
        </section>

        {/* --- Flows ---------------------------------------------------- */}
        <section id="flows" className={styles.section}>
          <header className={styles.sectionHead}>
            <p className={ui.eyebrow}>The services layer</p>
            <h2 className={styles.h2}>One engine, a flow for each job</h2>
            <p className={styles.sectionLede}>
              Every service is the same voice agent running a different script. Whatever you switch
              on next arrives with the voice, the languages and the call logging you already trust.
            </p>
          </header>

          <ul className={styles.flowGrid}>
            {FLOWS.map((flow) => (
              <li key={flow.slug} className={styles.flowCard}>
                <div className={styles.flowTop}>
                  <code className={styles.flowSlug}>{flow.slug}</code>
                  <StatusBadge status={flow.status} />
                </div>
                <h3 className={styles.flowTitle}>{flow.title}</h3>
                <p className={styles.flowBody}>{flow.body}</p>
              </li>
            ))}
          </ul>
        </section>

        {/* --- Languages ------------------------------------------------ */}
        <section id="languages" className={styles.section}>
          <header className={styles.sectionHead}>
            <p className={ui.eyebrow}>Speech</p>
            <h2 className={styles.h2}>Nobody has to pick a language first</h2>
          </header>

          <ul className={styles.askGrid}>
            <li className={styles.ask}>
              <span className={styles.askTag}>Darija</span>
              <p className={styles.askLine} dir="rtl" lang="ary">
                شحال الثمن؟
              </p>
            </li>
            <li className={styles.ask}>
              <span className={styles.askTag}>Français</span>
              <p className={styles.askLine} lang="fr">
                C&apos;est combien&nbsp;?
              </p>
            </li>
            <li className={styles.ask}>
              <span className={styles.askTag}>English</span>
              <p className={styles.askLine} lang="en">
                How much is it?
              </p>
            </li>
          </ul>

          <p className={styles.sectionLede}>
            Three customers, one number, no menu to sit through. A caller who opens in Darija and
            finishes the sentence in French is the normal case here, so Vozio follows the switch
            mid-sentence instead of asking anyone to start again.
          </p>
        </section>

        {/* --- How it works --------------------------------------------- */}
        <section id="how" className={styles.section}>
          <header className={styles.sectionHead}>
            <p className={ui.eyebrow}>The loop</p>
            <h2 className={styles.h2}>Order in, answer back</h2>
          </header>

          <ol className={styles.rail}>
            {STEPS.map((step) => (
              <li key={step.key} className={styles.step}>
                <span className={styles.stepKey}>{step.key}</span>
                <h3 className={styles.stepTitle}>{step.title}</h3>
                <p className={styles.stepBody}>{step.body}</p>
              </li>
            ))}
          </ol>
        </section>

        {/* --- Close ---------------------------------------------------- */}
        <section className={styles.close}>
          <h2 className={styles.h2}>Put a voice on your COD orders</h2>
          <p className={styles.sectionLede}>
            Create a merchant account, connect a number, and place a test call to your own phone.
          </p>
          <div className={styles.heroCtas}>
            <Link className={`${ui.btn} ${ui.btnPrimary} ${ui.btnLg}`} href="/signup">
              Create account
            </Link>
            <Link className={`${ui.btn} ${ui.btnGhost} ${ui.btnLg}`} href="/login">
              Log in
            </Link>
          </div>
        </section>
      </main>

      <footer className={styles.footer}>
        <Wordmark size={24} />
        <p className={styles.footNote}>
          Voice agents for merchants. Every call discloses that it is an AI.
        </p>
        <p className={styles.footNote}>© 2026 Vozio</p>
      </footer>
    </div>
  );
}
