import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleCalOAuthRoutes, type OAuthEnv } from "../cal-oauth";

const SCHEMA_DIR = join(import.meta.dir, "..");
const ORIGIN = "https://cal.example.test";
const REDIRECT_URI = `${ORIGIN}/api/cal/oauth/callback`;
const KEY_HEX = "ab".repeat(32);
const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);

class D1Wrapper {
  constructor(private readonly sqlite: Database) {}
  prepare(sql: string) {
    const stmt = this.sqlite.prepare(sql);
    const make = (args: unknown[]) => ({
      bind: (...next: unknown[]) => make(next) as never,
      first: async <T = unknown>() => (stmt.get(...(args as never[])) as T) ?? null,
      all: async () => ({ results: stmt.all(...(args as never[])), success: true }),
      run: async () => {
        const info = stmt.run(...(args as never[]));
        return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
      },
      __args: args,
    });
    return make([]);
  }
}

function makeDb() {
  const sqlite = new Database(":memory:");
  sqlite.exec(readFileSync(join(SCHEMA_DIR, "d1-schema.sql"), "utf8"));
  sqlite.exec(readFileSync(join(SCHEMA_DIR, "d1-cal-recovery.sql"), "utf8"));
  sqlite.run(
    `INSERT INTO users (id, token, name, email, created_at) VALUES ('user_a', ?, 'Notary A', 'a@test.local', '2026-01-01T00:00:00Z')`,
    [TOKEN_A],
  );
  sqlite.run(
    `INSERT INTO users (id, token, name, email, created_at) VALUES ('user_b', ?, 'Notary B', 'b@test.local', '2026-01-01T00:00:00Z')`,
    [TOKEN_B],
  );
  return { sqlite, d1: new D1Wrapper(sqlite) as unknown as D1Database };
}

function makeEnv(d1: D1Database, overrides: Partial<OAuthEnv> = {}): OAuthEnv {
  return {
    CAL_DB: d1,
    CAL_OAUTH_ENABLED: "1",
    CAL_OAUTH_REDIRECT_URI: REDIRECT_URI,
    CAL_OAUTH_CLIENT_ID: "client-id-test",
    CAL_OAUTH_CLIENT_SECRET: "client-secret-test",
    CAL_TOKEN_ENCRYPTION_KEY: KEY_HEX,
    ...overrides,
  };
}

type FetchCall = { url: string; method: string; headers: Record<string, string>; body: string };
let fetchCalls: FetchCall[] = [];
let fetchHandler: (call: FetchCall) => Response | Promise<Response>;
const realFetch = globalThis.fetch;

function installFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  fetchCalls = [];
  fetchHandler = handler;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const hdrs: Record<string, string> = {};
    new Headers((init?.headers as HeadersInit | undefined) ?? (input instanceof Request ? input.headers : undefined)).forEach(
      (v, k) => {
        hdrs[k.toLowerCase()] = v;
      },
    );
    const call: FetchCall = {
      url: rawUrl,
      method: (init?.method || "GET").toUpperCase(),
      headers: hdrs,
      body: typeof init?.body === "string" ? init.body : "",
    };
    fetchCalls.push(call);
    return fetchHandler(call);
  }) as typeof fetch;
}

function defaultCalHandler(call: FetchCall): Response {
  if (call.url === "https://api.cal.com/v2/auth/oauth2/token") {
    const body = JSON.parse(call.body) as { grant_type: string };
    if (body.grant_type === "refresh_token") {
      return Response.json({
        data: { access_token: "refreshed-access", refresh_token: "refreshed-refresh", expires_in: 3600 },
      });
    }
    return Response.json({
      data: { access_token: "cal-access-secret", refresh_token: "cal-refresh-secret", expires_in: 3600, scope: "PROFILE_READ" },
    });
  }
  if (call.url.startsWith("https://api.cal.com/v2/me")) {
    return Response.json({ data: { id: 4242, username: "alice-cal", name: "Alice Notary" } });
  }
  if (call.url === "https://api.cal.com/v2/webhooks" && call.method === "GET") {
    return Response.json({ data: [] });
  }
  if (call.url === "https://api.cal.com/v2/webhooks" && call.method === "POST") {
    return Response.json({ data: { id: 777 } });
  }
  if (call.url.startsWith("https://api.cal.com/v2/webhooks/") && call.method === "DELETE") {
    return Response.json({ ok: true });
  }
  return new Response(JSON.stringify({ message: "unexpected fetch " + call.method + " " + call.url }), { status: 500 });
}

