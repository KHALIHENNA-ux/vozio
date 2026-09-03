import Link from "next/link";
import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase";
import { withDefaults, type CodConfirmConfig } from "@/lib/flows/cod-confirm";
import { isWithinCallingHours, undiallableReason } from "@/lib/flows/cod-confirm-runner";
import { canPlaceOutboundCall, planAllows } from "@/lib/billing/enforcement";
import type { SubscriptionRow } from "@/lib/billing/subscription";
import AppBar from "../components/AppBar";
import StatusBadge from "../components/StatusBadge";
import ui from "../ui.module.css";
import { callOrder, createOrder, uploadOrdersCsv } from "./actions";
import styles from "./orders.module.css";

/**
 * The orders screen - the working surface of cod_confirm.
 *
 * Ordering is the product decision on this page. no_answer and
 * callback_requested are the money: an unanswered COD order is a parcel about
 * to be refused at the door, and a callback request is a customer who said "not
 * now" rather than "no". Both are recoverable and both go cold within hours, so
 * they sort above everything else and their filters sit first. confirmed orders
 * are done and need no attention at all.
 */

const ATTENTION = ["no_answer", "callback_requested"];

// The order the filter badges appear in: recoverable first, then in-flight,
// then settled.
const STATUS_ORDER = [
  "no_answer",
  "callback_requested",
  "pending",
  "calling",
  "failed",
  "confirmed",
  "cancelled",
];

type OrderRow = {
  id: string;
  external_order_id: string;
  customer_name: string | null;
  customer_phone: string;
  status: string;
  attempts: number;
  total_amount: number | string | null;
  currency: string;
  outcome_reason: string | null;
  callback_note: string | null;
  updated_at: string;
};

