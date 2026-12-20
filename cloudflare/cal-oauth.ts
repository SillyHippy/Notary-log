/// <reference types="@cloudflare/workers-types" />
/**
 * Cal.com OAuth for Cloudflare Workers (D1).
 * Ported from the working Bun reference server/cal-oauth.ts.
 * Wire formats preserved: token blobs are base64(iv|tag|ciphertext) AES-256-GCM;
 * state is base64url(payloadJson).base64url(hmac-sha256) with one-use DB mirror.
 */

export type OAuthCfg = {
  CAL_DB: D1Database;
  CAL_OAUTH_ENABLED?: string;
  CAL_OAUTH_CLIENT_ID?: string;
  CAL_OAUTH_CLIENT_SECRET?: string;
  CAL_OAUTH_REDIRECT_URI?: string;
  CAL_TOKEN_ENCRYPTION_KEY?: string;
  CAL_WEBHOOK_SECRET?: string;
};

type ZoUser = { id: string; name: string; email: string };

const CAL_AUTH_URL = "https://app.cal.com/auth/oauth2/authorize";
const CAL_TOKEN_URL = "https://api.cal.com/v2/auth/oauth2/token";
const CAL_API = "https://api.cal.com/v2";
const CAL_API_VERSION = "2024-08-13";
const DEFAULT_SCOPES =
  "PROFILE_READ EVENT_TYPE_READ BOOKING_READ WEBHOOK_READ WEBHOOK_WRITE";
const STATE_TTL_MS = 30 * 60 * 1000;

type OAuthEnv = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
  keyBytes: Uint8Array | null;
  configured: boolean;
};

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, X-Notary-Token",
  };
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(), ...extra },
  });
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function getOAuthEnv(cfg: OAuthCfg): OAuthEnv {
  const clientId = (cfg.CAL_OAUTH_CLIENT_ID || "").trim();
  const clientSecret = (cfg.CAL_OAUTH_CLIENT_SECRET || "").trim();
  const redirectUri =
    (cfg.CAL_OAUTH_REDIRECT_URI || "").trim() ||
    "https://notarylog.net/api/cal/oauth/callback";
  let keyBytes: Uint8Array | null = null;
  const keyRaw = (cfg.CAL_TOKEN_ENCRYPTION_KEY || "").trim();
  if (keyRaw) {
    try {
      if (/^[0-9a-fA-F]{64}$/.test(keyRaw)) {
        const out = new Uint8Array(32);
        for (let i = 0; i < 32; i++) {
          out[i] = parseInt(keyRaw.substr(i * 2, 2), 16);
        }
        keyBytes = out;
      } else {
        const b = b64ToBytes(keyRaw);
        if (b.length === 32) keyBytes = b;
      }
    } catch {
      keyBytes = null;
    }
  }
  return {
    clientId,
    clientSecret,
    redirectUri,
    scopes: DEFAULT_SCOPES,
    keyBytes,
    configured: !!(clientId && clientSecret && keyBytes),
  };
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return new Uint8Array(d);
}

async function deriveKey(env: OAuthEnv): Promise<CryptoKey> {
  // Prefer configured key; fall back to a key derived from the client secret.
  const raw = env.keyBytes
    ? env.keyBytes
    : await sha256Bytes(`notary-log-cal:${env.clientSecret || "notary-log-cal-oauth"}`);
  return crypto.subtle.importKey(
    "raw",
    raw as unknown as ArrayBuffer,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

/** AES-256-GCM encrypt → base64(iv|tag|ciphertext) — same wire format as the Bun host. */
export async function encryptToken(
  plaintext: string,
  env: OAuthEnv,
): Promise<string> {
  const key = await deriveKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as unknown as BufferSource, tagLength: 128 },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  // WebCrypto output = ciphertext||tag; reference format = iv|tag|ciphertext
  const tag = ct.subarray(ct.length - 16);
  const data = ct.subarray(0, ct.length - 16);
  return bytesToB64(concatBytes(iv, tag, data));
}

export async function decryptToken(
  payload: string,
  env: OAuthEnv,
): Promise<string> {
  const buf = b64ToBytes(payload);
  if (buf.length < 12 + 16 + 1) throw new Error("Invalid token blob");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const key = await deriveKey(env);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as unknown as BufferSource, tagLength: 128 },
    key,
    concatBytes(data, tag) as unknown as BufferSource,
  );
  return new TextDecoder().decode(pt);
}

