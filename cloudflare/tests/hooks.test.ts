/**
 * hooks lane — credential containment tests for cloudflare/cal-handlers.ts.
 * Run: bun test cloudflare/tests/hooks.test.ts
 * In-memory dummy fixtures only (bun:sqlite :memory: faking the D1 surface).
 * Two fake owners: A = OAuth-linked (nl_cal_connections row), B = manual/unmigrated.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { handleCalRoutes, type CalEnv } from "../cal-handlers";

const ORIGIN = "https://cal.test";
const LEGACY_SHARED_SECRET = "legacy-shared-secret";
const OWNER_A_SECRET = "per-owner-secret-a";
const OWNER_C_SECRET = "per-owner-secret-c";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      email TEXT NOT NULL, created_at TEXT NOT NULL,
      slug TEXT, cal_booking_url TEXT, cal_username TEXT, cal_event_slug TEXT,
      cal_webhook_secret TEXT, display_name TEXT, updated_at TEXT
    );
    CREATE TABLE nl_cal_connections (
      user_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE, vault TEXT NOT NULL,
      webhook_secret TEXT NOT NULL, webhook_id TEXT NOT NULL,
      connected_at TEXT NOT NULL, expires_at INTEGER, scope TEXT,
      refresh_lock INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY, user_token TEXT NOT NULL, cal_uid TEXT NOT NULL,
      cal_booking_id INTEGER, status TEXT NOT NULL, title TEXT,
      start_time TEXT NOT NULL, end_time TEXT, attendee_name TEXT,
      attendee_email TEXT, attendee_phone TEXT, location TEXT,
      price_cents INTEGER, currency TEXT, payload_json TEXT NOT NULL,
      journal_linked_at TEXT, dismissed_at TEXT, created_at TEXT, updated_at TEXT,
      UNIQUE(user_token, cal_uid)
    );
  `);
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO users (id, token, name, email, created_at, slug, cal_booking_url, cal_username)
     VALUES ('user-a','token-a','A','a@t.test',?,'acalname','https://cal.com/acalname','acalname')`,
    [now],
  );
  db.run(
    `INSERT INTO users (id, token, name, email, created_at, slug, cal_booking_url, cal_username)
     VALUES ('user-b','token-b','B','b@t.test',?,'bcalname','https://cal.com/bcalname','bcalname')`,
    [now],
  );
  db.run(
    `INSERT INTO users (id, token, name, email, created_at, slug, cal_booking_url, cal_username)
     VALUES ('user-c','token-c','C','c@t.test',?,'ccalname','https://cal.com/ccalname','ccalname')`,
    [now],
  );
  db.run(
    `INSERT INTO nl_cal_connections (user_id, provider_id, username, vault, webhook_secret, webhook_id, connected_at)
     VALUES ('user-a','provider-a','acalname','VAULT_BLOB_A',?,'webhook-a',?)`,
    [OWNER_A_SECRET, now],
  );
  // user-c: migrated row whose stored username does NOT match the user's Cal username
  db.run(
    `INSERT INTO nl_cal_connections (user_id, provider_id, username, vault, webhook_secret, webhook_id, connected_at)
     VALUES ('user-c','provider-c','stale-name','VAULT_BLOB_C',?,'webhook-c',?)`,
    [OWNER_C_SECRET, now],
  );
  // user-b: deliberately NO nl_cal_connections row (unmigrated manual user)
  return db;
}

/** Minimal D1 adapter over bun:sqlite (covers the query surface cal-handlers uses). */
function fakeD1(db: Database): CalEnv["CAL_DB"] {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      return {
        bind(...params: unknown[]) {
          return {
            first: async <T>() => (stmt.get(...(params as never[])) as T) ?? null,
            all: async <T>() => ({ results: stmt.all(...(params as never[])) as T[] }),
            run: async () => ({
              meta: { changes: stmt.run(...(params as never[])).changes },
            }),
          };
        },
      };
    },
  } as unknown as CalEnv["CAL_DB"];
}

function makeEnv(db: Database, legacyFlag?: string): CalEnv {
  const env: CalEnv = {
    CAL_DB: fakeD1(db),
    CAL_WEBHOOK_SECRET: LEGACY_SHARED_SECRET,
    CAL_ENABLED: "1",
  };
  if (legacyFlag !== undefined) {
    env.CAL_LEGACY_WEBHOOK_ENABLED = legacyFlag;
  }
  return env;
}

function get(path: string, token?: string): Request {
  const headers: Record<string, string> = {};
  if (token) headers["x-notary-token"] = token;
  return new Request(`${ORIGIN}${path}`, { headers });
}

