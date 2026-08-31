/**
 * Cross-merchant isolation test for the Phase 3 RLS policies.
 *
 * This is the security boundary between one merchant and another merchant's
 * customer names, phone numbers, order values and call recordings. It is tested
 * at the DATABASE level rather than through the JS client on purpose: the
 * policies are what actually enforce isolation, and testing them directly means
 * no client-library behaviour, caching or helper can mask a hole.
 *
 * Method: connect as the owner, then `set local role authenticated` plus a
 * request.jwt.claims sub, which is exactly how Supabase evaluates auth.uid().
 * Switching off the owner role also drops its BYPASSRLS, so the policies are
 * genuinely in force.
 *
 * Two real merchants, two real auth users, full data for each. Then: every
 * table read from both sides, every write path a merchant should not have, an
 * orphan user with no membership, and the anon role.
 *
 * Usage: npm run test:rls
 */
import { Client } from "pg";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { requireEnv } from "../lib/env";

const SUPABASE_URL = requireEnv("SUPABASE_URL").replace(/\/$/, "");
const SERVICE_KEY = requireEnv("SUPABASE_SERVICE_ROLE_KEY");

const MERCHANT_A = "00000000-0000-0000-0000-000000000001"; // seeded Cafe Atlas
const AGENT_A = "00000000-0000-0000-0000-000000000002";
const MERCHANT_B = "00000000-0000-0000-0000-0000000000b1";
const AGENT_B = "00000000-0000-0000-0000-0000000000b2";

