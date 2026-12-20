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

type StartResult = {
  state: string;
  authorizeUrl: string;
  cookieHeader: string;
  cookiePair: string;
  nonce: string;
  verifier: string;
};

async function startFlow(env: OAuthEnv): Promise<StartResult> {
  const res = await route(env, "/api/cal/oauth/start", { token: TOKEN_A });
  expect(res.status).toBe(200);
  const cookieHeader = res.headers.get("set-cookie") || "";
  expect(cookieHeader).toContain("nl_oauth_nonce=");
  const cookiePair = cookieHeader.split(";")[0];
  const value = cookiePair.slice("nl_oauth_nonce=".length);
  const [nonce, verifier] = value.split(".");
  const body = (await res.json()) as { authorizeUrl: string };
  const state = new URL(body.authorizeUrl).searchParams.get("state") || "";
  return { state, authorizeUrl: body.authorizeUrl, cookieHeader, cookiePair, nonce, verifier };
}

beforeEach(() => {
  installFetch(defaultCalHandler);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("browser-bound OAuth state nonce", () => {
  test("start sets an HttpOnly Secure SameSite=Lax nonce cookie and stores only hashes server-side", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const flow = await startFlow(env);

    expect(flow.cookieHeader).toContain("HttpOnly");
    expect(flow.cookieHeader).toContain("Secure");
    expect(flow.cookieHeader).toContain("SameSite=Lax");
    expect(flow.nonce.length).toBeGreaterThanOrEqual(32);
    expect(flow.verifier.length).toBeGreaterThanOrEqual(43);

    const row = sqlite
      .query("SELECT nonce_hash, code_challenge FROM nl_cal_states WHERE state = ?")
      .get(flow.state) as { nonce_hash: string | null; code_challenge: string | null };
    expect(row.nonce_hash).toBeTruthy();
    expect(row.nonce_hash).not.toContain(flow.nonce);
    expect(row.nonce_hash!.length).toBe(64);
    expect(row.code_challenge).toBeTruthy();
    expect(row.code_challenge).not.toBe(flow.verifier);

    // Challenge is S256(verifier).
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(flow.verifier));
    const expected = Buffer.from(new Uint8Array(digest)).toString("base64url");
    expect(row.code_challenge).toBe(expected);
  });

  test("start authorize URL carries PKCE code_challenge (S256) matching the stored challenge", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const flow = await startFlow(env);
    const u = new URL(flow.authorizeUrl);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    const challenge = u.searchParams.get("code_challenge");
    expect(challenge).toBeTruthy();
    expect(challenge).not.toBe(flow.verifier);
    const row = sqlite
      .query("SELECT code_challenge FROM nl_cal_states WHERE state = ?")
      .get(flow.state) as { code_challenge: string };
    expect(challenge).toBe(row.code_challenge);
  });

  test("(a) callback without nonce cookie is 400 JSON and consumes the state", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const flow = await startFlow(env);

    const res = await route(env, `/api/cal/oauth/callback?code=auth-code-1&state=${encodeURIComponent(flow.state)}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.error).toBeTruthy();
    expect(body.code).toBe("invalid_nonce");

    const remaining = sqlite.query("SELECT COUNT(*) AS n FROM nl_cal_states WHERE state = ?").get(flow.state) as {
      n: number;
    };
    expect(remaining.n).toBe(0);
    expect(fetchCalls.length).toBe(0);
    expect(sqlite.query("SELECT * FROM nl_cal_connections WHERE user_id = 'user_a'").get()).toBeNull();
  });

  test("(b) callback with wrong nonce cookie is 400 and consumes the state", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const flow = await startFlow(env);

    const wrongNonce = "f".repeat(64);
    const res = await route(env, `/api/cal/oauth/callback?code=auth-code-1&state=${encodeURIComponent(flow.state)}`, {
      headers: { Cookie: `nl_oauth_nonce=${wrongNonce}.${flow.verifier}` },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("invalid_nonce");
    const remaining = sqlite.query("SELECT COUNT(*) AS n FROM nl_cal_states WHERE state = ?").get(flow.state) as {
      n: number;
    };
    expect(remaining.n).toBe(0);
    expect(fetchCalls.length).toBe(0);
  });

  test("nonce from another browser session (different start) is rejected", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const attacker = await startFlow(env); // attacker's nonce cookie
    const victim = await startFlow(env); // victim's state
    // Victim approves on Cal, callback arrives with attacker's browser cookie + victim's state.
    const res = await route(env, `/api/cal/oauth/callback?code=auth-code-1&state=${encodeURIComponent(victim.state)}`, {
      headers: { Cookie: attacker.cookiePair },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_nonce");
    expect(sqlite.query("SELECT COUNT(*) AS n FROM nl_cal_states WHERE state = ?").get(victim.state)).toEqual({ n: 0 });
    expect(fetchCalls.length).toBe(0);
  });

  test("tampered code_verifier in the cookie (valid nonce, wrong challenge) is rejected", async () => {
    const { d1 } = makeDb();
    const env = makeEnv(d1);
    const flow = await startFlow(env);
    const tampered = "A".repeat(43);
    const res = await route(env, `/api/cal/oauth/callback?code=auth-code-1&state=${encodeURIComponent(flow.state)}`, {
      headers: { Cookie: `nl_oauth_nonce=${flow.nonce}.${tampered}` },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_nonce");
    expect(fetchCalls.length).toBe(0);
  });

  test("(d) happy path with matching cookie + PKCE completes flow and sends code_verifier", async () => {
    const { d1, sqlite } = makeDb();
    const env = makeEnv(d1);
    const flow = await startFlow(env);

    const res = await route(env, `/api/cal/oauth/callback?code=auth-code-1&state=${encodeURIComponent(flow.state)}`, {
      headers: { Cookie: flow.cookiePair },
    });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin).toBe(ORIGIN);
    expect(loc.pathname).toBe("/settings");
    expect(loc.searchParams.get("cal")).toBe("connected");

    const tokenCall = fetchCalls.find((c) => c.url === "https://api.cal.com/v2/auth/oauth2/token");
    expect(tokenCall).toBeTruthy();
    const sent = JSON.parse(tokenCall!.body) as Record<string, string>;
    expect(sent.grant_type).toBe("authorization_code");
    expect(sent.code_verifier).toBe(flow.verifier);

    const conn = sqlite.query("SELECT username, provider_id FROM nl_cal_connections WHERE user_id = 'user_a'").get() as {
      username: string;
      provider_id: string;
    };
    expect(conn.username).toBe("alice-cal");
    expect(conn.provider_id).toBe("4242");
    expect(sqlite.query("SELECT COUNT(*) AS n FROM nl_cal_states WHERE state = ?").get(flow.state)).toEqual({ n: 0 });

    // Replay with the same (now consumed) cookie is rejected and never re-exchanges.
    const tokenCallsBefore = fetchCalls.filter((c) => c.url.endsWith("/oauth2/token")).length;
    const replay = await route(env, `/api/cal/oauth/callback?code=auth-code-1&state=${encodeURIComponent(flow.state)}`, {
      headers: { Cookie: flow.cookiePair },
    });
    expect(replay.status).toBe(302);
    expect(new URL(replay.headers.get("location")!).searchParams.get("cal")).toBe("oauth_error");
    expect(fetchCalls.filter((c) => c.url.endsWith("/oauth2/token")).length).toBe(tokenCallsBefore);
  });
});
