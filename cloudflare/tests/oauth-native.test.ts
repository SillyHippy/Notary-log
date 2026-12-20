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
  return new Response(JSON.stringify({ message: "unexpected fetch " + call.method + " " + call.url }), { status: 500 });
}

async function route(
  env: OAuthEnv,
  path: string,
  opts: { method?: string; token?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.token) headers["X-Notary-Token"] = opts.token;
  const request = new Request(`${ORIGIN}${path}`, { method: opts.method || "GET", headers });
  const res = await handleCalOAuthRoutes(request, new URL(request.url), env);
  if (!res) throw new Error(`route returned null for ${path}`);
  return res;
}

beforeEach(() => {
  installFetch(defaultCalHandler);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("native (Capacitor) OAuth flow — server-side PKCE verifier", () => {
  test("start?return=native stores the verifier server-side, sets NO cookie, state ends .native", async () => {
    const { sqlite, d1 } = makeDb();
    const env = makeEnv(d1);
    const res = await route(env, "/api/cal/oauth/start?return=native", { token: TOKEN_A });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = (await res.json()) as { authorizeUrl: string; returnTarget: string };
    expect(body.returnTarget).toBe("native");
    const state = new URL(body.authorizeUrl).searchParams.get("state") || "";
    expect(state.endsWith(".native")).toBe(true);
    const row = sqlite
      .query("SELECT nonce_hash, code_verifier, code_challenge FROM nl_cal_states WHERE state = ?")
      .get(state) as { nonce_hash: string | null; code_verifier: string | null; code_challenge: string | null };
    expect(row.nonce_hash).toBeNull();
    expect(row.code_verifier).toBeTruthy();
    expect(row.code_challenge).toBeTruthy();
  });

  test("native callback completes WITHOUT any cookie: exchange uses the stored verifier, connection lands, redirect is the scheme return", async () => {
    const { sqlite, d1 } = makeDb();
    const env = makeEnv(d1);
    const start = await route(env, "/api/cal/oauth/start?return=native", { token: TOKEN_A });
    const state = new URL(((await start.json()) as { authorizeUrl: string }).authorizeUrl).searchParams.get("state") || "";
    const storedVerifier = (
      sqlite.query("SELECT code_verifier FROM nl_cal_states WHERE state = ?").get(state) as { code_verifier: string }
    ).code_verifier;
    expect(storedVerifier).toBeTruthy();

    const res = await route(env, `/api/cal/oauth/callback?state=${encodeURIComponent(state)}&code=cal-code-123`, {});
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("notarylog://oauth/return");

    const exchange = fetchCalls.find((c) => c.url === "https://api.cal.com/v2/auth/oauth2/token");
    expect(exchange).toBeTruthy();
    expect(exchange!.body).toContain(`"code_verifier":"${storedVerifier}"`);
    const conn = sqlite.query("SELECT user_id, username FROM nl_cal_connections").get() as { user_id: string; username: string } | undefined;
    expect(conn?.user_id).toBe("user_a");
    expect(conn?.username).toBe("alice-cal");
  });

  test("native state is one-use: replayed callback redirects to invalid_state", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const start = await route(env, "/api/cal/oauth/start?return=native", { token: TOKEN_A });
    const state = new URL(((await start.json()) as { authorizeUrl: string }).authorizeUrl).searchParams.get("state") || "";
    const first = await route(env, `/api/cal/oauth/callback?state=${encodeURIComponent(state)}&code=cal-code-123`, {});
    expect(first.status).toBe(302);
    const second = await route(env, `/api/cal/oauth/callback?state=${encodeURIComponent(state)}&code=cal-code-123`, {});
    expect(second.status).toBe(302);
    expect(second.headers.get("location")).toContain("error=invalid_state");
  });

  test("web flow unchanged: plain start still sets the nonce cookie and requires it at callback", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const res = await route(env, "/api/cal/oauth/start", { token: TOKEN_A });
    expect(res.headers.get("set-cookie") || "").toContain("nl_oauth_nonce=");
    const body = (await res.json()) as { authorizeUrl: string; returnTarget: string };
    expect(body.returnTarget).toBe("web");
    const state = new URL(body.authorizeUrl).searchParams.get("state") || "";
    // No cookie sent → browser binding must still fail closed for web states.
    const cb = await route(env, `/api/cal/oauth/callback?state=${encodeURIComponent(state)}&code=cal-code-123`, {});
    expect(cb.status).toBe(400);
    expect(((await cb.json()) as { code?: string }).code).toBe("invalid_nonce");
  });
});
