import Link from "next/link";
import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase";
import { signOut } from "../(auth)/actions";
import styles from "./dashboard.module.css";

/**
 * Minimal dashboard - step 2 only proves auth, provisioning and RLS end to end.
 * The real orders screen (filters, detail view, trigger buttons, CSV upload) is
 * step 3, and Phase 3.5 restyles all of it.
 *
 * Every read here goes through supabaseServer(), so RLS decides what is
 * visible. Nothing filters by merchant_id in application code on purpose: if a
 * policy were wrong, adding a WHERE clause here would hide the bug rather than
 * fix it.
 */
export default async function DashboardPage() {
  const supabase = await supabaseServer();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  // Idempotent: returns the existing merchant if there is one, otherwise builds
  // a whole merchant in a single transaction.
  const { data: merchantId, error: provisionError } = await supabase.rpc("provision_merchant");

  if (provisionError) {
    return (
      <main className={styles.wrap}>
        <h1 className={styles.title}>Setup failed</h1>
        <p className={styles.error}>{provisionError.message}</p>
        <div className={styles.headerActions}>
          <Link className={styles.link} href="/orders">
            Orders
          </Link>
          <form action={signOut}>
            <button className={styles.link} type="submit">
              Sign out
            </button>
          </form>
        </div>
      </main>
    );
  }

  const [{ data: merchants }, { data: orders }, { data: calls }, { data: flows }] = await Promise.all([
    supabase.from("merchants").select("id, name"),
    supabase
      .from("orders_sync")
      .select("id, external_order_id, customer_name, status, attempts, total_amount, currency, updated_at")
      .order("updated_at", { ascending: false }),
    supabase.from("calls").select("id, direction, flow, status, duration_sec, created_at").order("created_at", {
      ascending: false,
    }),
    supabase.from("flows").select("type, enabled"),
  ]);

  const merchant = merchants?.[0];

  return (
    <main className={styles.wrap}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>{merchant?.name ?? "No merchant"}</h1>
          <p className={styles.sub}>
            {user.email} · merchant {merchantId ? String(merchantId).slice(0, 8) : "?"}
          </p>
        </div>
        <div className={styles.headerActions}>
          <Link className={styles.link} href="/orders">
            Orders
          </Link>
          <form action={signOut}>
            <button className={styles.link} type="submit">
              Sign out
            </button>
          </form>
        </div>
      </header>

      <section>
        <h2 className={styles.h2}>Flows</h2>
        {flows?.length ? (
          <ul>
            {flows.map((f) => (
              <li key={f.type}>
                {f.type}: <strong>{f.enabled ? "enabled" : "disabled"}</strong>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.empty}>No flows configured.</p>
        )}
      </section>

      <section>
        <h2 className={styles.h2}>Orders ({orders?.length ?? 0})</h2>
        {orders?.length ? (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Order</th>
                <th>Customer</th>
                <th>Amount</th>
                <th>Status</th>
                <th>Attempts</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td>{o.external_order_id}</td>
                  <td>{o.customer_name ?? "-"}</td>
                  <td>{o.total_amount ? `${o.total_amount} ${o.currency}` : "-"}</td>
                  <td>{o.status}</td>
                  <td>{o.attempts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className={styles.empty}>No orders yet.</p>
        )}
      </section>

      <section>
        <h2 className={styles.h2}>Calls ({calls?.length ?? 0})</h2>
        {calls?.length ? (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Direction</th>
                <th>Flow</th>
                <th>Status</th>
                <th>Duration</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {calls.slice(0, 20).map((c) => (
                <tr key={c.id}>
                  <td>{c.direction}</td>
                  <td>{c.flow ?? "inbound_faq"}</td>
                  <td>{c.status}</td>
                  <td>{c.duration_sec != null ? `${c.duration_sec}s` : "-"}</td>
                  <td>{new Date(c.created_at).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className={styles.empty}>No calls logged yet.</p>
        )}
      </section>
    </main>
  );
}