function call(
  path: string,
  opts: { method?: string; token?: string; headers?: Record<string, string>; body?: string; base?: string } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.token) headers["X-Notary-Token"] = opts.token;
  if (opts.body) headers["Content-Type"] = "application/json";
  const request = new Request(`${opts.base || ORIGIN}${path}`, {
    method: opts.method || "GET",
    headers,
    body: opts.body,
  });
  return { request, url: new URL(request.url) };
}

// Browser-like session: carry the OAuth nonce cookie set by /start to /callback.
let sessionNonceCookie = "";

async function route(
  env: OAuthEnv,
  path: string,
  opts: { method?: string; token?: string; headers?: Record<string, string>; body?: string; base?: string } = {},
) {
  const target = new URL(`${opts.base || ORIGIN}${path}`);
  const headers = { ...(opts.headers || {}) };
  if (target.pathname === "/api/cal/oauth/callback" && !headers.Cookie && sessionNonceCookie) {
    headers.Cookie = sessionNonceCookie;
  }
  const { request, url } = call(path, { ...opts, headers });
  const res = await handleCalOAuthRoutes(request, url, env);
  if (!res) throw new Error(`route returned null for ${path}`);
  if (url.pathname === "/api/cal/oauth/start") {
    const setCookie = res.headers.get("set-cookie") || "";
    const m = /(?:^|[,\s])nl_oauth_nonce=([^;]+)/.exec(setCookie);
    if (m) sessionNonceCookie = `nl_oauth_nonce=${m[1]}`;
  }
  return res;
}

async function startAndGetState(env: OAuthEnv, token = TOKEN_A, returnTarget = "web") {
  const res = await route(env, `/api/cal/oauth/start?return=${returnTarget}`, { token });
  const body = (await res.json()) as { authorizeUrl: string };
  const state = new URL(body.authorizeUrl).searchParams.get("state") || "";
  return { state, authorizeUrl: body.authorizeUrl };
}

function callbackLocation(res: Response): URL {
  expect(res.status).toBe(302);
  const loc = res.headers.get("location");
  expect(loc).toBeTruthy();
  return new URL(loc!);
}