let pass = 0;
let fail = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  ok ? pass++ : fail++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${label}` +
      (ok ? "" : `\n       got:      ${JSON.stringify(actual)}\n       expected: ${JSON.stringify(expected)}`)
  );
}

/** Asserts an operation is refused outright (permission denied / RLS violation). */
async function checkDenied(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    fail++;
    console.log(`FAIL ${label}\n       expected the database to refuse this, but it succeeded`);
  } catch (err) {
    const msg = String((err as Error).message).split("\n")[0];
    pass++;
    console.log(`ok   ${label}  [refused: ${msg.slice(0, 70)}]`);
  }
}

async function adminUser(method: "POST" | "DELETE", path: string, body?: unknown) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users${path}`, {
    method,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`auth admin ${method} ${path} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function main() {
  const client = new Client({
    connectionString: requireEnv("DATABASE_URL"),
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();

  const stamp = Date.now();
  const emails = {
    a: `rls-a-${stamp}@vozio.test`,
    b: `rls-b-${stamp}@vozio.test`,
    orphan: `rls-orphan-${stamp}@vozio.test`,
  };
  const users: Record<string, string> = {};

  try {
    // ---------------------------------------------------------------- setup
    for (const [k, email] of Object.entries(emails)) {
      const u = await adminUser("POST", "", { email, password: `Test!${stamp}aA1`, email_confirm: true });
      users[k] = u.id;
    }
    console.log(`created 3 auth users (A, B, orphan)\n`);

    // Merchant B gets a complete, realistic dataset - an agent, a flow, an
    // order with a customer phone, and a call. A hole is only meaningful if
    // there is something behind it worth stealing.
    await client.query(
      `insert into merchants (id, name) values ($1, 'Merchant B (rls test)')
       on conflict (id) do update set name = excluded.name`,
      [MERCHANT_B]
    );
    await client.query(
      `insert into agents (id, merchant_id, name) values ($1, $2, 'Agent B')
       on conflict (id) do update set merchant_id = excluded.merchant_id`,
      [AGENT_B, MERCHANT_B]
    );
    await client.query(
      `insert into flows (agent_id, type, enabled, config) values ($1, 'cod_confirm', true, '{"secret":"B only"}'::jsonb)
       on conflict (agent_id, type) do update set config = excluded.config`,
      [AGENT_B]
    );
    const orderB = (
      await client.query(
        `insert into orders_sync (merchant_id, external_order_id, customer_phone, customer_name, status)
         values ($1, 'B-SECRET-1', '+212611111111', 'B Customer', 'pending')
         on conflict (merchant_id, external_order_id) do update set customer_name = excluded.customer_name
         returning id`,
        [MERCHANT_B]
      )
    ).rows[0].id;
    const orderA = (
      await client.query(
        `insert into orders_sync (merchant_id, external_order_id, customer_phone, customer_name, status)
         values ($1, 'A-SECRET-1', '+212622222222', 'A Customer', 'pending')
         on conflict (merchant_id, external_order_id) do update set customer_name = excluded.customer_name
         returning id`,
        [MERCHANT_A]
      )
    ).rows[0].id;
    await client.query(
      `insert into calls (merchant_id, agent_id, direction, flow, status) values ($1, $2, 'out', 'cod_confirm', 'completed')`,
      [MERCHANT_B, AGENT_B]
    );
    await client.query(
      `insert into calls (merchant_id, agent_id, direction, flow, status) values ($1, $2, 'out', 'cod_confirm', 'completed')`,
      [MERCHANT_A, AGENT_A]
    );

    await client.query(
      `insert into merchant_users (merchant_id, user_id) values ($1, $2), ($3, $4)
       on conflict (merchant_id, user_id) do nothing`,
      [MERCHANT_A, users.a, MERCHANT_B, users.b]
    );

    /** Runs sql as `authenticated` with the given uid, then rolls back. */
    async function asUser(userId: string, sql: string, params: unknown[] = []) {
      await client.query("begin");
      try {
        await client.query(`select set_config('request.jwt.claims', $1, true)`, [
          JSON.stringify({ sub: userId, role: "authenticated" }),
        ]);
        await client.query("set local role authenticated");
        return await client.query(sql, params);
      } finally {
        await client.query("rollback");
      }
    }

    async function asRole(role: string, sql: string, params: unknown[] = []) {
      await client.query("begin");
      try {
        await client.query(`set local role ${role}`);
        return await client.query(sql, params);
      } finally {
        await client.query("rollback");
      }
    }

    const count = async (userId: string, table: string, where = "") =>
      Number((await asUser(userId, `select count(*)::int as n from ${table} ${where}`)).rows[0].n);

    // ------------------------------------------------- A sees only A's rows
    console.log("=== merchant A's view ===");
    check("A sees exactly 1 merchant", await count(users.a, "merchants"), 1);
    check(
      "A's merchant is A",
      (await asUser(users.a, "select id from merchants")).rows[0].id,
      MERCHANT_A
    );
    check("A sees 0 of B's merchant row", await count(users.a, "merchants", `where id = '${MERCHANT_B}'`), 0);
    check("A sees 0 of B's agents", await count(users.a, "agents", `where merchant_id = '${MERCHANT_B}'`), 0);
    check("A sees 0 of B's flows", await count(users.a, "flows", `where agent_id = '${AGENT_B}'`), 0);
    check("A sees 0 of B's orders", await count(users.a, "orders_sync", `where merchant_id = '${MERCHANT_B}'`), 0);
    check("A sees 0 of B's calls", await count(users.a, "calls", `where merchant_id = '${MERCHANT_B}'`), 0);
    check("A cannot read B's order by id", await count(users.a, "orders_sync", `where id = '${orderB}'`), 0);
    check("A CAN read its own order", await count(users.a, "orders_sync", `where id = '${orderA}'`), 1);
    check("A sees only its own membership row", await count(users.a, "merchant_users"), 1);

    // ------------------------------------------------- B sees only B's rows
    console.log("\n=== merchant B's view (the reverse direction) ===");
    check("B sees exactly 1 merchant", await count(users.b, "merchants"), 1);
    check("B sees 0 of A's orders", await count(users.b, "orders_sync", `where merchant_id = '${MERCHANT_A}'`), 0);
    check("B cannot read A's order by id", await count(users.b, "orders_sync", `where id = '${orderA}'`), 0);
    check("B sees 0 of A's calls", await count(users.b, "calls", `where merchant_id = '${MERCHANT_A}'`), 0);
    check("B sees 0 of A's agents", await count(users.b, "agents", `where merchant_id = '${MERCHANT_A}'`), 0);
    check("B CAN read its own order", await count(users.b, "orders_sync", `where id = '${orderB}'`), 1);

    // --------------------------------------------------- no leak by column
    console.log("\n=== no leak through aggregates or joins ===");
    check(
      "A cannot count all orders in the table",
      await count(users.a, "orders_sync"),
      await count(users.a, "orders_sync", `where merchant_id = '${MERCHANT_A}'`)
    );
    check(
      "A cannot reach B's customer phone via a join",
      (
        await asUser(
          users.a,
          `select count(*)::int as n from orders_sync o join merchants m on m.id = o.merchant_id
            where o.customer_phone = '+212611111111'`
        )
      ).rows[0].n,
      0
    );

    // ------------------------------------------------------- write attempts
    console.log("\n=== writes A must not be able to perform ===");
    check(
      "A updating B's order affects 0 rows",
      (await asUser(users.a, `update orders_sync set status = 'confirmed' where id = $1`, [orderB])).rowCount,
      0
    );
    check(
      "A updating B's flow affects 0 rows",
      (await asUser(users.a, `update flows set enabled = false where agent_id = $1`, [AGENT_B])).rowCount,
      0
    );
    await checkDenied("A inserting an order owned by B is refused", () =>
      asUser(users.a, `insert into orders_sync (merchant_id, external_order_id, customer_phone) values ($1,'HACK','+1')`, [
        MERCHANT_B,
      ])
    );
    await checkDenied("A deleting its own order is refused (no delete grant)", () =>
      asUser(users.a, `delete from orders_sync where id = $1`, [orderA])
    );
    // Belt and braces: a blocked write must leave the data intact, whether it
    // was refused outright or silently matched zero rows.
    check(
      "A's order still exists after the blocked delete",
      Number((await client.query(`select count(*)::int as n from orders_sync where id = $1`, [orderA])).rows[0].n),
      1
    );
    check(
      "B's order is unchanged after A's update attempt",
      (await client.query(`select status from orders_sync where id = $1`, [orderB])).rows[0].status,
      "pending"
    );
    await checkDenied("A inserting a call row is refused (service-role only)", () =>
      asUser(users.a, `insert into calls (merchant_id, agent_id, status) values ($1,$2,'completed')`, [
        MERCHANT_A,
        AGENT_A,
      ])
    );
    await checkDenied("A updating its own agent is refused (service-role only)", () =>
      asUser(users.a, `update agents set name = 'renamed' where id = $1`, [AGENT_A])
    );
    await checkDenied("A granting itself membership of B is refused", () =>
      asUser(users.a, `insert into merchant_users (merchant_id, user_id) values ($1,$2)`, [MERCHANT_B, users.a])
    );

    console.log("\n=== A CAN do what the dashboard needs ===");
    check(
      "A can insert an order for itself",
      (
        await asUser(
          users.a,
          `insert into orders_sync (merchant_id, external_order_id, customer_phone) values ($1,'A-MANUAL','+212633333333') returning id`,
          [MERCHANT_A]
        )
      ).rowCount,
      1
    );
    check(
      // Scoped to one flow type: a merchant is provisioned with several flow
      // rows now, and this is a check on the policy, not on how many exist.
      "A can update its own flow config",
      (
        await asUser(users.a, `update flows set enabled = true where agent_id = $1 and type = 'cod_confirm'`, [
          AGENT_A,
        ])
      ).rowCount,
      1
    );

    // ------------------------------------------------------- order history
    // order_events is written by a trigger and readable but not writable, so
    // the history a merchant reasons about cannot be edited or pruned by them.
    console.log("\n=== order history (order_events) ===");
    check(
      "A sees history for its own order",
      (await count(users.a, "order_events", `where order_id = '${orderA}'`)) >= 1,
      true
    );
    check("A sees 0 of B's order history", await count(users.a, "order_events", `where order_id = '${orderB}'`), 0);
    check(
      "B sees history for its own order",
      (await count(users.b, "order_events", `where order_id = '${orderB}'`)) >= 1,
      true
    );

    const beforeChange = Number(
      (await client.query(`select count(*)::int as n from order_events where order_id = $1`, [orderB])).rows[0].n
    );
    await client.query(`update orders_sync set status = 'no_answer' where id = $1`, [orderB]);
    const afterChange = await client.query(
      `select from_status, to_status, source from order_events where order_id = $1 order by created_at desc limit 1`,
      [orderB]
    );
    check(
      "a status change appends exactly one event",
      Number((await client.query(`select count(*)::int as n from order_events where order_id = $1`, [orderB])).rows[0].n),
      beforeChange + 1
    );
    check("the event records the transition it came from", afterChange.rows[0].from_status, "pending");
    check("the event records the status it moved to", afterChange.rows[0].to_status, "no_answer");
    check("the event records who made the change", Boolean(afterChange.rows[0].source), true);
    // Restore, so the assertions further down still describe B's fixture.
    await client.query(`update orders_sync set status = 'pending' where id = $1`, [orderB]);

    await checkDenied("A inserting order history is refused (trigger-written only)", () =>
      asUser(users.a, `insert into order_events (order_id, merchant_id, to_status, source) values ($1,$2,'confirmed','forged')`, [
        orderA,
        MERCHANT_A,
      ])
    );
    await checkDenied("A editing its own order history is refused", () =>
      asUser(users.a, `update order_events set to_status = 'confirmed' where order_id = $1`, [orderA])
    );
    await checkDenied("A deleting its own order history is refused", () =>
      asUser(users.a, `delete from order_events where order_id = $1`, [orderA])
    );

    // ----------------------------------------------------------- orphan user
    console.log("\n=== a logged-in user with no merchant membership ===");
    for (const table of ["merchants", "agents", "flows", "orders_sync", "calls", "order_events"]) {
      check(`orphan sees 0 rows in ${table}`, await count(users.orphan, table), 0);
    }

    // ------------------------------------------------------------ anon role
    console.log("\n=== anonymous (not logged in) ===");
    for (const table of ["merchants", "orders_sync", "calls", "order_events"]) {
      await checkDenied(`anon cannot select from ${table}`, () => asRole("anon", `select * from ${table}`));
    }

    // ------------------------------------------- service role still works
    console.log("\n=== service role (machine routes) must still see everything ===");
    const totalOrders = Number((await client.query("select count(*)::int as n from orders_sync")).rows[0].n);
    check("service_role sees both merchants' orders", totalOrders >= 2, true);
    check(
      "service_role sees orders from both A and B",
      Number(
        (
          await client.query(
            `select count(distinct merchant_id)::int as n from orders_sync where merchant_id in ($1,$2)`,
            [MERCHANT_A, MERCHANT_B]
          )
        ).rows[0].n
      ),
      2
    );
    // ------------------------- the real path: publishable key over PostgREST
    //
    // Everything above proves the POLICIES. This proves the path a browser
    // actually takes: publishable key + a signed-in user's JWT through
    // PostgREST. A policy that is correct but unreachable through the API - or
    // reachable without the policy applying - would pass every test above.
    console.log("\n=== end-to-end: publishable key over PostgREST ===");
    const anonUrl = requireEnv("NEXT_PUBLIC_SUPABASE_URL");
    const anonKey = requireEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY");
    check("publishable key is not the service-role key", anonKey === SERVICE_KEY, false);

    const signedOut = createSupabaseClient(anonUrl, anonKey);
    const anonRead = await signedOut.from("orders_sync").select("id");
    check("signed-out client reads 0 orders", anonRead.data?.length ?? 0, 0);
    check("signed-out client is refused", anonRead.error !== null, true);

    const clientA = createSupabaseClient(anonUrl, anonKey);
    const signIn = await clientA.auth.signInWithPassword({
      email: emails.a,
      password: `Test!${stamp}aA1`,
    });
    check("merchant A can sign in", signIn.error === null, true);
    check("session carries A's user id", signIn.data.user?.id, users.a);

    const ordersViaApi = await clientA.from("orders_sync").select("id, merchant_id, customer_phone");
    const foreign = (ordersViaApi.data ?? []).filter((o) => o.merchant_id !== MERCHANT_A);
    check("A's API read returns only A's orders", foreign.length, 0);
    check("A's API read returns something (policy is not just denying all)", (ordersViaApi.data ?? []).length > 0, true);

    const bByIdApi = await clientA.from("orders_sync").select("id").eq("id", orderB);
    check("A cannot fetch B's order by id over the API", bByIdApi.data?.length ?? 0, 0);

    const bPhoneApi = await clientA.from("orders_sync").select("id").eq("customer_phone", "+212611111111");
    check("A cannot find B's customer by phone over the API", bPhoneApi.data?.length ?? 0, 0);

    const callsApi = await clientA.from("calls").select("id, merchant_id");
    check(
      "A's API call log contains no other merchant's calls",
      (callsApi.data ?? []).filter((c) => c.merchant_id !== MERCHANT_A).length,
      0
    );

    const delApi = await clientA.from("orders_sync").delete().eq("id", orderA).select("id");
    check("A cannot delete over the API", (delApi.data?.length ?? 0) === 0, true);
    check(
      "A's order survived the API delete attempt",
      Number((await client.query(`select count(*)::int as n from orders_sync where id = $1`, [orderA])).rows[0].n),
      1
    );

    await clientA.auth.signOut();
  } finally {
    // ------------------------------------------------------------- cleanup
    console.log("\n=== cleanup ===");
    await client.query(`delete from calls where merchant_id = $1`, [MERCHANT_B]);
    await client.query(`delete from orders_sync where merchant_id = $1`, [MERCHANT_B]);
    await client.query(`delete from orders_sync where external_order_id in ('A-SECRET-1','A-MANUAL')`);
    await client.query(`delete from calls where merchant_id = $1 and flow = 'cod_confirm' and duration_sec is null`, [
      MERCHANT_A,
    ]);
    await client.query(`delete from flows where agent_id = $1`, [AGENT_B]);
    await client.query(`delete from merchant_users where merchant_id = $1`, [MERCHANT_B]);
    await client.query(`delete from agents where id = $1`, [AGENT_B]);
    await client.query(`delete from merchants where id = $1`, [MERCHANT_B]);
    for (const id of Object.values(users)) {
      await adminUser("DELETE", `/${id}`).catch(() => {});
    }
    await client.query(`delete from merchant_users where user_id = any($1::uuid[])`, [Object.values(users)]);
    console.log("removed test merchants, rows and auth users");
    await client.end();
  }

  console.log(`\n${fail === 0 ? "ALL PASS" : fail + " FAILURE(S)"}  (${pass} passed)`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("HARNESS ERROR:", err.message ?? err);
  process.exit(1);
});
