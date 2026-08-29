import Link from "next/link";
import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase";
import AppBar from "../components/AppBar";
import StatusBadge from "../components/StatusBadge";
import ui from "../ui.module.css";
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
      <div className={styles.shell}>
        <AppBar current="dashboard">
          <form action={signOut}>
            <button className={`${ui.btn} ${ui.btnGhost} ${ui.btnSm}`} type="submit">
              Sign out
            </button>
          </form>
        </AppBar>

        <main className={styles.failure}>
          <h1 className={styles.title}>Setup failed</h1>
          <p className={`${ui.alert} ${ui.alertError}`} role="alert">
            {provisionError.message}
          </p>
          <p className={ui.hint}>
            Your account exists but its merchant could not be built. Reloading retries it.
          </p>
        </main>
      </div>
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
    <div className={styles.shell}>
      <AppBar current="dashboard">
        <form action={signOut}>
          <button className={`${ui.btn} ${ui.btnGhost} ${ui.btnSm}`} type="submit">
            Sign out
          </button>
        </form>
      </AppBar>

      <main className={styles.wrap}>
        <div className={styles.pageHead}>
          <h1 className={styles.title}>{merchant?.name ?? "No merchant"}</h1>
          <p className={styles.sub}>
            {user.email} · merchant{" "}
            <span className={ui.mono}>{merchantId ? String(merchantId).slice(0, 8) : "?"}</span>
          </p>
        </div>

        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2 className={styles.h2}>Flows</h2>
          </div>
          {flows?.length ? (
            <ul className={styles.flowGrid}>
              {flows.map((f) => (
                <li key={f.type} className={styles.flowRow}>
                  <span className={styles.flowSlug}>{f.type}</span>
                  <StatusBadge status={f.enabled ? "enabled" : "disabled"} />
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.empty}>No flows configured.</p>
          )}
        </section>

        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2 className={styles.h2}>Orders</h2>
            <span className={styles.count}>{orders?.length ?? 0}</span>
          </div>
          {orders?.length ? (
            <div className={ui.tableWrap}>
              <table className={ui.table}>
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
                      <td className={ui.mono}>{o.external_order_id}</td>
                      <td>{o.customer_name ?? "-"}</td>
                      <td>{o.total_amount ? `${o.total_amount} ${o.currency}` : "-"}</td>
                      <td>
                        <StatusBadge status={o.status} />
                      </td>
                      <td className={ui.mono}>{o.attempts}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={styles.empty}>
              No orders yet.{" "}
              <Link className={ui.link} href="/orders">
                Add your first one
              </Link>
              .
            </p>
          )}
        </section>

        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2 className={styles.h2}>Calls</h2>
            <span className={styles.count}>{calls?.length ?? 0}</span>
          </div>
          {calls?.length ? (
            <div className={ui.tableWrap}>
              <table className={ui.table}>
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
                      <td className={ui.mono}>{c.flow ?? "inbound_faq"}</td>
                      <td>{c.status}</td>
                      <td className={ui.mono}>{c.duration_sec != null ? `${c.duration_sec}s` : "-"}</td>
                      <td className={ui.dim}>{new Date(c.created_at).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={styles.empty}>No calls logged yet.</p>
          )}
        </section>
      </main>
    </div>
  );
}
