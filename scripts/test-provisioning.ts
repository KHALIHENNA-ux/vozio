/**
 * Tests provision_merchant(): the function that decides whether a signing-up
 * user gets a whole working merchant, an existing claimed one, or a broken
 * half-provisioned account.
 *
 * Deliberately never touches the real founder claim row - creating an auth user
 * with that email would block the actual signup. Uses throwaway emails and its
 * own claim rows.
 *
 * Usage: npm run test:provisioning
 */
import { Client } from "pg";
import { requireEnv } from "../lib/env";

const SUPABASE_URL = requireEnv("SUPABASE_URL").replace(/\/$/, "");
const SERVICE_KEY = requireEnv("SUPABASE_SERVICE_ROLE_KEY");

/**
 * "had al-mokalama msajjla." - "this call is recorded", in Darija. Built from
 * code points so this file stays pure ASCII: raw RTL text reorders when it is
 * pasted through a browser, which is the same reason the seed and the
 * migrations use escapes.
 */
const DARIJA_RECORDED = String.fromCharCode(
  0x647, 0x627, 0x62f, 0x20,
  0x627, 0x644, 0x645, 0x643, 0x627, 0x644, 0x645, 0x629, 0x20,
  0x645, 0x633, 0x62c, 0x644, 0x629, 0x2e
);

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