beforeEach(() => {
  sessionNonceCookie = "";
  installFetch(defaultCalHandler);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("status, auth, config and origin", () => {
  test("non-oauth paths return null", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const { request, url } = call("/api/cal/webhook");
    expect(await handleCalOAuthRoutes(request, url, env)).toBeNull();
  });

  test("status requires X-Notary-Token (no query key, no Authorization-only)", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const noAuth = await route(env, "/api/cal/oauth/status");
    expect(noAuth.status).toBe(401);
    expect((await noAuth.json()).error).toBeDefined();

    const qKey = await route(env, `/api/cal/oauth/status?key=${TOKEN_A}`);
    expect(qKey.status).toBe(401);

    const bearerOnly = await route(env, "/api/cal/oauth/status", {
      headers: { Authorization: `Bearer ${TOKEN_A}` },
    });
    expect(bearerOnly.status).toBe(401);

    const badToken = await route(env, "/api/cal/oauth/status", { token: "nope" });
    expect(badToken.status).toBe(401);
  });

  test("strict request origin enforced", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const res = await route(env, "/api/cal/oauth/status", { token: TOKEN_A, base: "https://evil.example" });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("invalid_origin");

    const crossOriginHeader = await route(env, "/api/cal/oauth/status", {
      token: TOKEN_A,
      headers: { Origin: "https://evil.example" },
    });
    expect(crossOriginHeader.status).toBe(403);
  });

  test("Cal.com redirect origin is accepted on the callback (top-level navigation)", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);

    // Cal.com's redirect sends its own Origin; the callback must reach the
    // handler (invalid state -> settings error redirect), never the 403 gate.
    const calOrigin = await route(env, "/api/cal/oauth/callback?state=deadbeef&code=x", {
      headers: { Origin: "https://app.cal.com" },
    });
    expect(calOrigin.status).toBe(302);
    expect(calOrigin.headers.get("location") || "").toContain("/settings");

    // No Origin header at all (some browsers on top-level GET navigations).
    const noOrigin = await route(env, "/api/cal/oauth/callback?state=deadbeef&code=x", {});
    expect(noOrigin.status).toBe(302);

    // The gate still protects every other OAuth route from foreign origins.
    const stillBlocked = await route(env, "/api/cal/oauth/status", {
      token: TOKEN_A,
      headers: { Origin: "https://app.cal.com" },
    });
    expect(stillBlocked.status).toBe(403);
  });

  test("native WebView origins are allowed (Android + iOS)", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    for (const nativeOrigin of ["https://app.notarylog.native", "capacitor://app.notarylog.native"]) {
      const res = await route(env, "/api/cal/oauth/status", {
        token: TOKEN_A,
        headers: { Origin: nativeOrigin },
      });
      expect(res.status).toBe(200);
    }
  });

  test("extra allowed origins env var is honored and unknown origins stay blocked", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1, { CAL_OAUTH_ALLOWED_ORIGINS: "https://custom.example" });
    const allowed = await route(env, "/api/cal/oauth/status", {
      token: TOKEN_A,
      headers: { Origin: "https://custom.example" },
    });
    expect(allowed.status).toBe(200);
    const blocked = await route(env, "/api/cal/oauth/status", {
      token: TOKEN_A,
      headers: { Origin: "https://other.example" },
    });
    expect(blocked.status).toBe(403);
  });

  test("disabled oauth: status is authenticated JSON, start is typed 503", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1, { CAL_OAUTH_ENABLED: undefined });
    const status = await route(env, "/api/cal/oauth/status", { token: TOKEN_A });
    expect(status.status).toBe(200);
    const body = await status.json();
    expect(body.enabled).toBe(false);
    expect(body.oauthConfigured).toBe(false);
    expect(body.connected).toBe(false);

    const start = await route(env, "/api/cal/oauth/start", { token: TOKEN_A });
    expect(start.status).toBe(503);
    const startBody = await start.json();
    expect(startBody.code).toBe("oauth_disabled");
    expect(fetchCalls.length).toBe(0);
  });

  test("only exact '1' enables oauth", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1, { CAL_OAUTH_ENABLED: "true" });
    const start = await route(env, "/api/cal/oauth/start", { token: TOKEN_A });
    expect(start.status).toBe(503);
  });

  test("missing/invalid config yields typed 503 and no config defaults", async () => {
    const { d1 } = makeDb();
    for (const overrides of [
      { CAL_TOKEN_ENCRYPTION_KEY: undefined },
      { CAL_TOKEN_ENCRYPTION_KEY: "short" },
      { CAL_OAUTH_CLIENT_ID: undefined },
      { CAL_OAUTH_CLIENT_SECRET: undefined },
      { CAL_OAUTH_REDIRECT_URI: undefined },
      { CAL_OAUTH_REDIRECT_URI: "http://cal.example.test/api/cal/oauth/callback" },
      { CAL_OAUTH_REDIRECT_URI: "https://cal.example.test/not-the-callback" },
    ] as Array<Partial<OAuthEnv>>) {
      const env = makeEnv(d1, overrides);
      const start = await route(env, "/api/cal/oauth/start", { token: TOKEN_A });
      expect(start.status).toBe(503);
      const body = await start.json();
      expect(body.code).toBe("oauth_not_configured");
    }
  });

  test("method errors and OPTIONS", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const badMethod = await route(env, "/api/cal/oauth/status", { method: "POST", token: TOKEN_A });
    expect(badMethod.status).toBe(405);
    const unknown = await route(env, "/api/cal/oauth/nope", { token: TOKEN_A });
    expect(unknown.status).toBe(404);
    const options = await route(env, "/api/cal/oauth/status", { method: "OPTIONS" });
    expect(options.status).toBe(204);
  });
});

