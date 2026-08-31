/**
 * Applies every migration + the seed directly to Postgres, then reads back what
 * was stored so the non-ASCII disclosure text can be eyeballed.
 *
 * Usage: npm run db:apply   (reads DATABASE_URL from .env.local)
 * All SQL files are idempotent, so re-running is safe.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { requireEnv } from "../lib/env";

async function main() {
  const client = new Client({
    connectionString: requireEnv("DATABASE_URL"),
    // Supabase requires TLS; its pooler certs aren't in Node's default store.
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();

  try {
    // Every migration in filename order, then the seed. Globbing rather than
    // listing means a new migration is picked up by adding the file.
    const migrations = readdirSync(join("supabase", "migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .map((f) => join("supabase", "migrations", f));

    for (const file of [...migrations, join("supabase", "seed.sql")]) {
      const sql = readFileSync(file, "utf8");
      await client.query(sql);
      console.log(`applied: ${file}`);
    }

    const { rows } = await client.query(
      `select name, disclosure_line, business_info
         from agents
        where id = '00000000-0000-0000-0000-000000000002'`
    );
    console.log("\n--- stored agent row ---");
    console.log("name:", rows[0].name);
    console.log("disclosure_line:", rows[0].disclosure_line);
    console.log("disclosure_line code points (first 12):",
      [...rows[0].disclosure_line].slice(0, 12)
        .map((c: string) => c + "=U+" + c.codePointAt(0)!.toString(16).toUpperCase())
        .join(" "));
    console.log("business_info:", JSON.stringify(rows[0].business_info, null, 2));

    const { rows: flows } = await client.query(
      `select type, enabled, config
         from flows
        where agent_id = '00000000-0000-0000-0000-000000000002'
        order by type`
    );
    for (const flow of flows) {
      console.log(`\n--- flow: ${flow.type} (enabled=${flow.enabled}) ---`);
      // Printed so the \uXXXX escapes can be confirmed to have decoded into real
      // Darija/French, not mojibake, before a customer ever hears them spoken.
      const lines: Record<string, string> = flow.config?.disclosure_lines ?? {};
      for (const [lang, line] of Object.entries(lines)) {
        console.log(`  ${lang}: ${line}`);
      }
      // A flow that speaks no scripted line of its own - wismo inherits the
      // agent's greeting - would otherwise print as an empty heading.
      if (Object.keys(lines).length === 0) {
        console.log(`  config: ${JSON.stringify(flow.config)}`);
      }
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
