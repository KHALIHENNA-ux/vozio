/**
 * Applies the Phase 1 schema + seed directly to Postgres, then reads back the
 * seeded agent so the stored disclosure_line/business_info can be verified.
 *
 * Usage: npm run db:apply   (reads DATABASE_URL from .env.local)
 * Both SQL files are idempotent, so re-running is safe.
 */
import { readFileSync } from "node:fs";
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
    for (const file of [
      join("supabase", "migrations", "0001_phase1_schema.sql"),
      join("supabase", "seed.sql"),
    ]) {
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
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