describe("start + callback", () => {
  test("start creates opaque single-use state with integer epoch ms expiry", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const before = Date.now();
    const { state, authorizeUrl } = await startAndGetState(env);
    const u = new URL(authorizeUrl);
    expect(`${u.origin}${u.pathname}`).toBe("https://app.cal.com/auth/oauth2/authorize");
    expect(u.searchParams.get("client_id")).toBe("client-id-test");
    expect(u.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(u.searchParams.get("scope")).toContain("BOOKING_READ");
    expect(state.length).toBeGreaterThan(20);
    expect(state).not.toContain(TOKEN_A);

    const row = sqlite.query("SELECT user_id, origin, expires_at FROM nl_cal_states WHERE state = ?").get(state) as {
      user_id: string;
      origin: string;
      expires_at: number;
    };
    expect(row.user_id).toBe("user_a");
    expect(row.origin).toBe(ORIGIN);
    expect(Number.isInteger(row.expires_at)).toBe(true);
    expect(row.expires_at).toBeGreaterThan(before);
    expect(row.expires_at).toBeLessThanOrEqual(Date.now() + 11 * 60_000);
  });

  test("callback exchanges code server-side, provisions per-owner webhook, updates only own user, single-use", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1, { CAL_WEBHOOK_SECRET: "legacy-shared-secret" } as Partial<OAuthEnv>);
    const { state } = await startAndGetState(env);

    const cb = await route(env, `/api/cal/oauth/callback?code=auth-code-1&state=${encodeURIComponent(state)}`);
    const loc = callbackLocation(cb);
    expect(loc.origin).toBe(ORIGIN);
    expect(loc.pathname).toBe("/settings");
    expect(loc.searchParams.get("cal")).toBe("connected");
    expect(cb.headers.get("location")).not.toContain("auth-code-1");
    expect(cb.headers.get("location")).not.toContain("client-secret-test");
    expect(cb.headers.get("location")).not.toContain("cal-access-secret");
    expect(cb.headers.get("location")).not.toContain("cal-refresh-secret");

    const tokenCall = fetchCalls.find((c) => c.url === "https://api.cal.com/v2/auth/oauth2/token")!;
    expect(tokenCall).toBeTruthy();
    const sent = JSON.parse(tokenCall.body);
    expect(sent.grant_type).toBe("authorization_code");
    expect(sent.client_secret).toBe("client-secret-test");
    expect(sent.redirect_uri).toBe(REDIRECT_URI);

    const meCall = fetchCalls.find((c) => c.url.startsWith("https://api.cal.com/v2/me"))!;
    expect(meCall.headers.authorization).toBe("Bearer cal-access-secret");
    expect(meCall.headers["cal-api-version"]).toBe("2024-08-13");

    const hookPost = fetchCalls.find((c) => c.url === "https://api.cal.com/v2/webhooks" && c.method === "POST")!;
    expect(hookPost).toBeTruthy();
    const hookBody = JSON.parse(hookPost.body);
    expect(hookBody.subscriberUrl).toBe(`${ORIGIN}/api/cal/webhook`);
    expect(hookBody.secret).toBeTruthy();
    expect(hookBody.secret).not.toBe("legacy-shared-secret");

    const conn = sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id = ?").get("user_a") as Record<string, unknown>;
    expect(conn.provider_id).toBe("4242");
    expect(conn.username).toBe("alice-cal");
    expect(conn.webhook_id).toBe("777");
    expect(conn.webhook_secret).toBe(hookBody.secret);
    expect(conn.vault).not.toContain("cal-access-secret");
    expect(conn.vault).not.toContain("cal-refresh-secret");
    expect(Number.isInteger(conn.expires_at)).toBe(true);
    expect(conn.refresh_lock).toBe(0);

    const userA = sqlite.query("SELECT slug, cal_username, cal_booking_url FROM users WHERE id = 'user_a'").get() as {
      slug: string;
      cal_username: string;
      cal_booking_url: string;
    };
    expect(userA.slug).toBe("alice-cal");
    expect(userA.cal_username).toBe("alice-cal");
    expect(userA.cal_booking_url).toBe("https://cal.com/alice-cal");
    const userB = sqlite.query("SELECT slug, cal_username, cal_booking_url FROM users WHERE id = 'user_b'").get() as Record<string, unknown>;
    expect(userB.slug).toBeNull();

    const stateRow = sqlite.query("SELECT COUNT(*) AS n FROM nl_cal_states WHERE state = ?").get(state) as { n: number };
    expect(stateRow.n).toBe(0);

    const tokenCallsBefore = fetchCalls.filter((c) => c.url.endsWith("/oauth2/token")).length;
    const replay = await route(env, `/api/cal/oauth/callback?code=auth-code-1&state=${encodeURIComponent(state)}`);
    const replayLoc = callbackLocation(replay);
    expect(replayLoc.searchParams.get("cal")).toBe("oauth_error");
    expect(fetchCalls.filter((c) => c.url.endsWith("/oauth2/token")).length).toBe(tokenCallsBefore);
  });

  test("callback provider error and invalid state produce clean redirect failures", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env);
    const errCb = await route(env, `/api/cal/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`);
    const errLoc = callbackLocation(errCb);
    expect(errLoc.pathname).toBe("/settings");
    expect(errLoc.searchParams.get("cal")).toBe("oauth_error");
    expect(fetchCalls.length).toBe(0);

    const bad = await route(env, "/api/cal/oauth/callback?code=x&state=not-a-real-state");
    const badLoc = callbackLocation(bad);
    expect(badLoc.pathname).toBe("/settings");
    expect(badLoc.searchParams.get("cal")).toBe("oauth_error");
    expect(fetchCalls.length).toBe(0);
  });

  test("native return choice goes to fixed app link with no credentials and never claims success", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env, TOKEN_A, "native");
    const cb = await route(env, `/api/cal/oauth/callback?code=code-n&state=${encodeURIComponent(state)}`);
    const loc = callbackLocation(cb);
    expect(loc.protocol).toBe("notarylog:");
    expect(cb.headers.get("location")).not.toContain("code-n");
    expect(cb.headers.get("location")).not.toContain("cal-access-secret");
    expect(loc.searchParams.get("success")).toBeNull();
    const status = await route(env, "/api/cal/oauth/status", { token: TOKEN_A });
    const body = await status.json();
    expect(body.connected).toBe(true);
  });

  test("OAuth proves ownership: same Cal profile reconnecting on a new token RECLAIMS it from the stale account", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    // A (old device token) connects first.
    const first = await startAndGetState(env, TOKEN_A);
    await route(env, `/api/cal/oauth/callback?code=c1&state=${encodeURIComponent(first.state)}`);
    expect(sqlite.query("SELECT username FROM nl_cal_connections WHERE user_id='user_a'").get()).toBeTruthy();

    // B (same Cal person, new device/token) connects with the same Cal profile.
    installFetch(defaultCalHandler);
    const second = await startAndGetState(env, TOKEN_B);
    const cb = await route(env, `/api/cal/oauth/callback?code=c2&state=${encodeURIComponent(second.state)}`);
    const loc = callbackLocation(cb);
    expect(loc.searchParams.get("cal")).toBe("connected");

    const bConn = sqlite.query("SELECT username FROM nl_cal_connections WHERE user_id='user_b'").get() as { username: string };
    expect(bConn.username).toBe("alice-cal");
    expect(sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id='user_a'").get()).toBeNull();
    const userA = sqlite.query("SELECT cal_username, slug FROM users WHERE id='user_a'").get() as { cal_username: string | null; slug: string | null };
    expect(userA.cal_username).toBeNull();
    expect(userA.slug).toBeNull();
    const userB = sqlite.query("SELECT cal_username FROM users WHERE id='user_b'").get() as { cal_username: string };
    expect(userB.cal_username).toBe("alice-cal");
  });

  test("failed webhook provision does not update user profile fields or store connection", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env);
    installFetch((call) => {
      if (call.url === "https://api.cal.com/v2/webhooks" && call.method === "GET") return Response.json({ data: [] });
      if (call.url === "https://api.cal.com/v2/webhooks" && call.method === "POST") {
        return new Response(JSON.stringify({ message: "nope" }), { status: 500 });
      }
      return defaultCalHandler(call);
    });
    const cb = await route(env, `/api/cal/oauth/callback?code=cx&state=${encodeURIComponent(state)}`);
    const loc = callbackLocation(cb);
    expect(loc.searchParams.get("cal")).toBe("oauth_error");
    const userA = sqlite.query("SELECT slug, cal_username, cal_booking_url FROM users WHERE id='user_a'").get() as Record<
      string,
      unknown
    >;
    expect(userA.slug).toBeNull();
    expect(userA.cal_username).toBeNull();
    const conn = sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id='user_a'").get();
    expect(conn).toBeNull();
  });
});

