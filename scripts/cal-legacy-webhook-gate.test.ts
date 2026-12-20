/**
 * CAL_LEGACY_WEBHOOK_ENABLED gate tests for server/cal-routes.ts (bun test).
 *
 * In-memory fixtures only: :memory: SQLite DB, process.env save/restore.
 * When the flag is not exactly "1", POST /api/cal/webhook and
 * POST /api/cal/webhook/:token must refuse with 503 JSON — the shared
 * platform-secret verification must never run ungated.
 */
import { describe, expect, test, afterAll, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { handleCalRoutes, migrateCalSchema } from "../server/cal-routes";

const TOKEN = "g".repeat(64);
const PLATFORM_SECRET = "legacy-gate-platform-secret";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      token TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  migrateCalSchema(db);
  db.run(`INSERT INTO users (id, token, name, email) VALUES (?, ?, ?, ?)`, [
    "id-a",
    TOKEN,
    "Notary A",
    "a@test.local",
  ]);
  return db;
}

const payload = {
  triggerEvent: "BOOKING_CREATED",
  payload: {
    uid: "cal-uid-gate-1",
    status: "ACCEPTED",
    title: "Mobile Notary",
    startTime: "2030-02-01T15:00:00.000Z",
    endTime: "2030-02-01T15:30:00.000Z",
    organizer: { username: "gateuser", name: "Gate Notary" },
    attendees: [{ name: "Client One", email: "c@example.com" }],
  },
};
const raw = JSON.stringify(payload);

function webhookRequest(path: string): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-cal-signature-256": createHmac("sha256", PLATFORM_SECRET).update(raw).digest("hex"),
    },
    body: raw,
  });
}

async function run(db: Database, path: string): Promise<Response> {
  const req = webhookRequest(path);
  return (await handleCalRoutes(req, new URL(req.url), db))!;
}

const envKeys = ["CAL_LEGACY_WEBHOOK_ENABLED", "CAL_WEBHOOK_SECRET", "JOURNAL_DIR"] as const;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const k of envKeys) saved[k] = process.env[k];
  process.env.CAL_WEBHOOK_SECRET = PLATFORM_SECRET;
  process.env.JOURNAL_DIR = ".tmp-legacy-gate-test-journal";
});

afterAll(() => {
  for (const k of envKeys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("CAL_LEGACY_WEBHOOK_ENABLED gate (Zo Bun host)", () => {
  test("flag unset: shared webhook and legacy per-token webhook both 503 JSON", async () => {
    delete process.env.CAL_LEGACY_WEBHOOK_ENABLED;
    const db = makeDb();
    for (const path of ["/api/cal/webhook", `/api/cal/webhook/${TOKEN}`]) {
      const res = await run(db, path);
      expect(res.status, path).toBe(503);
      expect(res.headers.get("content-type"), path).toContain("application/json");
      const body = (await res.json()) as { error?: string };
      expect(body.error, path).toBeDefined();
    }
  });

  test("flag values other than exact '1' also refuse", async () => {
    const db = makeDb();
    for (const v of ["0", "true", "1 ", "", "2"]) {
      process.env.CAL_LEGACY_WEBHOOK_ENABLED = v;
      const res = await run(db, "/api/cal/webhook");
      expect(res.status, `flag=${JSON.stringify(v)}`).toBe(503);
    }
  });

  test("flag '1': shared webhook runs platform-secret verification (200 on valid signature)", async () => {
    process.env.CAL_LEGACY_WEBHOOK_ENABLED = "1";
    const db = makeDb();
    db.run(`UPDATE users SET cal_username = ?, cal_booking_url = ? WHERE token = ?`, [
      "gateuser",
      "https://cal.com/gateuser",
      TOKEN,
    ]);
    const res = await run(db, "/api/cal/webhook");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok?: boolean; routedTo?: string };
    expect(body.ok).toBe(true);
    expect(body.routedTo).toBe("gateuser");
  });

  test("flag '1': legacy per-token webhook runs (401 on bad signature, 200 on valid)", async () => {
    process.env.CAL_LEGACY_WEBHOOK_ENABLED = "1";
    const db = makeDb();
    const badSig = new Request(`http://localhost/api/cal/webhook/${TOKEN}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-cal-signature-256": createHmac("sha256", "wrong-secret").update(raw).digest("hex"),
      },
      body: raw,
    });
    expect((await handleCalRoutes(badSig, new URL(badSig.url), db))!.status).toBe(401);

    db.run(`UPDATE users SET cal_webhook_secret = ? WHERE token = ?`, [PLATFORM_SECRET, TOKEN]);
    const good = await run(db, `/api/cal/webhook/${TOKEN}`);
    expect(good.status).toBe(200);
    expect(((await good.json()) as { ok?: boolean }).ok).toBe(true);
  });
});