function formatWhen(iso: string): string {
  const then = new Date(iso).getTime();
  const minutes = Math.round((Date.now() - then) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;
  return new Date(iso).toLocaleDateString();
}

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; ok?: string; error?: string }>;
}) {
  const { status: statusFilter, ok, error } = await searchParams;

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const [{ data: merchants }, { data: orders }, { data: flows }, { data: subscriptions }] = await Promise.all([
    supabase.from("merchants").select("id, name"),
    supabase
      .from("orders_sync")
      .select(
        "id, external_order_id, customer_name, customer_phone, status, attempts, total_amount, currency, outcome_reason, callback_note, updated_at"
      )
      .order("updated_at", { ascending: false }),
    supabase.from("flows").select("type, enabled, config").eq("type", "cod_confirm"),
    supabase.from("subscriptions").select("merchant_id, plan_key, status, current_period_end"),
  ]);

  const merchant = merchants?.[0];
  const flow = flows?.[0];
  // The billing verdict, resolved exactly as lib/flows/cod-confirm-runner.ts
  // resolves it, so a disabled button and a refused dial always give the same
  // reason. Read through RLS: a merchant sees only their own subscription row.
  const subscription = (subscriptions?.[0] as SubscriptionRow | undefined) ?? null;
  const entitlement = planAllows(subscription, "cod_confirm");
  const standing = canPlaceOutboundCall(subscription);
  const billingBlock = !entitlement.allowed
    ? entitlement.reason
    : !standing.allowed
      ? standing.reason
      : null;

  const config: CodConfirmConfig = withDefaults((flow?.config ?? null) as Partial<CodConfirmConfig>);
  const hours = isWithinCallingHours(config);

  const all = (orders ?? []) as OrderRow[];
  const counts: Record<string, number> = {};
  for (const order of all) counts[order.status] = (counts[order.status] ?? 0) + 1;

  const visible = statusFilter ? all.filter((o) => o.status === statusFilter) : all;

  // Unfiltered, the recoverable work floats to the top. Inside a filter every
  // row is the same status, so the newest-first order the query already applied
  // is the useful one.
  const rows = statusFilter
    ? visible
    : [...visible].sort((a, b) => {
        const rank = (o: OrderRow) => (ATTENTION.includes(o.status) ? 0 : 1);
        return rank(a) - rank(b);
      });

  // A blocker that applies to every row, whatever its own state.
  const flowBlocked = !flow
    ? "cod_confirm is not configured for this merchant"
    : !flow.enabled
      ? "cod_confirm is switched off"
      : !hours.ok
        ? `outside the calling window (${hours.localTime} in ${config.timezone}, calls run ${config.calling_hours.start}-${config.calling_hours.end})`
        : null;

  return (
    <div className={styles.shell}>
      <AppBar current="orders" />

      <main className={styles.wrap}>
        <div className={styles.pageHead}>
          <div>
            <h1 className={styles.title}>Orders</h1>
            <p className={styles.sub}>
              {merchant?.name ?? "No merchant"} · COD confirmation
            </p>
          </div>
        </div>

        {flowBlocked ? (
          <p className={`${ui.alert} ${ui.alertWarn}`}>Calling paused: {flowBlocked}</p>
        ) : null}

        {ok ? <p className={`${ui.alert} ${ui.alertOk}`}>{ok}</p> : null}
        {error ? (
          <p className={`${ui.alert} ${ui.alertError}`} role="alert">
            {error}
          </p>
        ) : null}

        <nav className={styles.filters} aria-label="Filter by status">
          <Link
            className={[styles.filter, statusFilter ? "" : styles.filterOn].filter(Boolean).join(" ")}
            href="/orders"
            aria-current={statusFilter ? undefined : "page"}
          >
            All <span className={styles.count}>{all.length}</span>
          </Link>
          {STATUS_ORDER.filter((s) => counts[s]).map((s) => (
            <Link
              key={s}
              href={`/orders?status=${s}`}
              aria-current={statusFilter === s ? "page" : undefined}
              className={[
                styles.filter,
                ATTENTION.includes(s) ? styles.filterHot : "",
                statusFilter === s ? styles.filterOn : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <StatusBadge status={s} />
              <span className={styles.count}>{counts[s]}</span>
            </Link>
          ))}
        </nav>

        {rows.length === 0 ? (
          <p className={styles.empty}>
            {statusFilter
              ? `No orders with status ${statusFilter}.`
              : "No orders yet. Add one below, or import a CSV."}
          </p>
        ) : (
          <div className={ui.tableWrap}>
            <table className={ui.table}>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Amount</th>
                  <th>Status</th>
                  <th>Tries</th>
                  <th>Updated</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((order) => {
                  const blocked = flowBlocked ?? undiallableReason(order, config, billingBlock);
                  const note = order.callback_note ?? order.outcome_reason;
                  return (
                    <tr key={order.id} className={ATTENTION.includes(order.status) ? styles.hot : ""}>
                      <td>
                        <Link className={styles.ref} href={`/orders/${order.id}`}>
                          {order.external_order_id}
                        </Link>
                      </td>
                      <td>
                        {order.customer_name ?? "-"}
                        <div className={styles.phone}>{order.customer_phone}</div>
                      </td>
                      <td className={styles.amount}>
                        {order.total_amount != null ? `${order.total_amount} ${order.currency}` : "-"}
                      </td>
                      <td>
                        <StatusBadge status={order.status} />
                        {note ? <div className={styles.note}>{note}</div> : null}
                      </td>
                      <td className={styles.tries}>
                        {order.attempts}/{config.max_attempts}
                      </td>
                      <td className={styles.when}>{formatWhen(order.updated_at)}</td>
                      <td>
                        <div className={styles.actions}>
                          <form action={callOrder}>
                            <input type="hidden" name="order_id" value={order.id} />
                            <input type="hidden" name="redirect_to" value="/orders" />
                            <button
                              className={`${ui.btn} ${ui.btnPrimary} ${ui.btnSm}`}
                              type="submit"
                              disabled={Boolean(blocked)}
                            >
                              {order.attempts > 0 ? "Re-call" : "Call"}
                            </button>
                          </form>
                          {/* The reason is shown, not just implied by a greyed-out
                              button: "why can't I call this customer" is the first
                              question a merchant asks, and the answer is never
                              guessable from the button alone. */}
                          {blocked ? <div className={styles.note}>{blocked}</div> : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <details className={styles.panel}>
          <summary className={styles.summary}>Add an order</summary>
          <form action={createOrder} className={styles.form}>
            <div className={styles.formGrid}>
              <label className={ui.field}>
                <span className={ui.label}>Order reference</span>
                <input className={ui.input} name="external_order_id" required placeholder="TEST-1002" />
              </label>
              <label className={ui.field}>
                <span className={ui.label}>Customer name</span>
                <input className={ui.input} name="customer_name" placeholder="Yassine" />
              </label>
              <label className={ui.field}>
                <span className={ui.label}>Phone</span>
                <input className={ui.input} name="customer_phone" required placeholder="+212612345678" />
                <span className={ui.hint}>
                  A local number starting with 0 is read as {process.env.DEFAULT_COUNTRY_CODE ?? "+212"}.
                </span>
              </label>
              <label className={ui.field}>
                <span className={ui.label}>Items</span>
                <input className={ui.input} name="items" placeholder="2x tajine; mint tea" />
              </label>
              <label className={ui.field}>
                <span className={ui.label}>Amount</span>
                <input className={ui.input} name="total_amount" inputMode="decimal" placeholder="180" />
              </label>
              <label className={ui.field}>
                <span className={ui.label}>Currency</span>
                <input className={ui.input} name="currency" defaultValue="MAD" />
              </label>
              <label className={ui.field}>
                <span className={ui.label}>Opening language</span>
                <select className={ui.input} name="language_hint" defaultValue="">
                  <option value="">flow default ({config.default_language})</option>
                  <option value="ar">Darija (ar)</option>
                  <option value="fr">French (fr)</option>
                  <option value="en">English (en)</option>
                </select>
              </label>
            </div>
            <div className={styles.formActions}>
              <button className={`${ui.btn} ${ui.btnPrimary}`} type="submit">
                Add order
              </button>
            </div>
          </form>
        </details>

        <details className={styles.panel}>
          <summary className={styles.summary}>Import a CSV</summary>
          <form action={uploadOrdersCsv} className={styles.form}>
            <p className={ui.hint}>
              Header row required. Recognised columns: <code>external_order_id</code>,{" "}
              <code>customer_name</code>, <code>customer_phone</code>, <code>items</code>,{" "}
              <code>total_amount</code>, <code>currency</code>, <code>language_hint</code>. Re-importing
              an order updates its details and never resets its status or attempts.
            </p>
            <input
              className={`${ui.input} ${styles.file}`}
              type="file"
              name="file"
              accept=".csv,text/csv"
              required
            />
            <div className={styles.formActions}>
              <button className={`${ui.btn} ${ui.btnPrimary}`} type="submit">
                Import
              </button>
            </div>
          </form>
        </details>
      </main>
    </div>
  );
}
