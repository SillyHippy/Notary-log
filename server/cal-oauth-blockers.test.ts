/**
 * OAuth blocker regression tests (lane B2):
 *  (a) authorize state must NOT contain the account token
 *  (b) a state is consumed exactly once — replay rejected even when not connected
 *  (c) binding restore is rejected for a different owner account
 *  (d) happy-path connect still works against a stubbed Cal token endpoint
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  aadFor,
  decryptToken,
  encryptToken,
  getOAuthEnv,
  handleCalOAuthRoutes,
  migrateOAuthSchema,
  resolveOAuthState,
} from "../server/cal-oauth";
import { migrateCalSchema } from "../server/cal-routes";

const TMP = join(import.meta.dir, "../.tmp-cal-oauth-test");
const DB_PATH = join(TMP, "t.db");

const tokenA =
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const tokenB =
  "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

let db: Database;
const tokenCalls: string[] = [];
const realFetch = globalThis.fetch;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stubCalFetch() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.cal.com/v2/auth/oauth2/token")) {
      const body = JSON.parse(String(init?.body || "{}"));
      tokenCalls.push(String(body.code));
      if (String(body.code).includes("bad")) {
        return new Response(
          JSON.stringify({ error: "invalid_grant", message: "code expired" }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          access_token: `cal-at-${body.code}`,
          refresh_token: `cal-rt-${body.code}`,
          expires_in: 3600,
          scope: "PROFILE_READ",
        }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://api.cal.com/v2/me")) {
      return new Response(
        JSON.stringify({
          data: { username: "alice", id: 777, name: "Alice Notary" },
        }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://api.cal.com/v2/event-types")) {
      return new Response(
        JSON.stringify({
          data: [{ id: 11, slug: "30min", title: "30 Min" }],
        }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://api.cal.com/v2/webhooks")) {
      const method = String(init?.method || "GET");
      if (method === "POST") {
        return new Response(JSON.stringify({ data: { id: "wh-1" } }), {
          status: 201,
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    return realFetch(input, init);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any;
}

async function startOAuth(token: string) {
  const req = new Request("http://localhost/api/cal/oauth/start", {
    headers: { "X-Notary-Token": token },
  });
  const res = await handleCalOAuthRoutes(req, new URL(req.url), db);
  expect(res?.status).toBe(200);
  const body = (await res!.json()) as {
    authorizeUrl: string;
    state: string;
  };
  const authorizeUrl = new URL(body.authorizeUrl);
  return { state: authorizeUrl.searchParams.get("state") || "", body };
}

async function callback(state: string, code: string): Promise<Response> {
  const u = `http://localhost/api/cal/oauth/callback?code=${encodeURIComponent(
    code,
  )}&state=${encodeURIComponent(state)}`;
  const res = await handleCalOAuthRoutes(new Request(u), new URL(u), db);
  if (!res) throw new Error("callback route returned null");
  return res;
}

function redirectQuery(res: Response): URLSearchParams {
  const loc = res.headers.get("location") || "";
  expect(loc.startsWith("http")).toBe(true);
  return new URL(loc).searchParams;
}

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  process.env.CAL_OAUTH_CLIENT_ID = "cid-test";
  process.env.CAL_OAUTH_CLIENT_SECRET = "cs-test";
  process.env.CAL_OAUTH_REDIRECT_URI =
    "http://localhost/api/cal/oauth/callback";
  process.env.CAL_OAUTH_SCOPES = "PROFILE_READ";
  process.env.CAL_TOKEN_ENCRYPTION_KEY = Buffer.from(
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "hex",
  ).toString("base64");
  delete process.env.CAL_WEBHOOK_SECRET;
  process.env.JOURNAL_DIR = TMP;

  db = new Database(DB_PATH);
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
  migrateOAuthSchema(db);
  db.run(`INSERT INTO users (id, token, name, email) VALUES (?, ?, ?, ?)`, [
    "id-a",
    tokenA,
    "Notary A",
    "a@test.com",
  ]);
  db.run(`INSERT INTO users (id, token, name, email) VALUES (?, ?, ?, ?)`, [
    "id-b",
    tokenB,
    "Notary B",
    "b@test.com",
  ]);
  stubCalFetch();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  try {
    db.close();
  } catch {
    /* */
  }
  rmSync(TMP, { recursive: true, force: true });
});