function b64urlEncode(bytes: Uint8Array): string {
  return bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return b64ToBytes(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

async function stateSigningKey(env: OAuthEnv): Promise<CryptoKey> {
  const material = [
    env.clientSecret || "",
    env.keyBytes ? bytesToB64(env.keyBytes) : "",
    "notary-log-oauth-state-v1",
  ].join(":");
  const raw = await sha256Bytes(material);
  return crypto.subtle.importKey(
    "raw",
    raw as unknown as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function createSignedState(
  userToken: string,
  env: OAuthEnv,
): Promise<string> {
  const payload = JSON.stringify({ t: userToken, exp: Date.now() + STATE_TTL_MS });
  const key = await stateSigningKey(env);
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(b64urlEncode(new TextEncoder().encode(payload))),
    ),
  );
  return `${b64urlEncode(new TextEncoder().encode(payload))}.${b64urlEncode(sig)}`;
}

async function verifySignedState(
  state: string,
  env: OAuthEnv,
): Promise<{ t: string; exp: number } | null> {
  const dot = state.indexOf(".");
  if (dot <= 0) return null;
  const payloadB = state.slice(0, dot);
  const sigB = state.slice(dot + 1);
  try {
    const key = await stateSigningKey(env);
    const expected = new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(payloadB),
      ),
    );
    const got = b64urlDecode(sigB);
    if (got.length !== expected.length) return null;
    let diff = 0;
    for (let i = 0; i < got.length; i++) diff |= got[i] ^ expected[i];
    if (diff !== 0) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(payloadB))) as {
      t?: string;
      exp?: number;
    };
    if (!payload.t || typeof payload.exp !== "number") return null;
    return { t: payload.t, exp: payload.exp };
  } catch {
    return null;
  }
}

function getNotaryToken(request: Request, url: URL): string {
  const h =
    request.headers.get("X-Notary-Token") ||
    request.headers.get("Authorization") ||
    "";
  if (h.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  if (h && !h.includes(" ")) return h.trim();
  return (url.searchParams.get("key") || "").trim();
}

async function validateToken(
  db: D1Database,
  token: string,
): Promise<ZoUser | null> {
  if (!token) return null;
  const row = await db
    .prepare("SELECT id, name, email FROM users WHERE token = ?")
    .bind(token)
    .first<ZoUser>();
  return row ?? null;
}

function isValidSlug(slug: string): boolean {
  if (!slug || slug.length < 2 || slug.length > 48) return false;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(slug);
}

function requestOrigin(request: Request, url: URL): string {
  const host =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || url.host;
  return `https://${host}`;
}

function settingsRedirect(
  request: Request,
  url: URL,
  query: Record<string, string>,
): Response {
  const q = new URLSearchParams(query);
  return new Response(null, {
    status: 302,
    headers: { Location: `${requestOrigin(request, url)}/settings?${q.toString()}` },
  });
}

type Tokens = {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
};

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  data?: TokenResponse;
  message?: string;
  error?: string;
};

function unwrapTokens(body: TokenResponse): Tokens {
  const t = body.data && body.data.access_token ? body.data : body;
  if (!t.access_token) throw new Error("Token response missing access_token");
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_in: typeof t.expires_in === "number" ? t.expires_in : undefined,
    scope: t.scope,
  };
}