async function patchReq(
  path: string,
  token: string,
  body: Record<string, unknown>,
): Promise<Request> {
  return new Request(`${ORIGIN}${path}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-notary-token": token,
    },
    body: JSON.stringify(body),
  });
}

async function sign(body: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function webhookReq(
  path: string,
  rawBody: string,
  secret?: string,
): Promise<Request> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (secret) headers["x-cal-signature-256"] = await sign(rawBody, secret);
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    body: rawBody,
  });
}

async function jsonBody(res: Response): Promise<any> {
  return await res.json();
}

function bookingBody(username: string, uid = "uid-1"): string {
  return JSON.stringify({
    triggerEvent: "BOOKING_CREATED",
    payload: {
      uid,
      status: "ACCEPTED",
      organizer: { username },
      attendees: [
        { name: "Pat Q", email: "pat@t.test", phoneNumber: "5551234" },
      ],
      startTime: "2026-12-21T10:00:00.000Z",
      endTime: "2026-12-21T11:00:00.000Z",
      title: "Notary signing",
    },
  });
}

describe("hooks lane: credential containment", () => {
  let db: Database;
  let env: CalEnv;

  beforeEach(() => {
    db = makeDb();
    env = makeEnv(db);
  });

  test("GET /api/cal/platform: 200, webhookSecret null, no-store, no secret material", async () => {
    const res = await handleCalRoutes(
      get("/api/cal/platform"),
      new URL(`${ORIGIN}/api/cal/platform`),
      env,
    );
    expect(res!.status).toBe(200);
    const body = await jsonBody(res!);
    expect(body.webhookSecret).toBeNull();
    expect(res!.headers.get("cache-control")).toBe("no-store");
    const text = JSON.stringify(body);
    expect(text).not.toContain(LEGACY_SHARED_SECRET);
    expect(text).not.toContain("secret for every");
  });

  test("GET /api/me/cal: no credential echo, no-store, settings fields kept", async () => {
    const res = await handleCalRoutes(
      get("/api/me/cal", "token-a"),
      new URL(`${ORIGIN}/api/me/cal`),
      env,
    );
    expect(res!.status).toBe(200);
    const body = await jsonBody(res!);
    expect(body.platformWebhookSecret).toBeUndefined();
    expect(body.calUsername).toBe("acalname");
    expect(body.calBookingUrl).toBe("https://cal.com/acalname");
    expect(body.linked).toBe(true);
    expect(res!.headers.get("cache-control")).toBe("no-store");
    const text = JSON.stringify(body);
    expect(text).not.toContain(OWNER_A_SECRET);
    expect(text).not.toContain(LEGACY_SHARED_SECRET);
    expect(text).not.toContain("shared secret");
  });

  test("PATCH /api/me/cal blocks manual username overwrite on OAuth-linked owner", async () => {
    const res = await handleCalRoutes(
      await patchReq("/api/me/cal", "token-a", {
        calBookingUrl: "https://cal.com/othername",
      }),
      new URL(`${ORIGIN}/api/me/cal`),
      env,
    );
    expect(res!.status).toBe(409);
    // Nothing changed
    const row = db
      .query(`SELECT cal_username FROM users WHERE token = 'token-a'`)
      .get() as { cal_username: string };
    expect(row.cal_username).toBe("acalname");
  });

  test("PATCH /api/me/cal: manual owner can still link Cal username, no secret in response", async () => {
    const res = await handleCalRoutes(
      await patchReq("/api/me/cal", "token-b", {
        calBookingUrl: "https://cal.com/bcalname/30min",
      }),
      new URL(`${ORIGIN}/api/me/cal`),
      env,
    );
    expect(res!.status).toBe(200);
    const body = await jsonBody(res!);
    expect(body.calUsername).toBe("bcalname");
    expect(body.platformWebhookSecret).toBeUndefined();
    const text = JSON.stringify(body);
    expect(text).not.toContain(LEGACY_SHARED_SECRET);
    expect(res!.headers.get("cache-control")).toBe("no-store");
  });

  test("shared webhook accepts per-owner signature for connected owner", async () => {
    const legacyEnv = makeEnv(db, "1");
    const raw = bookingBody("acalname", "uid-a1");
    const res = await handleCalRoutes(
      await webhookReq("/api/cal/webhook", raw, OWNER_A_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook`),
      legacyEnv,
    );
    expect(res!.status).toBe(200);
    const body = await jsonBody(res!);
    expect(body.created).toBe(true);
    expect(body.routedTo).toBe("acalname");
    const row = db
      .query(`SELECT user_token FROM bookings WHERE cal_uid = 'uid-a1'`)
      .get() as { user_token: string };
    expect(row.user_token).toBe("token-a");
  });

  test("shared webhook rejects legacy shared secret for migrated owner, even with legacy flag", async () => {
    const legacyEnv = makeEnv(db, "1");
    const raw = bookingBody("acalname", "uid-a2");
    const res = await handleCalRoutes(
      await webhookReq("/api/cal/webhook", raw, LEGACY_SHARED_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook`),
      legacyEnv,
    );
    expect(res!.status).toBe(401);
    const row = db
      .query(`SELECT id FROM bookings WHERE cal_uid = 'uid-a2'`)
      .get();
    expect(row).toBeNull();
  });

  test("shared webhook for unmigrated manual owner: legacy secret only with CAL_LEGACY_WEBHOOK_ENABLED='1'", async () => {
    const on = makeEnv(db, "1");
    const resOn = await handleCalRoutes(
      await webhookReq("/api/cal/webhook", bookingBody("bcalname", "uid-b1"), LEGACY_SHARED_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook`),
      on,
    );
    expect(resOn!.status).toBe(200);

    const off = makeEnv(db);
    const resOff = await handleCalRoutes(
      await webhookReq("/api/cal/webhook", bookingBody("bcalname", "uid-b2"), LEGACY_SHARED_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook`),
      off,
    );
    expect(resOff!.status).toBe(401);
    const row = db
      .query(`SELECT id FROM bookings WHERE cal_uid = 'uid-b2'`)
      .get();
    expect(row).toBeNull();
  });

  test("shared webhook rejects mismatched per-owner username (spoofed routing) even with legacy flag", async () => {
    const legacyEnv = makeEnv(db, "1");
    const raw = bookingBody("ccalname", "uid-c1");
    const res = await handleCalRoutes(
      await webhookReq("/api/cal/webhook", raw, OWNER_C_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook`),
      legacyEnv,
    );
    expect(res!.status).toBe(401);
    const row = db
      .query(`SELECT id FROM bookings WHERE cal_uid = 'uid-c1'`)
      .get();
    expect(row).toBeNull();
  });

  test("ping-like payload stays 200 without signature", async () => {
    const res = await handleCalRoutes(
      await webhookReq("/api/cal/webhook", JSON.stringify({ triggerEvent: "PING" })),
      new URL(`${ORIGIN}/api/cal/webhook`),
      env,
    );
    expect(res!.status).toBe(200);
    const body = await jsonBody(res!);
    expect(body.ping).toBe(true);
  });

  test("legacy token route: migrated owner never falls back to shared secret", async () => {
    const legacyEnv = makeEnv(db, "1");
    const raw = bookingBody("acalname", "uid-a3");
    const rejected = await handleCalRoutes(
      await webhookReq("/api/cal/webhook/token-a", raw, LEGACY_SHARED_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook/token-a`),
      legacyEnv,
    );
    expect(rejected!.status).toBe(401);

    const accepted = await handleCalRoutes(
      await webhookReq("/api/cal/webhook/token-a", bookingBody("acalname", "uid-a4"), OWNER_A_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook/token-a`),
      legacyEnv,
    );
    expect(accepted!.status).toBe(200);
    const row = db
      .query(`SELECT user_token FROM bookings WHERE cal_uid = 'uid-a4'`)
      .get() as { user_token: string };
    expect(row.user_token).toBe("token-a");
  });

  test("legacy token route: unmigrated owner allowed only with CAL_LEGACY_WEBHOOK_ENABLED='1'", async () => {
    const on = makeEnv(db, "1");
    const ok = await handleCalRoutes(
      await webhookReq("/api/cal/webhook/token-b", bookingBody("bcalname", "uid-b3"), LEGACY_SHARED_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook/token-b`),
      on,
    );
    expect(ok!.status).toBe(200);

    const off = makeEnv(db);
    const denied = await handleCalRoutes(
      await webhookReq("/api/cal/webhook/token-b", bookingBody("bcalname", "uid-b4"), LEGACY_SHARED_SECRET),
      new URL(`${ORIGIN}/api/cal/webhook/token-b`),
      off,
    );
    expect(denied!.status).toBe(401);
    const row = db
      .query(`SELECT id FROM bookings WHERE cal_uid = 'uid-b4'`)
      .get();
    expect(row).toBeNull();
  });
});
