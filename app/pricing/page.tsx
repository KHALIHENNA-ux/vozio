import Link from "next/link";
import type { Metadata } from "next";
import Wordmark from "../components/Wordmark";
import ui from "../ui.module.css";
import styles from "./pricing.module.css";
import {
  OVERAGE_CENTS_PER_MINUTE,
  PLANS,
  PLAN_ORDER,
  TRIAL_DAYS,
  overageRateLabel,
} from "@/lib/billing/plans";

/**
 * Public pricing.
 *
 * Everything a merchant would otherwise have to discover on an invoice is on
 * this page: what a minute is, which calls are free, what happens past the
 * bundle, and that the trial takes a card. A pricing page that hides any of
 * that buys one signup and loses the customer at the first bill.
 */

export const metadata: Metadata = {
  title: "Pricing - Vozio",
  description:
    "Plans for an AI voice agent that speaks Darija, French and English. From $39/month with 100 included minutes and a 14-day free trial.",
};

export default function PricingPage() {
  return (
    <div className={styles.shell}>
      <header className={styles.topbar}>
        <Link href="/" aria-label="Vozio home">
          <Wordmark size={26} />
        </Link>
        <nav className={styles.nav} aria-label="Main">
          <Link className={ui.navLink} href="/#how">
            How it works
          </Link>
          <Link className={`${ui.btn} ${ui.btnGhost} ${ui.btnSm}`} href="/login">
            Sign in
          </Link>
        </nav>
      </header>

      <main>
        <section className={styles.hero}>
          <p className={ui.eyebrow}>Pricing</p>
          <h1 className={styles.title}>
            Pay for the calls you <span className={styles.grad}>actually answer</span>
          </h1>
          <p className={styles.sub}>
            Every plan includes a bundle of minutes and a {TRIAL_DAYS}-day free trial. No charge for{" "}
            {TRIAL_DAYS} days, cancel anytime.
          </p>
        </section>

        <section className={styles.tiers} aria-label="Plans">
          {PLAN_ORDER.map((key) => {
            const plan = PLANS[key];
            return (
              <article
                key={plan.key}
                className={`${ui.card} ${styles.tier} ${plan.popular ? styles.tierPopular : ""}`}
              >
                {plan.popular && <p className={styles.popular}>Most popular</p>}

                <h2 className={styles.tierName}>{plan.name}</h2>
                <p className={styles.tierBlurb}>{plan.blurb}</p>

                <p className={styles.price}>
                  <span className={styles.amount}>${plan.monthlyUsd}</span>
                  <span className={styles.per}>/month</span>
                </p>

                <p className={styles.included}>
                  <strong>{plan.includedMinutes} minutes</strong> included, then {overageRateLabel()}/min
                </p>

                <Link
                  className={`${ui.btn} ${plan.popular ? ui.btnPrimary : ui.btnGhost} ${ui.btnBlock} ${styles.cta}`}
                  href="/signup"
                >
                  Start {TRIAL_DAYS}-day trial
                </Link>

                <ul className={styles.features}>
                  {plan.features.map((feature) => (
                    <li key={feature} className={styles.feature}>
                      <span className={styles.tick} aria-hidden="true" />
                      {feature}
                    </li>
                  ))}
                </ul>
              </article>
            );
          })}
        </section>

        {/* The small print, stated at full size. */}
        <section className={styles.terms} aria-labelledby="how-billing-works">
          <h2 className={styles.termsTitle} id="how-billing-works">
            How the minutes work
          </h2>

          <dl className={styles.termsGrid}>
            <div className={`${ui.card} ${ui.cardPad} ${styles.term}`}>
              <dt className={styles.termName}>A connected call rounds up to the minute</dt>
              <dd className={styles.termBody}>
                A 90-second call is 2 minutes. That is how telephony has always billed, and it is what
                your invoice will show against your call list.
              </dd>
            </div>

            <div className={`${ui.card} ${ui.cardPad} ${styles.term}`}>
              <dt className={styles.termName}>Unanswered calls are free</dt>
              <dd className={styles.termBody}>
                If nobody picks up, or the call fails on our side, it costs you nothing. You do not pay
                because a customer was out.
              </dd>
            </div>

            <div className={`${ui.card} ${ui.cardPad} ${styles.term}`}>
              <dt className={styles.termName}>Going over never cuts you off</dt>
              <dd className={styles.termBody}>
                Past your bundle, minutes bill at {overageRateLabel()} ({OVERAGE_CENTS_PER_MINUTE}&cent;)
                each on your next invoice. Your number keeps answering.
              </dd>
            </div>

            <div className={`${ui.card} ${ui.cardPad} ${styles.term}`}>
              <dt className={styles.termName}>The trial takes a card</dt>
              <dd className={styles.termBody}>
                Nothing is charged for {TRIAL_DAYS} days. Cancel before it ends and you are not billed at
                all. Cancel later and your number keeps answering to the end of the month you paid for.
              </dd>
            </div>
          </dl>

          <p className={styles.note}>
            Every call opens by disclosing that it is an AI and that it is recorded, in the caller&apos;s
            language. That is not a setting you can switch off.
          </p>
        </section>

        <section className={styles.close}>
          <h2 className={styles.closeTitle}>Try it on your own number</h2>
          <p className={styles.sub}>
            Start a trial, connect a number, and hear it answer in Darija before you decide.
          </p>
          <Link className={`${ui.btn} ${ui.btnPrimary} ${ui.btnLg}`} href="/signup">
            Start free trial
          </Link>
        </section>
      </main>

      <footer className={styles.footer}>
        <Wordmark size={20} />
        <p className={ui.hint}>Prices in USD, excluding tax. Billed monthly.</p>
      </footer>
    </div>
  );
}