async function adminUser(method: "POST" | "DELETE", path: string, body?: unknown) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users${path}`, {
    method,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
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
  const claimedEmail = `prov-claimed-${stamp}@vozio.test`;
  const freshEmail = `prov-fresh-${stamp}@vozio.test`;
  const EXISTING_MERCHANT = "00000000-0000-0000-0000-0000000000c1";
  const users: Record<string, string> = {};
  const createdMerchants: string[] = [];

  /** Runs as `authenticated` with a uid, committing (provisioning must persist). */
  async function asUser(userId: string, sql: string, params: unknown[] = []) {
    await client.query("begin");
    try {
      await client.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: userId, role: "authenticated" }),
      ]);
      await client.query("set local role authenticated");
      const r = await client.query(sql, params);
      await client.query("commit");
      return r;
    } catch (e) {
      await client.query("rollback");
      throw e;
    }
  }

  try {
    for (const [k, email] of [
      ["claimed", claimedEmail],
      ["fresh", freshEmail],
    ] as const) {
      const u = await adminUser("POST", "", { email, password: `Test!${stamp}aA1`, email_confirm: true });
      users[k] = u.id;
    }

    await client.query(`insert into merchants (id, name) values ($1, 'Pre-existing Business') on conflict (id) do nothing`, [
      EXISTING_MERCHANT,
    ]);
    await client.query(
      `insert into bootstrap_merchant_claims (email, merchant_id, note) values ($1, $2, 'test')
       on conflict (email) do nothing`,
      [claimedEmail, EXISTING_MERCHANT]
    );

    console.log("=== A claimed email is handed the existing merchant ===");
    const claimed = (await asUser(users.claimed, `select public.provision_merchant() as id`)).rows[0].id;
    check("returns the claimed merchant, not a new one", claimed, EXISTING_MERCHANT);
    check(
      "membership row created",
      Number(
        (
          await client.query(`select count(*)::int as n from merchant_users where user_id = $1 and merchant_id = $2`, [
            users.claimed,
            EXISTING_MERCHANT,
          ])
        ).rows[0].n
      ),
      1
    );
    check(
      "claim is marked used",
      (await client.query(`select claimed_by from bootstrap_merchant_claims where email = $1`, [claimedEmail])).rows[0]
        .claimed_by,
      users.claimed
    );
    check(
      "no extra merchant was created for them",
      Number(
        (await client.query(`select count(*)::int as n from merchant_users where user_id = $1`, [users.claimed])).rows[0]
          .n
      ),
      1
    );

    console.log("\n=== idempotent: calling again changes nothing ===");
    const again = (await asUser(users.claimed, `select public.provision_merchant() as id`)).rows[0].id;
    check("same merchant returned", again, EXISTING_MERCHANT);
    check(
      "still exactly one membership",
      Number(
        (await client.query(`select count(*)::int as n from merchant_users where user_id = $1`, [users.claimed])).rows[0]
          .n
      ),
      1
    );

    console.log("\n=== an unclaimed email gets a whole new business ===");
    const freshId = (await asUser(users.fresh, `select public.provision_merchant() as id`)).rows[0].id;
    createdMerchants.push(freshId);
    check("a merchant was created", typeof freshId === "string" && freshId.length === 36, true);
    check("it is not the claimed one", freshId === EXISTING_MERCHANT, false);

    const agent = (await client.query(`select id, name, disclosure_line from agents where merchant_id = $1`, [freshId]))
      .rows[0];
    check("an agent was created", agent !== undefined, true);
    check("agent has a non-empty disclosure line", (agent?.disclosure_line ?? "").length > 20, true);
    check(
      "disclosure line names the business",
      (agent?.disclosure_line ?? "").includes(freshEmail.split("@")[0]),
      true
    );

    // Every call is recorded (artifact.recordingUrl on the calls row), so the
    // greeting has to say so - in all three languages it speaks.
    check(
      "disclosure line says the call is recorded, in Darija",
      (agent?.disclosure_line ?? "").includes(DARIJA_RECORDED),
      true
    );
    check(
      "disclosure line says the call is recorded, in French",
      (agent?.disclosure_line ?? "").includes("Cet appel est enregistr"),
      true
    );
    check(
      "disclosure line says the call is recorded, in English",
      (agent?.disclosure_line ?? "").includes("This call is recorded."),
      true
    );

    // Selected by type, not by row order: a merchant is provisioned with more
    // than one flow now, and rows come back in whatever order Postgres likes.
    const flows = (await client.query(`select type, enabled, config from flows where agent_id = $1`, [agent.id])).rows;
    const flowOf = (type: string) => flows.find((f: { type: string }) => f.type === type);
    check("both flows were created", flows.map((f: { type: string }) => f.type).sort(), ["cod_confirm", "wismo"]);

    const flow = flowOf("cod_confirm");
    check("a cod_confirm flow was created", flow?.type, "cod_confirm");
    check("flow starts DISABLED (must not auto-arm calling)", flow?.enabled, false);
    check(
      "flow config carries the default disclosure lines",
      Object.keys(flow?.config?.disclosure_lines ?? {}).sort(),
      ["ar", "en", "fr"]
    );
    check("flow config carries the attempt cap", flow?.config?.max_attempts, 3);

    const wismo = flowOf("wismo");
    check("a wismo flow was created", wismo?.type, "wismo");
    // It phones nobody, but until the merchant decides, it must not read order
    // details to whoever calls the number.
    check("wismo starts DISABLED", wismo?.enabled, false);
    check("wismo config carries the lookup window", wismo?.config?.lookup_window_days, 90);
    check("wismo config requires name verification", wismo?.config?.require_name_verification, true);

    console.log("\n=== the new merchant is immediately usable through RLS ===");
    const visible = await asUser(users.fresh, `select count(*)::int as n from merchants`);
    check("owner sees exactly their own merchant", Number(visible.rows[0].n), 1);
  } finally {
    console.log("\n=== cleanup ===");
    const all = [...createdMerchants, EXISTING_MERCHANT];
    await client.query(`delete from bootstrap_merchant_claims where email in ($1)`, [claimedEmail]);
    await client.query(`delete from merchant_users where merchant_id = any($1::uuid[])`, [all]);
    await client.query(`delete from flows where agent_id in (select id from agents where merchant_id = any($1::uuid[]))`, [
      all,
    ]);
    await client.query(`delete from agents where merchant_id = any($1::uuid[])`, [all]);
    await client.query(`delete from merchants where id = any($1::uuid[])`, [all]);
    for (const id of Object.values(users)) await adminUser("DELETE", `/${id}`).catch(() => {});
    console.log("removed test users, merchants and claim");
    await client.end();
  }

  console.log(`\n${fail === 0 ? "ALL PASS" : fail + " FAILURE(S)"}  (${pass} passed)`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("HARNESS ERROR:", e.message ?? e);
  process.exit(1);
});
