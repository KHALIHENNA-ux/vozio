import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase";
import { describeItems, withDefaults, type CodConfirmConfig, type OrderItem } from "@/lib/flows/cod-confirm";
import { isWithinCallingHours, undiallableReason } from "@/lib/flows/cod-confirm-runner";
import { callOrder } from "../actions";
import styles from "../orders.module.css";

/**
 * One order, end to end: what it is, everything that has happened to it, and
 * the calls it produced.
 *
 * This is where a merchant decides whether to trust the outcome the agent
 * recorded - so the recording and the transcript sit next to the status, not a
 * click away. The status history is the other half of that: "confirmed" means
 * something different when the row went pending -> no_answer -> no_answer ->
 * confirmed than when it was confirmed on the first ring.
 */

type TranscriptMessage = {
  role?: string;
  message?: string;
  content?: string;
  secondsFromStart?: number;
};

type Transcript = {
  text: string | null;
  messages: TranscriptMessage[];
  ended_reason: string | null;
  vapi_call_id: string | null;
};

function speaker(role: string | undefined): string {
  if (role === "bot" || role === "assistant") return "Agent";
  if (role === "user" || role === "customer") return "Customer";
  return role ?? "system";
}

export default async function OrderDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ ok?: string; error?: string }>;
}) {
  const { id } = await params;
  const { ok, error } = await searchParams;

  const supabase = await supabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  // RLS decides visibility: another merchant's order id is simply not found.
  const { data: order } = await supabase
    .from("orders_sync")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (!order) notFound();

  const [{ data: events }, { data: calls }, { data: flows }] = await Promise.all([
    supabase
      .from("order_events")
      .select("id, from_status, to_status, source, note, attempts, created_at")
      .eq("order_id", id)
      .order("created_at", { ascending: true }),
    supabase
      .from("calls")
      .select("id, status, direction, duration_sec, recording_url, transcript, created_at")
      .eq("order_id", id)
      .order("created_at", { ascending: false }),
    supabase.from("flows").select("enabled, config").eq("type", "cod_confirm"),
  ]);

  const flow = flows?.[0];
  const config: CodConfirmConfig = withDefaults((flow?.config ?? null) as Partial<CodConfirmConfig>);
  const hours = isWithinCallingHours(config);
  const flowBlocked = !flow
    ? "cod_confirm is not configured for this merchant"
    : !flow.enabled
      ? "cod_confirm is switched off"
      : !hours.ok
        ? `outside the calling window (${hours.localTime} in ${config.timezone})`
        : null;
  const blocked = flowBlocked ?? undiallableReason(order, config);

  const items = describeItems((order.items ?? []) as OrderItem[]);

  return (
    <main className={styles.wrap}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>{order.external_order_id}</h1>
          <p className={styles.sub}>
            {order.customer_name ?? "unknown customer"} · {order.customer_phone} ·{" "}
            <strong>{order.status}</strong>
          </p>
        </div>
        <Link className={styles.link} href="/orders">
          Back to orders
        </Link>
      </header>

      {ok ? <p className={styles.ok}>{ok}</p> : null}
      {error ? <p className={styles.error}>{error}</p> : null}

      <section className={styles.section}>
        <dl className={styles.facts}>
          <div>
            <dt>Items</dt>
            <dd>{items || "not listed"}</dd>
          </div>
          <div>
            <dt>Amount due</dt>
            <dd>{order.total_amount != null ? `${order.total_amount} ${order.currency}` : "not listed"}</dd>
          </div>
          <div>
            <dt>Attempts</dt>
            <dd>
              {order.attempts}/{config.max_attempts}
            </dd>
          </div>
          <div>
            <dt>Opens in</dt>
            <dd>{order.language_hint ?? `flow default (${config.default_language})`}</dd>
          </div>
          {order.confirmed_at ? (
            <div>
              <dt>Confirmed</dt>
              <dd>{new Date(order.confirmed_at).toLocaleString()}</dd>
            </div>
          ) : null}
          {order.outcome_reason ? (
            <div>
              <dt>Reason</dt>
              <dd>{order.outcome_reason}</dd>
            </div>
          ) : null}
          {order.callback_note ? (
            <div>
              <dt>Callback note</dt>
              <dd>{order.callback_note}</dd>
            </div>
          ) : null}
        </dl>

        <form action={callOrder} className={styles.inlineForm}>
          <input type="hidden" name="order_id" value={order.id} />
          <input type="hidden" name="redirect_to" value={`/orders/${order.id}`} />
          <button className={styles.button} type="submit" disabled={Boolean(blocked)}>
            {order.attempts > 0 ? "Re-call customer" : "Call customer"}
          </button>
          {blocked ? <span className={styles.dim}>{blocked}</span> : null}
        </form>
      </section>

      <section className={styles.section}>
        <h2 className={styles.h2}>Status history</h2>
        {events?.length ? (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>When</th>
                <th>Change</th>
                <th>By</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <td className={styles.dim}>{new Date(event.created_at).toLocaleString()}</td>
                  <td>
                    {event.from_status ? `${event.from_status} → ${event.to_status}` : event.to_status}
                  </td>
                  <td className={styles.dim}>{event.source}</td>
                  <td className={styles.dim}>{event.note ?? "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className={styles.empty}>No history recorded yet.</p>
        )}
      </section>

      <section className={styles.section}>
        <h2 className={styles.h2}>Calls ({calls?.length ?? 0})</h2>
        {calls?.length ? (
          calls.map((call) => {
            const transcript = (call.transcript ?? {}) as Transcript;
            return (
              <article key={call.id} className={styles.call}>
                <p className={styles.callHead}>
                  {new Date(call.created_at).toLocaleString()} · {call.status} ·{" "}
                  {call.duration_sec != null ? `${call.duration_sec}s` : "duration unknown"}
                  {transcript.ended_reason ? ` · ended: ${transcript.ended_reason}` : ""}
                </p>

                {call.recording_url ? (
                  // Proxied through our own route so the provider URL never
                  // reaches the browser - see app/api/recordings/[callId].
                  <audio className={styles.audio} controls preload="none" src={`/api/recordings/${call.id}`} />
                ) : (
                  <p className={styles.dim}>No recording stored for this call.</p>
                )}

                {transcript.messages?.length || transcript.text ? (
                  <details>
                    <summary className={styles.summary}>Transcript</summary>
                    {transcript.messages?.length ? (
                      <ul className={styles.transcript}>
                        {transcript.messages
                          .filter((m) => (m.message ?? m.content ?? "").trim() !== "")
                          .map((m, index) => (
                            <li key={index}>
                              <span className={styles.dim}>{speaker(m.role)}:</span>{" "}
                              {m.message ?? m.content}
                            </li>
                          ))}
                      </ul>
                    ) : (
                      <pre className={styles.pre}>{transcript.text}</pre>
                    )}
                  </details>
                ) : (
                  <p className={styles.dim}>No transcript stored for this call.</p>
                )}
              </article>
            );
          })
        ) : (
          <p className={styles.empty}>
            No calls yet.{" "}
            {order.last_vapi_call_id
              ? `A call is in flight (Vapi id ${order.last_vapi_call_id}); it appears here when the end-of-call report arrives.`
              : ""}
          </p>
        )}
      </section>
    </main>
  );
}
