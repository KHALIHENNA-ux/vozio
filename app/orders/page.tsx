import Link from "next/link";
import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase";
import { withDefaults, type CodConfirmConfig } from "@/lib/flows/cod-confirm";
import { isWithinCallingHours, undiallableReason } from "@/lib/flows/cod-confirm-runner";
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
 *
 * Styling is deliberately plain - Phase 3.5 replaces all of it.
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

  const [{ data: merchants }, { data: orders }, { data: flows }] = await Promise.all([
    supabase.from("merchants").select("id, name"),
    supabase
      .from("orders_sync")
      .select(
        "id, external_order_id, customer_name, customer_phone, status, attempts, total_amount, currency, outcome_reason, callback_note, updated_at"
      )
      .order("updated_at", { ascending: false }),
    supabase.from("flows").select("type, enabled, config").eq("type", "cod_confirm"),
  ]);

  const merchant = merchants?.[0];
  const flow = flows?.[0];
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
    <main className={styles.wrap}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>Orders</h1>
          <p className={styles.sub}>
            {merchant?.name ?? "No merchant"} · COD confirmation
            {flowBlocked ? <span className={styles.warn}> · calling paused: {flowBlocked}</span> : null}
          </p>
        </div>
        <Link className={styles.link} href="/dashboard">
          Dashboard
        </Link>
      </header>

      {ok ? <p className={styles.ok}>{ok}</p> : null}
      {error ? <p className={styles.error}>{error}</p> : null}

      <nav className={styles.filters} aria-label="Filter by status">
        <Link
          className={statusFilter ? styles.badge : `${styles.badge} ${styles.badgeOn}`}
          href="/orders"
        >
          All <span className={styles.count}>{all.length}</span>
        </Link>
        {STATUS_ORDER.filter((s) => counts[s]).map((s) => (
          <Link
            key={s}
            href={`/orders?status=${s}`}
            className={[
              styles.badge,
              ATTENTION.includes(s) ? styles.badgeHot : "",
              statusFilter === s ? styles.badgeOn : "",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            {s} <span className={styles.count}>{counts[s]}</span>
          </Link>
        ))}
      </nav>

      {rows.length === 0 ? (
        <p className={styles.empty}>
          {statusFilter ? `No orders with status ${statusFilter}.` : "No orders yet."}
        </p>
      ) : (
        <table className={styles.table}>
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
              const blocked = flowBlocked ?? undiallableReason(order, config);
              const note = order.callback_note ?? order.outcome_reason;
              return (
                <tr key={order.id} className={ATTENTION.includes(order.status) ? styles.hot : ""}>
                  <td>
                    <Link className={styles.link} href={`/orders/${order.id}`}>
                      {order.external_order_id}
                    </Link>
                  </td>
                  <td>
                    {order.customer_name ?? "-"}
                    <div className={styles.dim}>{order.customer_phone}</div>
                  </td>
                  <td>{order.total_amount != null ? `${order.total_amount} ${order.currency}` : "-"}</td>
                  <td>
                    {order.status}
                    {note ? <div className={styles.dim}>{note}</div> : null}
                  </td>
                  <td>
                    {order.attempts}/{config.max_attempts}
                  </td>
                  <td className={styles.dim}>{formatWhen(order.updated_at)}</td>
                  <td className={styles.actions}>
                    <form action={callOrder}>
                      <input type="hidden" name="order_id" value={order.id} />
                      <input type="hidden" name="redirect_to" value="/orders" />
                      <button className={styles.button} type="submit" disabled={Boolean(blocked)}>
                        {order.attempts > 0 ? "Re-call" : "Call"}
                      </button>
                    </form>
                    {/* The reason is shown, not just implied by a greyed-out
                        button: "why can't I call this customer" is the first
                        question a merchant asks, and the answer is never
                        guessable from the button alone. */}
                    {blocked ? <div className={styles.dim}>{blocked}</div> : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <details className={styles.panel}>
        <summary className={styles.summary}>Add an order</summary>
        <form action={createOrder} className={styles.form}>
          <label className={styles.label}>
            Order reference
            <input className={styles.input} name="external_order_id" required placeholder="TEST-1002" />
          </label>
          <label className={styles.label}>
            Customer name
            <input className={styles.input} name="customer_name" placeholder="Yassine" />
          </label>
          <label className={styles.label}>
            Phone
            <input className={styles.input} name="customer_phone" required placeholder="+212612345678" />
            <span className={styles.hint}>
              A local number starting with 0 is read as {process.env.DEFAULT_COUNTRY_CODE ?? "+212"}.
            </span>
          </label>
          <label className={styles.label}>
            Items
            <input className={styles.input} name="items" placeholder="2x tajine; mint tea" />
          </label>
          <label className={styles.label}>
            Amount
            <input className={styles.input} name="total_amount" inputMode="decimal" placeholder="180" />
          </label>
          <label className={styles.label}>
            Currency
            <input className={styles.input} name="currency" defaultValue="MAD" />
          </label>
          <label className={styles.label}>
            Opening language
            <select className={styles.input} name="language_hint" defaultValue="">
              <option value="">flow default ({config.default_language})</option>
              <option value="ar">Darija (ar)</option>
              <option value="fr">French (fr)</option>
              <option value="en">English (en)</option>
            </select>
          </label>
          <button className={styles.button} type="submit">
            Add order
          </button>
        </form>
      </details>

      <details className={styles.panel}>
        <summary className={styles.summary}>Import a CSV</summary>
        <form action={uploadOrdersCsv} className={styles.form}>
          <p className={styles.hint}>
            Header row required. Recognised columns: <code>external_order_id</code>,{" "}
            <code>customer_name</code>, <code>customer_phone</code>, <code>items</code>,{" "}
            <code>total_amount</code>, <code>currency</code>, <code>language_hint</code>. Re-importing
            an order updates its details and never resets its status or attempts.
          </p>
          <input className={styles.input} type="file" name="file" accept=".csv,text/csv" required />
          <button className={styles.button} type="submit">
            Import
          </button>
        </form>
      </details>
    </main>
  );
}