describe("status after connect + secret hygiene", () => {
  test("status returns config/connection state with no bearer or secret material", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env);
    await route(env, `/api/cal/oauth/callback?code=c&state=${encodeURIComponent(state)}`);
    const res = await route(env, "/api/cal/oauth/status", { token: TOKEN_A });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.enabled).toBe(true);
    expect(body.oauthConfigured).toBe(true);
    expect(body.connected).toBe(true);
    expect(body.username).toBe("alice-cal");
    expect(body.calUserId).toBe("4242");
    expect(body.calBookingUrl).toBe("https://cal.com/alice-cal");
    expect(body.managedWebhookId).toBe("777");
    expect(body.redirectUri).toBe(REDIRECT_URI);
    expect(body.legacyWebhookEnabled).toBe(false);
    for (const forbidden of [
      "cal-access-secret",
      "cal-refresh-secret",
      "client-secret-test",
      "vault",
      "webhook_secret",
      "Bearer",
      KEY_HEX,
      TOKEN_A,
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe("sync + disconnect", () => {
  test("sync refreshes expired access token with lock coordination and is idempotent", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env);
    await route(env, `/api/cal/oauth/callback?code=c&state=${encodeURIComponent(state)}`);

    // Force expiry.
    sqlite.run("UPDATE nl_cal_connections SET expires_at = ? WHERE user_id = 'user_a'", [Date.now() - 1000]);
    installFetch(defaultCalHandler);
    const sync1 = await route(env, "/api/cal/oauth/sync", { method: "POST", token: TOKEN_A });
    expect(sync1.status).toBe(200);
    const syncBody = await sync1.json();
    expect(syncBody.ok).toBe(true);
    expect(syncBody.username).toBe("alice-cal");

    const refreshCall = fetchCalls.find((c) => {
      if (c.url !== "https://api.cal.com/v2/auth/oauth2/token") return false;
      return JSON.parse(c.body).grant_type === "refresh_token";
    });
    expect(refreshCall).toBeTruthy();
    expect(JSON.parse(refreshCall!.body).refresh_token).toBe("cal-refresh-secret");

    const conn = sqlite.query("SELECT expires_at, refresh_lock FROM nl_cal_connections WHERE user_id='user_a'").get() as {
      expires_at: number;
      refresh_lock: number;
    };
    expect(conn.expires_at).toBeGreaterThan(Date.now());
    expect(conn.refresh_lock).toBe(0);

    const postHooksBefore = fetchCalls.filter((c) => c.url === "https://api.cal.com/v2/webhooks" && c.method === "POST").length;
    const sync2 = await route(env, "/api/cal/oauth/sync", { method: "POST", token: TOKEN_A });
    expect(sync2.status).toBe(200);
    const postHooksAfter = fetchCalls.filter((c) => c.url === "https://api.cal.com/v2/webhooks" && c.method === "POST").length;
    expect(postHooksAfter).toBe(postHooksBefore);
  });

  test("sync reports busy when refresh lock held and clears connection on revoked refresh", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env);
    await route(env, `/api/cal/oauth/callback?code=c&state=${encodeURIComponent(state)}`);
    sqlite.run("UPDATE nl_cal_connections SET expires_at = ?, refresh_lock = ? WHERE user_id='user_a'", [
      Date.now() - 1000,
      Date.now(),
    ]);
    installFetch(defaultCalHandler);
    const busy = await route(env, "/api/cal/oauth/sync", { method: "POST", token: TOKEN_A });
    expect(busy.status).toBe(409);
    const busyBody = await busy.json();
    expect(busyBody.code).toBe("refresh_in_progress");

    sqlite.run("UPDATE nl_cal_connections SET refresh_lock = 0 WHERE user_id='user_a'");
    installFetch((call) => {
      if (call.url === "https://api.cal.com/v2/auth/oauth2/token") {
        return new Response(JSON.stringify({ error: "invalid_grant", message: "revoked" }), { status: 400 });
      }
      return defaultCalHandler(call);
    });
    const revoked = await route(env, "/api/cal/oauth/sync", { method: "POST", token: TOKEN_A });
    expect(revoked.status).toBe(409);
    const revokedBody = await revoked.json();
    expect(revokedBody.code).toBe("reconnect_required");
    const conn = sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id='user_a'").get();
    expect(conn).toBeNull();
  });

  test("sync without connection returns typed not_connected", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const res = await route(env, "/api/cal/oauth/sync", { method: "POST", token: TOKEN_A });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("not_connected");
  });

  test("disconnect touches only the caller's connection, reports provider cleanup, and is idempotent", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    for (const [token, code] of [
      [TOKEN_A, "c1"],
      [TOKEN_B, "c2"],
    ] as const) {
      installFetch((call) => {
        if (call.url.startsWith("https://api.cal.com/v2/me")) {
          return Response.json({ data: { id: token === TOKEN_A ? 1 : 2, username: token === TOKEN_A ? "alice-cal" : "bob-cal" } });
        }
        if (call.url === "https://api.cal.com/v2/webhooks" && call.method === "GET") return Response.json({ data: [] });
        return defaultCalHandler(call);
      });
      const { state } = await startAndGetState(env, token);
      await route(env, `/api/cal/oauth/callback?code=${code}&state=${encodeURIComponent(state)}`);
    }
    installFetch(defaultCalHandler);
    const res = await route(env, "/api/cal/oauth/disconnect", { method: "POST", token: TOKEN_A });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.connected).toBe(false);
    expect(body.cleanup.webhook).toBe("deleted");
    const deleteCall = fetchCalls.find((c) => c.method === "DELETE" && c.url.includes("/webhooks/"));
    expect(deleteCall).toBeTruthy();

    expect(sqlite.query("SELECT COUNT(*) AS n FROM nl_cal_connections WHERE user_id='user_a'").get()).toEqual({ n: 0 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM nl_cal_connections WHERE user_id='user_b'").get()).toEqual({ n: 1 });
    // Manual profile fields survive disconnect for fallback.
    const userA = sqlite.query("SELECT cal_username, cal_booking_url FROM users WHERE id='user_a'").get() as Record<string, unknown>;
    expect(userA.cal_username).toBe("alice-cal");

    installFetch(defaultCalHandler);
    const again = await route(env, "/api/cal/oauth/disconnect", { method: "POST", token: TOKEN_A });
    expect(again.status).toBe(200);
    const againBody = await again.json();
    expect(againBody.connected).toBe(false);
    expect(againBody.cleanup.webhook).toBe("not_connected");

    // Provider cleanup failure still detaches locally and reports failed.
    const delA = await route(env, "/api/cal/oauth/disconnect", { method: "POST", token: TOKEN_B });
    expect(delA.status).toBe(200);
  });

  test("disconnect reports failed cleanup when provider errors", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env);
    await route(env, `/api/cal/oauth/callback?code=c&state=${encodeURIComponent(state)}`);
    installFetch((call) => {
      if (call.method === "DELETE") return new Response("boom", { status: 500 });
      return defaultCalHandler(call);
    });
    const res = await route(env, "/api/cal/oauth/disconnect", { method: "POST", token: TOKEN_A });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connected).toBe(false);
    expect(body.cleanup.webhook).toBe("failed");
  });
});