async function exchangeCode(env: OAuthEnv, code: string): Promise<Tokens> {
  const res = await fetch(CAL_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.clientId,
      client_secret: env.clientSecret,
      grant_type: "authorization_code",
      code,
      redirect_uri: env.redirectUri,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok) {
    throw new Error(body.message || body.error || `Token exchange failed (${res.status})`);
  }
  return unwrapTokens(body);
}

async function refreshAccessToken(env: OAuthEnv, refreshToken: string): Promise<Tokens> {
  const res = await fetch(CAL_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.clientId,
      client_secret: env.clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok) {
    throw new Error(body.message || body.error || `Refresh failed (${res.status})`);
  }
  return unwrapTokens(body);
}

async function calApiGet(accessToken: string, path: string): Promise<unknown> {
  const res = await fetch(`${CAL_API}${path}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "cal-api-version": CAL_API_VERSION,
      "Content-Type": "application/json",
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (body as { message?: string }).message || `Cal API ${path} failed (${res.status})`;
    throw new Error(msg);
  }
  return body;
}

async function calApiPost(
  accessToken: string,
  path: string,
  payload: unknown,
): Promise<unknown> {
  const res = await fetch(`${CAL_API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "cal-api-version": CAL_API_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (body as { message?: string }).message || `Cal API POST ${path} failed (${res.status})`;
    throw new Error(msg);
  }
  return body;
}

function expiresAtIso(expiresIn?: number): string {
  const sec = expiresIn && expiresIn > 0 ? expiresIn : 3600;
  return new Date(Date.now() + sec * 1000).toISOString();
}

async function storeTokens(
  db: D1Database,
  userToken: string,
  env: OAuthEnv,
  tokens: Tokens,
): Promise<void> {
  const accessEnc = await encryptToken(tokens.access_token, env);
  const refreshEnc = tokens.refresh_token ? await encryptToken(tokens.refresh_token, env) : null;
  const exp = expiresAtIso(tokens.expires_in);
  const now = new Date().toISOString();
  if (refreshEnc) {
    await db
      .prepare(
        `UPDATE users SET
          cal_oauth_access_token_enc = ?, cal_oauth_refresh_token_enc = ?,
          cal_oauth_expires_at = ?, cal_oauth_scope = ?,
          cal_oauth_connected_at = COALESCE(cal_oauth_connected_at, ?), updated_at = ?
         WHERE token = ?`,
      )
      .bind(accessEnc, refreshEnc, exp, tokens.scope || env.scopes, now, now, userToken)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE users SET
          cal_oauth_access_token_enc = ?, cal_oauth_expires_at = ?, cal_oauth_scope = ?,
          cal_oauth_connected_at = COALESCE(cal_oauth_connected_at, ?), updated_at = ?
         WHERE token = ?`,
      )
      .bind(accessEnc, exp, tokens.scope || env.scopes, now, now, userToken)
      .run();
  }
}

async function getValidAccessToken(
  db: D1Database,
  userToken: string,
  env: OAuthEnv,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT cal_oauth_access_token_enc, cal_oauth_refresh_token_enc, cal_oauth_expires_at
       FROM users WHERE token = ?`,
    )
    .bind(userToken)
    .first<{
      cal_oauth_access_token_enc: string | null;
      cal_oauth_refresh_token_enc: string | null;
      cal_oauth_expires_at: string | null;
    }>();
  if (!row?.cal_oauth_access_token_enc) return null;
  const expMs = row.cal_oauth_expires_at ? Date.parse(row.cal_oauth_expires_at) : 0;
  const needsRefresh = !expMs || expMs < Date.now() + 60_000;
  if (!needsRefresh) {
    try {
      return await decryptToken(row.cal_oauth_access_token_enc, env);
    } catch {
      return null;
    }
  }
  if (!row.cal_oauth_refresh_token_enc) {
    try {
      return await decryptToken(row.cal_oauth_access_token_enc, env);
    } catch {
      return null;
    }
  }
  try {
    const refresh = await decryptToken(row.cal_oauth_refresh_token_enc, env);
    const tokens = await refreshAccessToken(env, refresh);
    await storeTokens(db, userToken, env, tokens);
    return tokens.access_token;
  } catch {
    return null;
  }
}

function extractProfile(meBody: unknown): {
  username: string | null;
  userId: string | null;
  name: string | null;
} {
  const root = meBody as {
    data?: Record<string, unknown>;
    username?: string;
    id?: number | string;
    name?: string;
  };
  const d = (root.data || root) as Record<string, unknown>;
  const username =
    typeof d.username === "string"
      ? d.username
      : typeof root.username === "string"
        ? root.username
        : null;
  const idRaw = d.id ?? root.id;
  const userId = idRaw === undefined || idRaw === null ? null : String(idRaw);
  const name =
    typeof d.name === "string" ? d.name : typeof root.name === "string" ? root.name : null;
  return { username, userId, name };
}

function extractEventTypes(
  body: unknown,
): Array<{ id: number; slug: string }> {
  const root = body as { data?: unknown };
  const list = Array.isArray(root.data) ? root.data : Array.isArray(body) ? body : [];
  const out: Array<{ id: number; slug: string }> = [];
  for (const item of list as Array<Record<string, unknown>>) {
    const id = Number(item.id);
    const slug = typeof item.slug === "string" ? item.slug : "";
    if (!Number.isFinite(id) || !slug) continue;
    out.push({ id, slug });
  }
  return out;
}

async function applyProfileAndBookingUrl(
  db: D1Database,
  userToken: string,
  accessToken: string,
): Promise<{ username: string | null; eventTypes: number; reclaimed: boolean }> {
  const me = await calApiGet(accessToken, "/me");
  const profile = extractProfile(me);
  let eventTypes: Array<{ id: number; slug: string }> = [];
  try {
    eventTypes = extractEventTypes(await calApiGet(accessToken, "/event-types"));
  } catch {
    /* non-fatal */
  }
  const username = profile.username?.toLowerCase() || null;
  let bookingUrl: string | null = null;
  let eventSlug: string | null = null;
  let defaultEventId: number | null = null;
  if (username && eventTypes.length === 1) {
    eventSlug = eventTypes[0].slug;
    defaultEventId = eventTypes[0].id;
    bookingUrl = `https://cal.com/${username}/${eventSlug}`;
  } else if (username) {
    bookingUrl = `https://cal.com/${username}`;
  }
  const forcedSlug = username
    ? username
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 48)
    : null;

  let reclaimed = false;
  if (forcedSlug && isValidSlug(forcedSlug)) {
    const others = await db
      .prepare(
        `SELECT token FROM users WHERE token != ? AND (lower(slug) = ? OR lower(cal_username) = ?)`,
      )
      .bind(userToken, forcedSlug, username || forcedSlug)
      .all<{ token: string }>();
    for (const o of others.results || []) {
      await db
        .prepare(
          `UPDATE users SET slug = NULL, cal_username = NULL, cal_booking_url = NULL,
             cal_event_slug = NULL, cal_default_event_type_id = NULL, updated_at = ?
           WHERE token = ?`,
        )
        .bind(new Date().toISOString(), o.token)
        .run();
      reclaimed = true;
    }
  }

  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE users SET
        cal_user_id = ?, cal_username = ?, cal_booking_url = ?, cal_event_slug = ?,
        cal_default_event_type_id = ?, slug = ?,
        display_name = COALESCE(NULLIF(display_name, ''), ?), updated_at = ?
       WHERE token = ?`,
    )
    .bind(
      profile.userId,
      username,
      bookingUrl,
      eventSlug,
      defaultEventId,
      forcedSlug && isValidSlug(forcedSlug) ? forcedSlug : null,
      profile.name || "Notary",
      now,
      userToken,
    )
    .run();

  return { username, eventTypes: eventTypes.length, reclaimed };
}

async function ensureWebhook(
  db: D1Database,
  userToken: string,
  accessToken: string,
  webhookUrl: string,
  secret: string,
): Promise<string | null> {
  try {
    const listed = (await calApiGet(accessToken, "/webhooks")) as {
      data?: Array<{ id?: string | number; subscriberUrl?: string }>;
    };
    const hooks = Array.isArray(listed.data) ? listed.data : [];
    const existing = hooks.find(
      (h) =>
        typeof h.subscriberUrl === "string" &&
        h.subscriberUrl.replace(/\/$/, "") === webhookUrl.replace(/\/$/, ""),
    );
    if (existing?.id != null) {
      const id = String(existing.id);
      await db
        .prepare(`UPDATE users SET cal_managed_webhook_id = ?, updated_at = ? WHERE token = ?`)
        .bind(id, new Date().toISOString(), userToken)
        .run();
      return id;
    }
    const created = (await calApiPost(accessToken, "/webhooks", {
      subscriberUrl: webhookUrl,
      secret,
      active: true,
      triggers: [
        "BOOKING_CREATED",
        "BOOKING_CANCELLED",
        "BOOKING_RESCHEDULED",
        "BOOKING_REQUESTED",
        "BOOKING_REJECTED",
      ],
    })) as { data?: { id?: string | number }; id?: string | number };
    const idRaw = created.data?.id ?? created.id;
    if (idRaw == null) return null;
    const id = String(idRaw);
    await db
      .prepare(`UPDATE users SET cal_managed_webhook_id = ?, updated_at = ? WHERE token = ?`)
      .bind(id, new Date().toISOString(), userToken)
      .run();
    return id;
  } catch {
    return null;
  }
}

/**
 * Handle /api/cal/oauth/* routes. Returns null if not an OAuth path.
 * Fail-closed: every OAuth route returns 503 JSON unless CAL_OAUTH_ENABLED === "1".
 */
export async function handleCalOAuthRoutes(
  request: Request,
  url: URL,
  cfg: OAuthCfg,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/cal/oauth/")) return null;

  const headers = corsHeaders();

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }

  if (cfg.CAL_OAUTH_ENABLED !== "1") {
    return json({ error: "Cal OAuth is disabled on this host" }, 503, { "Cache-Control": "no-store" });
  }

  const db = cfg.CAL_DB;
  if (!db) return json({ error: "Storage not configured" }, 503);
  const env = getOAuthEnv(cfg);

  // GET /api/cal/oauth/status
  if (path === "/api/cal/oauth/status" && request.method === "GET") {
    const token = getNotaryToken(request, url);
    const user = await validateToken(db, token);
    if (!user) return json({ error: "Unauthorized" }, 401);
    const row = await db
      .prepare(
        `SELECT cal_oauth_access_token_enc, cal_oauth_expires_at, cal_oauth_scope,
                cal_oauth_connected_at, cal_username, cal_booking_url, cal_user_id,
                cal_managed_webhook_id, slug, display_name
         FROM users WHERE token = ?`,
      )
      .bind(token)
      .first<Record<string, string | null>>();
    return json({
      oauthConfigured: env.configured || !!(env.clientId && env.clientSecret),
      connected: !!row?.cal_oauth_access_token_enc,
      username: row?.cal_username || null,
      calUserId: row?.cal_user_id || null,
      calBookingUrl: row?.cal_booking_url || null,
      slug: row?.slug || null,
      displayName: row?.display_name || null,
      scope: row?.cal_oauth_scope || null,
      connectedAt: row?.cal_oauth_connected_at || null,
      expiresAt: row?.cal_oauth_expires_at || null,
      managedWebhookId: row?.cal_managed_webhook_id || null,
      redirectUri: env.redirectUri,
    });
  }

  // GET /api/cal/oauth/binding — ciphertext + profile for journal backup
  if (path === "/api/cal/oauth/binding" && request.method === "GET") {
    const token = getNotaryToken(request, url);
    const user = await validateToken(db, token);
    if (!user) return json({ error: "Unauthorized" }, 401);
    const row = await db
      .prepare(
        `SELECT cal_oauth_access_token_enc, cal_oauth_refresh_token_enc, cal_oauth_expires_at,
                cal_oauth_scope, cal_oauth_connected_at, cal_username, cal_booking_url, cal_user_id,
                cal_event_slug, cal_default_event_type_id, cal_managed_webhook_id, slug, display_name
         FROM users WHERE token = ?`,
      )
      .bind(token)
      .first<Record<string, string | number | null>>();
    if (!row?.cal_oauth_access_token_enc) return json({ binding: null });
    return json({
      binding: {
        v: 1,
        accessTokenEnc: row.cal_oauth_access_token_enc,
        refreshTokenEnc: row.cal_oauth_refresh_token_enc ?? null,
        expiresAt: row.cal_oauth_expires_at ?? null,
        scope: row.cal_oauth_scope ?? null,
        connectedAt: row.cal_oauth_connected_at ?? null,
        calUsername: row.cal_username ?? null,
        calBookingUrl: row.cal_booking_url ?? null,
        calUserId: row.cal_user_id ?? null,
        calEventSlug: row.cal_event_slug ?? null,
        calDefaultEventTypeId: row.cal_default_event_type_id ?? null,
        managedWebhookId: row.cal_managed_webhook_id ?? null,
        slug: row.slug ?? null,
        displayName: row.display_name ?? null,
      },
    });
  }

  // POST /api/cal/oauth/binding — restore ciphertext onto current account
  if (path === "/api/cal/oauth/binding" && request.method === "POST") {
    const token = getNotaryToken(request, url);
    const user = await validateToken(db, token);
    if (!user) return json({ error: "Unauthorized" }, 401);
    const body = (await request.json().catch(() => null)) as {
      binding?: Record<string, unknown>;
    } | null;
    const b = body?.binding;
    if (!b || typeof b !== "object" || !b.accessTokenEnc) {
      return json({ error: "No OAuth binding in payload" }, 400);
    }
    try {
      await decryptToken(String(b.accessTokenEnc), env);
      if (b.refreshTokenEnc) await decryptToken(String(b.refreshTokenEnc), env);
    } catch {
      return json(
        {
          error:
            "OAuth binding cannot be decrypted on this host (different encryption key or corrupt backup). Connect Cal.com again.",
        },
        400,
      );
    }
    const username = b.calUsername ? String(b.calUsername).toLowerCase().trim() : null;
    const forcedSlug = b.slug
      ? String(b.slug).toLowerCase().trim()
      : username
        ? username
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/-+/g, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 48)
        : null;
    if (forcedSlug && isValidSlug(forcedSlug)) {
      const others = await db
        .prepare(
          `SELECT token FROM users WHERE token != ? AND (lower(slug) = ? OR lower(cal_username) = ?)`,
        )
        .bind(token, forcedSlug, username || forcedSlug)
        .all<{ token: string }>();
      for (const o of others.results || []) {
        await db
          .prepare(
            `UPDATE users SET slug = NULL, cal_username = NULL, cal_booking_url = NULL,
               cal_event_slug = NULL, cal_default_event_type_id = NULL, updated_at = ?
             WHERE token = ?`,
          )
          .bind(new Date().toISOString(), o.token)
          .run();
      }
    }
    const now = new Date().toISOString();
    await db
      .prepare(
        `UPDATE users SET
          cal_oauth_access_token_enc = ?, cal_oauth_refresh_token_enc = ?, cal_oauth_expires_at = ?,
          cal_oauth_scope = ?, cal_oauth_connected_at = ?, cal_username = ?, cal_booking_url = ?,
          cal_user_id = ?, cal_event_slug = ?, cal_default_event_type_id = ?,
          cal_managed_webhook_id = ?, slug = ?,
          display_name = COALESCE(NULLIF(display_name, ''), ?), updated_at = ?
         WHERE token = ?`,
      )
      .bind(
        String(b.accessTokenEnc),
        b.refreshTokenEnc ? String(b.refreshTokenEnc) : null,
        (b.expiresAt as string) || null,
        (b.scope as string) || null,
        (b.connectedAt as string) || now,
        username,
        (b.calBookingUrl as string) || (username ? `https://cal.com/${username}` : null),
        (b.calUserId as string) || null,
        (b.calEventSlug as string) || null,
        (b.calDefaultEventTypeId as number) ?? null,
        (b.managedWebhookId as string) || null,
        forcedSlug && isValidSlug(forcedSlug) ? forcedSlug : null,
        (b.displayName as string) || "Notary",
        now,
        token,
      )
      .run();
    return json({ ok: true, connected: true, username, slug: forcedSlug });
  }

  // GET /api/cal/oauth/start
  if (path === "/api/cal/oauth/start" && request.method === "GET") {
    if (!env.clientId || !env.clientSecret) {
      return json({ error: "OAuth is not configured on this host" }, 503);
    }
    const token = getNotaryToken(request, url);
    const user = await validateToken(db, token);
    if (!user) return json({ error: "Unauthorized" }, 401);
    const state = await createSignedState(token, env);
    const expiresAt = Date.now() + STATE_TTL_MS;
    try {
      await db
        .prepare(
          `INSERT OR REPLACE INTO nl_cal_states (state, user_id, origin, expires_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(state.slice(0, 200), token, "start", expiresAt)
        .run();
      await db
        .prepare(`DELETE FROM nl_cal_states WHERE expires_at < ?`)
        .bind(Date.now() - 1000)
        .run();
    } catch {
      /* signed state still works without DB mirror */
    }
    const authorizeUrl = new URL(CAL_AUTH_URL);
    authorizeUrl.searchParams.set("client_id", env.clientId);
    authorizeUrl.searchParams.set("redirect_uri", env.redirectUri);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("scope", env.scopes);
    return json({ authorizeUrl: authorizeUrl.toString(), state, redirectUri: env.redirectUri, scopes: env.scopes });
  }

  // GET /api/cal/oauth/callback
  if (path === "/api/cal/oauth/callback" && request.method === "GET") {
    const err = url.searchParams.get("error");
    if (err) {
      return settingsRedirect(request, url, {
        cal: "oauth_error",
        error: err,
      });
    }
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    if (!code || !state) {
      return settingsRedirect(request, url, { cal: "oauth_error", error: "missing_code_or_state" });
    }
    const signed = await verifySignedState(state, env);
    if (!signed || signed.exp < Date.now()) {
      return settingsRedirect(request, url, {
        cal: "oauth_error",
        error: "invalid_state",
        error_description: "Login session expired or already used. Tap Connect Cal.com again.",
      });
    }
    const userToken = signed.t;

    // One-use: mark state consumed; a second hit with the same state is a replay.
    let replay = false;
    try {
      const existing = await db
        .prepare(`SELECT state FROM nl_cal_states WHERE state = ?`)
        .bind(state.slice(0, 200))
        .first<{ state: string }>();
      if (existing) {
        replay = true;
      } else {
        await db
          .prepare(
            `INSERT INTO nl_cal_states (state, user_id, origin, expires_at) VALUES (?, ?, ?, ?)`,
          )
          .bind(state.slice(0, 200), userToken, "callback", Date.now() + STATE_TTL_MS)
          .run();
      }
    } catch {
      /* replay tracking best-effort; signed state still validated */
    }

    if (replay) {
      const row = await db
        .prepare(`SELECT cal_oauth_access_token_enc, cal_username FROM users WHERE token = ?`)
        .bind(userToken)
        .first<{ cal_oauth_access_token_enc: string | null; cal_username: string | null }>();
      if (row?.cal_oauth_access_token_enc) {
        return settingsRedirect(request, url, {
          cal: "connected",
          ...(row.cal_username ? { username: row.cal_username } : {}),
        });
      }
    }

    if (!(await validateToken(db, userToken))) {
      return settingsRedirect(request, url, {
        cal: "oauth_error",
        error: "invalid_user",
        error_description: "Account token no longer valid. Open Settings and try again.",
      });
    }

    try {
      const tokens = await exchangeCode(env, code);
      await storeTokens(db, userToken, env, tokens);
      let profile = { username: null as string | null, eventTypes: 0, reclaimed: false };
      try {
        profile = await applyProfileAndBookingUrl(db, userToken, tokens.access_token);
      } catch {
        /* tokens kept */
      }
      let webhookId: string | null = null;
      const secret = (cfg.CAL_WEBHOOK_SECRET || "").trim();
      if (secret) {
        webhookId = await ensureWebhook(
          db,
          userToken,
          tokens.access_token,
          `${requestOrigin(request, url)}/api/cal/webhook`,
          secret,
        );
      }
      return settingsRedirect(request, url, {
        cal: "connected",
        ...(profile.username ? { username: profile.username } : {}),
        ...(webhookId ? { webhook: "auto" } : { webhook: "pending" }),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "oauth_failed";
      const row = await db
        .prepare(`SELECT cal_oauth_access_token_enc, cal_username FROM users WHERE token = ?`)
        .bind(userToken)
        .first<{ cal_oauth_access_token_enc: string | null; cal_username: string | null }>();
      if (row?.cal_oauth_access_token_enc && /invalid_grant|already|used/i.test(msg)) {
        return settingsRedirect(request, url, {
          cal: "connected",
          ...(row.cal_username ? { username: row.cal_username } : {}),
        });
      }
      return settingsRedirect(request, url, {
        cal: "oauth_error",
        error: "exchange_failed",
        error_description: msg.slice(0, 200),
      });
    }
  }

  // POST /api/cal/oauth/disconnect
  if (path === "/api/cal/oauth/disconnect" && request.method === "POST") {
    const token = getNotaryToken(request, url);
    const user = await validateToken(db, token);
    if (!user) return json({ error: "Unauthorized" }, 401);
    try {
      const access = await getValidAccessToken(db, token, env);
      const row = await db
        .prepare(`SELECT cal_managed_webhook_id FROM users WHERE token = ?`)
        .bind(token)
        .first<{ cal_managed_webhook_id: string | null }>();
      if (access && row?.cal_managed_webhook_id) {
        await fetch(`${CAL_API}/webhooks/${row.cal_managed_webhook_id}`, {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${access}`,
            "cal-api-version": CAL_API_VERSION,
          },
        }).catch(() => null);
      }
    } catch {
      /* ignore */
    }
    await db
      .prepare(
        `UPDATE users SET
          cal_oauth_access_token_enc = NULL, cal_oauth_refresh_token_enc = NULL,
          cal_oauth_expires_at = NULL, cal_oauth_scope = NULL, cal_oauth_connected_at = NULL,
          cal_managed_webhook_id = NULL, updated_at = ?
         WHERE token = ?`,
      )
      .bind(new Date().toISOString(), token)
      .run();
    return json({ ok: true, connected: false });
  }

  // POST /api/cal/oauth/sync
  if (path === "/api/cal/oauth/sync" && request.method === "POST") {
    const token = getNotaryToken(request, url);
    const user = await validateToken(db, token);
    if (!user) return json({ error: "Unauthorized" }, 401);
    const access = await getValidAccessToken(db, token, env);
    if (!access) {
      return json({ error: "Not connected or token expired — reconnect Cal" }, 401);
    }
    try {
      const profile = await applyProfileAndBookingUrl(db, token, access);
      return json({ ok: true, ...profile });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : "Sync failed" }, 400);
    }
  }

  return json({ error: "Not found" }, 404);
}
