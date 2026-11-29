// One-time setup: gives the Cloudflare Worker its own limited database login.
// - Generates a random password in memory (never printed, never written to disk).
// - Writes only the SCRAM hash to db-login.hash (the database stores hashes, not passwords).
// - Waits until the login is created/updated in Supabase (db-login.ready appears) and tests it.
// - Creates Cloudflare Hyperdrive (the Worker's database connector) with it, and also saves
//   the address as the DATABASE_URL secret (fallback).
// Hyperdrive is needed because Workers verify TLS certificates and Supabase's pooler
// uses Supabase's own certificate authority.

import { spawn } from "node:child_process";
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import postgres from "postgres";

const ROLE = "qrprint_platform";
const PROJECT = "grtkqcgobxqtfifhvhwm";
const HOST = "aws-0-ap-south-1.pooler.supabase.com";
const HYPERDRIVE_NAME = "qr-print-db";
const HASH_FILE = "db-login.hash";
const READY_FILE = "db-login.ready";

export function scramVerifier(password, salt = randomBytes(16), iterations = 4096) {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs a wrangler command; returns { code, out } with the password blanked out. */
function wrangler(args, password, input) {
  return new Promise((resolve) => {
    const p = spawn(`npx wrangler ${args}`, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    p.stdin.end(input || "");
    p.on("close", (code) => resolve({ code, out: out.replaceAll(password, "***") }));
  });
}

async function testLogin(url, password) {
  for (let attempt = 1; attempt <= 6; attempt++) {           // the pooler can take a moment to see a change
    const sql = postgres(url, { prepare: false, max: 1, connect_timeout: 15, ssl: "require" });
    try {
      const [r] = await sql`select current_user as u, (select count(*) from shops)::int as shops`;
      console.log(`login works: user=${r.u}, can read shops table (${r.shops} rows)`);
      return "";
    } catch (e) {
      const msg = String(e.message || e).replaceAll(password, "***");
      console.log(`attempt ${attempt}: ${msg}`);
      if (attempt === 6) return msg;
      await sleep(5000);
    } finally {
      await sql.end({ timeout: 2 }).catch(() => {});
    }
  }
}

async function main() {
  const password = randomBytes(24).toString("hex");          // letters and numbers only
  const user = `${ROLE}.${PROJECT}`;
  const transactionUrl = `postgresql://${user}:${password}@${HOST}:6543/postgres`;
  const sessionUrl = `postgresql://${user}:${password}@${HOST}:5432/postgres`;   // Hyperdrive pools itself
  rmSync(READY_FILE, { force: true });
  writeFileSync(HASH_FILE, scramVerifier(password));
  console.log(`hash written to ${HASH_FILE}; waiting for ${READY_FILE} ...`);

  for (let i = 0; i < 900 && !existsSync(READY_FILE); i++) await sleep(1000);
  rmSync(HASH_FILE, { force: true });
  if (!existsSync(READY_FILE)) { console.log("timed out waiting"); process.exitCode = 1; return; }
  rmSync(READY_FILE, { force: true });

  if (await testLogin(sessionUrl, password)) { console.log("NOT saved to Cloudflare."); process.exitCode = 1; return; }

  // Hyperdrive: update the existing one, or create it.
  const list = await wrangler("hyperdrive list", password);
  const existing = (list.out.match(new RegExp(`([0-9a-f]{32})\\s*[│|]\\s*${HYPERDRIVE_NAME}\\b`)) || [])[1];
  const hd = existing
    ? await wrangler(`hyperdrive update ${existing} --origin-host=${HOST} --origin-port=5432 --database=postgres --origin-user=${user} --origin-password=${password}`, password)
    : await wrangler(`hyperdrive create ${HYPERDRIVE_NAME} --connection-string="${sessionUrl}" --sslmode=require --caching-disabled`, password);
  const id = existing || (hd.out.match(/"?id"?\s*[:=]\s*"([0-9a-f]{32})"/) || [])[1];
  if (hd.code !== 0 || !id) {
    console.log("Hyperdrive setup failed:\n" + hd.out.split("\n").filter((l) => l.trim()).slice(-12).join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log(`hyperdrive ready: id=${id}`);

  const sec = await wrangler("secret put DATABASE_URL", password, transactionUrl);
  console.log(sec.code === 0 ? "saved DATABASE_URL to Cloudflare" : "DATABASE_URL save failed (Hyperdrive still works)");
}

if (process.argv[1] && process.argv[1].endsWith("setup-db-login.js")) main();