describe("binding v2 backup restore", () => {
  test("GET binding returns encrypted v2 only; same owner/origin restore works and keeps journal data", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env);
    await route(env, `/api/cal/oauth/callback?code=c&state=${encodeURIComponent(state)}`);
    sqlite.run(
      `INSERT INTO bookings (id, user_token, cal_uid, status, start_time, payload_json, created_at)
       VALUES ('bk1', ?, 'uid1', 'ACCEPTED', '2026-01-02T00:00:00Z', '{}', '2026-01-01T00:00:00Z')`,
      [TOKEN_A],
    );

    const getRes = await route(env, "/api/cal/oauth/binding", { token: TOKEN_A });
    expect(getRes.status).toBe(200);
    const getText = await getRes.text();
    expect(getText).not.toContain("cal-access-secret");
    expect(getText).not.toContain("cal-refresh-secret");
    expect(getText).not.toContain("legacy");
    const parsed = JSON.parse(getText);
    expect(parsed.binding.v).toBe(2);
    expect(parsed.binding.origin).toBe(ORIGIN);
    expect(typeof parsed.binding.wrapped).toBe("string");
    expect(getText).not.toContain(TOKEN_A);

    // Simulate backup restore after connection row vanished.
    sqlite.run("DELETE FROM nl_cal_connections WHERE user_id='user_a'");
    sqlite.run("UPDATE users SET slug=NULL, cal_username=NULL, cal_booking_url=NULL WHERE id='user_a'");

    const postRes = await route(env, "/api/cal/oauth/binding", {
      method: "POST",
      token: TOKEN_A,
      body: JSON.stringify({ binding: parsed.binding }),
    });
    expect(postRes.status).toBe(200);
    const postBody = await postRes.json();
    expect(postBody.ok).toBe(true);
    expect(postBody.username).toBe("alice-cal");

    const conn = sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id='user_a'").get() as Record<string, unknown>;
    expect(conn.username).toBe("alice-cal");
    expect(conn.webhook_id).toBe("777");
    const userA = sqlite.query("SELECT slug, cal_username, cal_booking_url FROM users WHERE id='user_a'").get() as Record<
      string,
      unknown
    >;
    expect(userA.slug).toBe("alice-cal");
    expect(sqlite.query("SELECT COUNT(*) AS n FROM bookings WHERE user_token = ?").get(TOKEN_A)).toEqual({ n: 1 });
  });

  test("binding restore by another owner or incompatible v1/tampered payload yields reconnect_required with no data loss", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const { state } = await startAndGetState(env);
    await route(env, `/api/cal/oauth/callback?code=c&state=${encodeURIComponent(state)}`);
    const getRes = await route(env, "/api/cal/oauth/binding", { token: TOKEN_A });
    const binding = (await getRes.json()).binding as { v: number; origin: string; wrapped: string };
    const aBefore = sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id='user_a'").get() as Record<string, unknown>;

    const otherOwner = await route(env, "/api/cal/oauth/binding", {
      method: "POST",
      token: TOKEN_B,
      body: JSON.stringify({ binding }),
    });
    expect(otherOwner.status).toBe(409);
    expect((await otherOwner.json()).code).toBe("reconnect_required");

    const wrongOrigin = await route(env, "/api/cal/oauth/binding", {
      method: "POST",
      token: TOKEN_A,
      body: JSON.stringify({ binding: { ...binding, origin: "https://other.example" } }),
    });
    expect(wrongOrigin.status).toBe(409);

    const v1 = await route(env, "/api/cal/oauth/binding", {
      method: "POST",
      token: TOKEN_A,
      body: JSON.stringify({ binding: { v: 1, accessTokenEnc: "legacy-cipher" } }),
    });
    expect(v1.status).toBe(409);
    expect((await v1.json()).code).toBe("reconnect_required");

    const tampered = await route(env, "/api/cal/oauth/binding", {
      method: "POST",
      token: TOKEN_A,
      body: JSON.stringify({ binding: { ...binding, wrapped: binding.wrapped.slice(0, -2) + "AA" } }),
    });
    expect(tampered.status).toBe(409);

    const aAfter = sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id='user_a'").get() as Record<string, unknown>;
    expect(aAfter.username).toBe(aBefore.username);
    expect(aAfter.vault).toBe(aBefore.vault);
    expect(sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id='user_b'").get()).toBeNull();
    expect(sqlite.query("SELECT username FROM nl_cal_connections WHERE user_id='user_a'").get()).toEqual({
      username: "alice-cal",
    });
  });

  test("binding GET requires auth and returns null when not connected", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const unauth = await route(env, "/api/cal/oauth/binding");
    expect(unauth.status).toBe(401);
    const res = await route(env, "/api/cal/oauth/binding", { token: TOKEN_A });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ binding: null });
  });
});