describe("cal-oauth blockers", () => {
  test("(a) authorize state does NOT contain the account token; binding lives server-side", async () => {
    const { state } = await startOAuth(tokenA);
    expect(state).not.toContain(tokenA);
    expect(state).toContain("."); // still signed

    const [bodyB64, sig] = state.split(".");
    expect(sig?.length).toBeGreaterThan(0);
    const payload = JSON.parse(
      Buffer.from(bodyB64, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(payload.t).toBeUndefined(); // no token field at all
    expect(typeof payload.s).toBe("string"); // server-side state id
    expect((payload.s as string).length).toBeGreaterThanOrEqual(32);
    expect(typeof payload.e).toBe("number");

    // The user/token association lives only in the server-side state store
    const row = db
      .query(`SELECT user_token FROM oauth_states WHERE state = ?`)
      .get(payload.s) as { user_token: string } | null;
    expect(row?.user_token).toBe(tokenA);

    // resolveOAuthState resolves the id back to the token server-side
    const resolved = resolveOAuthState(db, state, getOAuthEnv());
    expect(resolved?.userToken).toBe(tokenA);
    expect(resolved?.replay).toBe(false);
  });

  test("(b) replayed state is rejected on the not-connected path", async () => {
    const { state } = await startOAuth(tokenA);

    // First use: code exchange FAILS (bad code) → user stays not connected
    const res1 = await callback(state, "code-bad-1");
    const q1 = redirectQuery(res1);
    expect(q1.get("cal")).toBe("oauth_error");
    expect(q1.get("error")).toBe("exchange_failed");

    // Replay with a VALID code: previously this connected the attacker's
    // account; now the consumed state must be rejected without any exchange.
    const tokenCallsBefore = tokenCalls.length;
    const res2 = await callback(state, "code-good-replay");
    const q2 = redirectQuery(res2);
    expect(q2.get("cal")).toBe("oauth_error");
    expect(q2.get("error")).toBe("state_already_used");
    expect(tokenCalls.length).toBe(tokenCallsBefore); // no exchange attempted

    // And the user still has no stored tokens
    const row = db
      .query(
        `SELECT cal_oauth_access_token_enc FROM users WHERE token = ?`,
      )
      .get(tokenA) as { cal_oauth_access_token_enc: string | null };
    expect(row.cal_oauth_access_token_enc).toBeNull();
  });

  test("(b2) replay after success stays connected-redirect but never re-exchanges", async () => {
    const { state } = await startOAuth(tokenA);
    const res1 = await callback(state, "code-good-b2");
    const q1 = redirectQuery(res1);
    expect(q1.get("cal")).toBe("connected");
    expect(q1.get("username")).toBe("alice");

    const tokenCallsBefore = tokenCalls.length;
    const res2 = await callback(state, "code-good-b2");
    const q2 = redirectQuery(res2);
    // Double callback after success: idempotent redirect, but code not
    // re-exchanged and tokens not rewritten from a replayed state.
    expect(tokenCalls.length).toBe(tokenCallsBefore);
    if (q2.get("cal") === "connected") {
      expect(q2.get("username")).toBe("alice");
    } else {
      expect(q2.get("error")).toBe("state_already_used");
    }
    const row = db
      .query(
        `SELECT cal_oauth_access_token_enc FROM users WHERE token = ?`,
      )
      .get(tokenA) as { cal_oauth_access_token_enc: string | null };
    // Tokens stored during the FIRST (successful) exchange are intact and
    // were not rewritten from the replayed state.
    expect(row.cal_oauth_access_token_enc).toMatch(/^v2\./);
    expect(
      decryptToken(row.cal_oauth_access_token_enc!, getOAuthEnv(), aadFor(tokenA)),
    ).toBe("cal-at-code-good-b2");
  });

  test("(c) binding restore by a different owner is rejected; same owner works", async () => {
    // tokenA already connected in (b2) — export its owner-bound ciphertext
    const getReq = new Request("http://localhost/api/cal/oauth/binding", {
      headers: { "X-Notary-Token": tokenA },
    });
    const getRes = await handleCalOAuthRoutes(
      getReq,
      new URL(getReq.url),
      db,
    );
    expect(getRes?.status).toBe(200);
    const gb = (await getRes!.json()) as {
      binding: { accessTokenEnc: string; refreshTokenEnc: string | null };
    };
    expect(gb.binding.accessTokenEnc).toBeTruthy();

    // Different user (B) must NOT be able to restore A's binding
    const postAsB = new Request("http://localhost/api/cal/oauth/binding", {
      method: "POST",
      headers: {
        "X-Notary-Token": tokenB,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ binding: gb.binding }),
    });
    const resB = await handleCalOAuthRoutes(
      postAsB,
      new URL(postAsB.url),
      db,
    );
    expect(resB?.status).toBe(400);
    const errB = (await resB!.json()) as { error: string };
    expect(errB.error).toBeTruthy();

    // B's row must still be unbound
    const rowB = db
      .query(
        `SELECT cal_oauth_access_token_enc, cal_username FROM users WHERE token = ?`,
      )
      .get(tokenB) as {
      cal_oauth_access_token_enc: string | null;
      cal_username: string | null;
    };
    expect(rowB.cal_oauth_access_token_enc).toBeNull();
    expect(rowB.cal_username).toBeNull();

    // Same owner (A) CAN restore their own binding
    const postAsA = new Request("http://localhost/api/cal/oauth/binding", {
      method: "POST",
      headers: {
        "X-Notary-Token": tokenA,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ binding: gb.binding }),
    });
    const resA = await handleCalOAuthRoutes(
      postAsA,
      new URL(postAsA.url),
      db,
    );
    expect(resA?.status).toBe(200);
    const okA = (await resA!.json()) as { ok: boolean };
    expect(okA.ok).toBe(true);

    // Legacy (pre-AAD) ciphertexts are rejected on restore — owner cannot
    // be proven for them
    const env = getOAuthEnv();
    const legacy = {
      v: 1,
      accessTokenEnc: encryptToken("legacy-access-token", env),
      refreshTokenEnc: null,
      calUsername: "legacyuser",
    };
    const postLegacy = new Request("http://localhost/api/cal/oauth/binding", {
      method: "POST",
      headers: {
        "X-Notary-Token": tokenA,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ binding: legacy }),
    });
    const resLegacy = await handleCalOAuthRoutes(
      postLegacy,
      new URL(postLegacy.url),
      db,
    );
    expect(resLegacy?.status).toBe(400);
  });

  test("(d) happy-path connect works end-to-end with stubbed Cal token endpoint", async () => {
    const { state } = await startOAuth(tokenB);
    expect(state).not.toContain(tokenB);

    const res = await callback(state, "code-good-d");
    const q = redirectQuery(res);
    expect(q.get("cal")).toBe("connected");
    expect(q.get("username")).toBe("alice");

    const row = db
      .query(
        `SELECT cal_oauth_access_token_enc, cal_oauth_refresh_token_enc,
                cal_username, cal_user_id, cal_booking_url
         FROM users WHERE token = ?`,
      )
      .get(tokenB) as {
      cal_oauth_access_token_enc: string | null;
      cal_oauth_refresh_token_enc: string | null;
      cal_username: string | null;
      cal_user_id: string | null;
      cal_booking_url: string | null;
    };
    expect(row.cal_username).toBe("alice");
    expect(row.cal_user_id).toBe("777");
    expect(row.cal_booking_url).toBe("https://cal.com/alice/30min");

    // Stored ciphertext is owner-bound (AAD) and decryptable only by owner
    const env = getOAuthEnv();
    expect(row.cal_oauth_access_token_enc).toMatch(/^v2\./);
    const access = decryptToken(row.cal_oauth_access_token_enc!, env, aadFor(tokenB));
    expect(access).toBe("cal-at-code-good-d");
    const refresh = decryptToken(
      row.cal_oauth_refresh_token_enc!,
      env,
      aadFor(tokenB),
    );
    expect(refresh).toBe("cal-rt-code-good-d");
    // Without the owner AAD (or with a different owner's AAD) it must fail
    expect(() => decryptToken(row.cal_oauth_access_token_enc!, env)).toThrow();
    expect(() =>
      decryptToken(row.cal_oauth_access_token_enc!, env, aadFor(tokenA)),
    ).toThrow();
    // Ciphertext never contains the plaintext
    expect(row.cal_oauth_access_token_enc).not.toContain(access);
  });

  test("(a2) forged/garbage state is rejected", async () => {
    const res = await callback("garbage.body", "code-x");
    const q = redirectQuery(res);
    expect(q.get("cal")).toBe("oauth_error");
    expect(q.get("error")).toBe("invalid_state");
  });

  test("(e) Cal landing directly on the Zo callback still returns the user to the starting origin", async () => {
    // Start through the notarylog.net proxy: the proxy header carries the
    // public origin, which is bound into the signed state.
    const req = new Request("http://localhost/api/cal/oauth/start", {
      headers: {
        "X-Notary-Token": tokenB,
        "x-notarylog-origin": "https://notarylog.net",
      },
    });
    const res = await handleCalOAuthRoutes(req, new URL(req.url), db);
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as { state: string };
    expect(body.state).toBeTruthy();

    // Cal redirects the browser DIRECTLY to the approved Zo callback host —
    // no proxy headers on this request at all.
    const u = `https://notary-log-cal-sillyhippy.zocomputer.io/api/cal/oauth/callback?code=${encodeURIComponent(
      "code-origin-e",
    )}&state=${encodeURIComponent(body.state)}`;
    const cbRes = await handleCalOAuthRoutes(new Request(u), new URL(u), db);
    if (!cbRes) throw new Error("callback returned null");
    const loc = cbRes.headers.get("location") || "";
    expect(loc).toBeTruthy();
    // The user must land back on the public origin, never on the Zo host.
    expect(loc.startsWith("https://notarylog.net/settings")).toBe(true);
    const q = new URL(loc).searchParams;
    expect(q.get("cal")).toBe("connected");
  });
});