describe("disabled oauth refuses all six OAuth routes", () => {
  test("start, callback, sync, disconnect, binding GET/POST all 503 oauth_disabled", async () => {
    const { d1 } = makeDb();
    // Valid full config, but CAL_OAUTH_ENABLED unset -> every OAuth route must refuse.
    const env = makeEnv(d1, { CAL_OAUTH_ENABLED: undefined });
    const cases: Array<[string, RequestInit]> = [
      ["/api/cal/oauth/start", { method: "GET" }],
      ["/api/cal/oauth/callback", { method: "GET" }],
      ["/api/cal/oauth/sync", { method: "POST" }],
      ["/api/cal/oauth/disconnect", { method: "POST" }],
      ["/api/cal/oauth/binding", { method: "GET" }],
      ["/api/cal/oauth/binding", { method: "POST" }],
    ];
    for (const [p, init] of cases) {
      const request = new Request(`${ORIGIN}${p}`, {
        ...init,
        headers: { "X-Notary-Token": TOKEN_A },
      });
      const res = await handleCalOAuthRoutes(request, new URL(request.url), env);
      expect(res, p).not.toBeNull();
      expect(res!.status, p).toBe(503);
      const body = (await res!.json()) as { code?: string };
      expect(body.code, p).toBe("oauth_disabled");
    }
    expect(fetchCalls.length).toBe(0);
  });

  test("enabled=true string does not enable; exact '1' does", async () => {
    const { d1 } = makeDb();
    const off = makeEnv(d1, { CAL_OAUTH_ENABLED: "true" });
    const offRes = await route(off, "/api/cal/oauth/disconnect", {
      method: "POST",
      token: TOKEN_A,
    });
    expect(offRes.status).toBe(503);
    expect((await offRes.json()).code).toBe("oauth_disabled");

    const on = makeEnv(d1, { CAL_OAUTH_ENABLED: "1" });
    const onRes = await route(on, "/api/cal/oauth/disconnect", {
      method: "POST",
      token: TOKEN_A,
    });
    expect(onRes.status).toBe(200); // not connected -> ok:true body
  });

  test("status reports legacyWebhookEnabled from the env flag", async () => {
    const { d1 } = makeDb();
    const on = makeEnv(d1, { CAL_LEGACY_WEBHOOK_ENABLED: "1" });
    const onRes = await route(on, "/api/cal/oauth/status", { token: TOKEN_A });
    expect((await onRes.json()).legacyWebhookEnabled).toBe(true);

    const off = makeEnv(d1, { CAL_LEGACY_WEBHOOK_ENABLED: undefined });
    const offRes = await route(off, "/api/cal/oauth/status", { token: TOKEN_A });
    expect((await offRes.json()).legacyWebhookEnabled).toBe(false);
  });
});
