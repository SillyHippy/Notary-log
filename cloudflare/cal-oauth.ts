/**
 * Cal.com OAuth (Workers + D1) — isolated recovery implementation.
 *
 * Contract:
 *   handleCalOAuthRoutes(request, url, env): Promise<Response | null>
 *
 * Security properties:
 *  - Auth via X-Notary-Token only (no query token, no Authorization-only).
 *  - Strict request origin equal to the validated CAL_OAUTH_REDIRECT_URI origin.
 *  - Opaque single-use state rows in nl_cal_states (integer epoch ms expiry),
 *    bound to owner + fixed origin + web/native return choice, consumed atomically.
 *  - Tokens encrypted with Workers Web Crypto AES-GCM, AAD bound to owner + origin.
 *  - Per-owner webhook_secret stored on nl_cal_connections; never returned.
 *  - No legacy shared-secret copy; legacy flag is reported only as a boolean.
 */

const CAL_AUTH_URL = "https://app.cal.com/auth/oauth2/authorize";
const CAL_TOKEN_URL = "https://api.cal.com/v2/auth/oauth2/token";
const CAL_API = "https://api.cal.com/v2";
const CAL_API_VERSION = "2024-08-13";
const CAL_SCOPES =
  "PROFILE_READ EVENT_TYPE_READ BOOKING_READ WEBHOOK_READ WEBHOOK_WRITE";
const WEBHOOK_PATH = "/api/cal/webhook";
const WEBHOOK_TRIGGERS = [
  "BOOKING_CREATED",
  "BOOKING_CANCELLED",
  "BOOKING_RESCHEDULED",
  "BOOKING_REQUESTED",
  "BOOKING_REJECTED",
];
const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;
const REFRESH_LOCK_STALE_MS = 60 * 1000;
const RETURN_WEB = "web";
const RETURN_NATIVE = "native";
const NONCE_COOKIE = "nl_oauth_nonce";
const NONCE_COOKIE_PATH = "/api/cal/oauth";
const PKCE_METHOD = "S256";
export const CAL_OAUTH_NATIVE_RETURN_URL = "notarylog://oauth/return";

const RESERVED_SLUGS = new Set([
  "api",
  "book",
  "intake",
  "settings",
  "admin",
  "entry",
  "journal",
  "requests",
  "bookings",
  "reports",
  "privacy",
  "terms",
  "assets",
]);

export interface OAuthEnv {
  CAL_DB: D1Database;
  CAL_OAUTH_ENABLED?: string;
  CAL_OAUTH_REDIRECT_URI?: string;
  CAL_OAUTH_CLIENT_ID?: string;
  CAL_OAUTH_CLIENT_SECRET?: string;
  CAL_TOKEN_ENCRYPTION_KEY?: string;
  CAL_LEGACY_WEBHOOK_ENABLED?: string;
  CAL_OAUTH_ALLOWED_ORIGINS?: string;
}

type UserRow = {
  id: string;
  name: string;
  email: string;
  slug: string | null;
  cal_username: string | null;
  cal_booking_url: string | null;
  display_name: string | null;
};

type ConnectionRow = {
  user_id: string;
  provider_id: string;
  username: string;
  vault: string;
  webhook_secret: string;
  webhook_id: string;
  connected_at: string;
  expires_at: number | null;
  scope: string | null;
  refresh_lock: number;
};

type VaultData = {
  v: 2;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string | null;
  providerId: string;
  username: string;
  webhookId: string;
  webhookSecret: string;
  calBookingUrl: string;
  slug: string;
  connectedAt: string;
};

type ResolvedConfig = {
  enabled: boolean;
  configured: boolean;
  clientId: string;
  clientSecret: string;
  redirectUri: string | null;
  fixedOrigin: string | null;
  allowedOrigins: string[];
  keyBytes: Uint8Array | null;
  errors: string[];
};

class OAuthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function json(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function errorJson(
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Response {
  return json({ error, code, ...extra }, status, extraHeaders);
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(byteCount: number): string {
  const b = new Uint8Array(byteCount);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const b64 =
    input.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(verifier));
  return bytesToBase64Url(new Uint8Array(digest));
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function clearNonceCookie(): string {
  return `${NONCE_COOKIE}=; Path=${NONCE_COOKIE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

let stateSchemaReady: Promise<void> | null = null;

// Additive lazy migration for pre-existing D1 tables (fresh tables already have
// the columns via d1-cal-recovery.sql). Duplicate-column errors are ignored.
async function ensureStateSchema(env: OAuthEnv): Promise<void> {
  if (!stateSchemaReady) {
    stateSchemaReady = (async () => {
      for (const ddl of [
        "ALTER TABLE nl_cal_states ADD COLUMN nonce_hash TEXT",
        "ALTER TABLE nl_cal_states ADD COLUMN code_challenge TEXT",
        "ALTER TABLE nl_cal_states ADD COLUMN code_verifier TEXT",
      ]) {
        try {
          await env.CAL_DB.prepare(ddl).run();
        } catch {
          /* column already exists */
        }
      }
    })();
  }
  await stateSchemaReady;
}

type BrowserBinding = {
  ok: boolean;
  codeVerifier: string | null;
};

async function verifyBrowserBinding(
  cookieValue: string | null,
  expectedNonceHash: string | null,
  expectedChallenge: string | null,
): Promise<BrowserBinding> {
  const fail = { ok: false, codeVerifier: null } as const;
  if (!cookieValue) return fail;
  const dot = cookieValue.indexOf(".");
  if (dot <= 0) return fail;
  const nonce = cookieValue.slice(0, dot);
  const verifier = cookieValue.slice(dot + 1);
  if (!/^[0-9a-f]{64}$/.test(nonce)) return fail;
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(verifier)) return fail;
  if (!expectedNonceHash || !expectedChallenge) return fail;
  const nonceHash = await sha256Hex(nonce);
  if (!safeEqual(nonceHash, expectedNonceHash)) return fail;
  const challenge = await pkceChallenge(verifier);
  if (!safeEqual(challenge, expectedChallenge)) return fail;
  return { ok: true, codeVerifier: verifier };
}

function resolveConfig(env: OAuthEnv): ResolvedConfig {
  const errors: string[] = [];
  const enabled = env.CAL_OAUTH_ENABLED === "1";

  const clientId = (env.CAL_OAUTH_CLIENT_ID || "").trim();
  const clientSecret = (env.CAL_OAUTH_CLIENT_SECRET || "").trim();
  if (!clientId) errors.push("CAL_OAUTH_CLIENT_ID");
  if (!clientSecret) errors.push("CAL_OAUTH_CLIENT_SECRET");

  let redirectUri: string | null = null;
  let fixedOrigin: string | null = null;
  const redirectRaw = (env.CAL_OAUTH_REDIRECT_URI || "").trim();
  if (!redirectRaw) {
    errors.push("CAL_OAUTH_REDIRECT_URI");
  } else {
    try {
      const u = new URL(redirectRaw);
      const ok =
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        u.pathname.endsWith("/api/cal/oauth/callback");
      if (ok) {
        redirectUri = u.toString();
        fixedOrigin = u.origin;
      } else {
        errors.push("CAL_OAUTH_REDIRECT_URI");
      }
    } catch {
      errors.push("CAL_OAUTH_REDIRECT_URI");
    }
  }

  const keyRaw = (env.CAL_TOKEN_ENCRYPTION_KEY || "").trim();
  let keyBytes: Uint8Array | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(keyRaw)) {
    keyBytes = hexToBytes(keyRaw);
  } else {
    errors.push("CAL_TOKEN_ENCRYPTION_KEY");
  }

  const allowedOrigins = new Set<string>();
  if (fixedOrigin) allowedOrigins.add(fixedOrigin);
  // Native Capacitor WebView origins (Android https scheme, iOS capacitor scheme).
  allowedOrigins.add("https://app.notarylog.native");
  allowedOrigins.add("capacitor://app.notarylog.native");
  for (const extra of (env.CAL_OAUTH_ALLOWED_ORIGINS || "").split(",")) {
    const o = extra.trim();
    if (o) allowedOrigins.add(o);
  }

  return {
    enabled,
    configured: enabled && errors.length === 0,
    clientId,
    clientSecret,
    redirectUri,
    fixedOrigin,
    allowedOrigins: [...allowedOrigins],
    keyBytes,
    errors,
  };
}

function requestOriginAllowed(
  request: Request,
  url: URL,
  cfg: ResolvedConfig,
): boolean {
  if (!cfg.fixedOrigin) return false;
  if (url.origin !== cfg.fixedOrigin) return false;
  const originHeader = request.headers.get("Origin");
  if (originHeader && !cfg.allowedOrigins.includes(originHeader)) return false;
  return true;
}

async function authenticate(
  env: OAuthEnv,
  request: Request,
): Promise<UserRow | null> {
  const token = (request.headers.get("X-Notary-Token") || "").trim();
  if (!token) return null;
  return (
    (await env.CAL_DB.prepare(
      `SELECT id, name, email, slug, cal_username, cal_booking_url, display_name
       FROM users WHERE token = ?`,
    )
      .bind(token)
      .first<UserRow>()) || null
  );
}

function vaultAad(ownerId: string, origin: string): Uint8Array {
  return enc.encode(`nl-cal-oauth:v2|owner:${ownerId}|origin:${origin}`);
}

async function importVaultKey(keyBytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

async function encryptVault(
  key: CryptoKey,
  aad: Uint8Array,
  data: VaultData,
): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    enc.encode(JSON.stringify(data)),
  );
  const ctBytes = new Uint8Array(ct);
  const out = new Uint8Array(iv.length + ctBytes.length);
  out.set(iv, 0);
  out.set(ctBytes, iv.length);
  return bytesToBase64Url(out);
}

async function decryptVault(
  key: CryptoKey,
  aad: Uint8Array,
  payload: string,
): Promise<VaultData | null> {
  const raw = base64UrlToBytes(payload);
  if (!raw || raw.length < 12 + 16 + 2) return null;
  const iv = raw.subarray(0, 12);
  const ct = raw.subarray(12);
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      ct,
    );
    const parsed = JSON.parse(dec.decode(pt)) as Partial<VaultData>;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.v !== 2) return null;
    if (typeof parsed.accessToken !== "string" || !parsed.accessToken) {
      return null;
    }
    if (typeof parsed.providerId !== "string" || !parsed.providerId) {
      return null;
    }
    if (typeof parsed.username !== "string" || !parsed.username) {
      return null;
    }
    if (typeof parsed.webhookSecret !== "string") return null;
    return {
      v: 2,
      accessToken: parsed.accessToken,
      refreshToken:
        typeof parsed.refreshToken === "string" ? parsed.refreshToken : null,
      expiresAt:
        typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
          ? parsed.expiresAt
          : 0,
      scope: typeof parsed.scope === "string" ? parsed.scope : null,
      providerId: parsed.providerId,
      username: parsed.username,
      webhookId:
        typeof parsed.webhookId === "string" ? parsed.webhookId : "",
      webhookSecret: parsed.webhookSecret,
      calBookingUrl:
        typeof parsed.calBookingUrl === "string" &&
        parsed.calBookingUrl.startsWith("https://cal.com/")
          ? parsed.calBookingUrl
          : `https://cal.com/${parsed.username}`,
      slug: typeof parsed.slug === "string" ? parsed.slug : "",
      connectedAt:
        typeof parsed.connectedAt === "string" && parsed.connectedAt
          ? parsed.connectedAt
          : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function isValidSlug(slug: string): boolean {
  if (!slug || slug.length < 2 || slug.length > 48) return false;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(slug)) return false;
  if (RESERVED_SLUGS.has(slug)) return false;
  return true;
}

function slugifyUsername(username: string): string {
  return username
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
}

function normalizeCalUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const u = raw.trim().toLowerCase();
  if (!u || u.length > 64) return null;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(u)) return null;
  return u;
}

type TokenSet = {
  access_token: string;
  refresh_token: string | null;
  expires_in: number;
  scope: string | null;
};

type TokenBody = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  data?: TokenBody;
  error?: string;
  message?: string;
};

function unwrapTokenBody(body: TokenBody): TokenSet {
  const t = body.data && body.data.access_token ? body.data : body;
  if (!t.access_token) {
    throw new OAuthError(
      "Token response missing access_token",
      "exchange_failed",
      502,
    );
  }
  return {
    access_token: t.access_token,
    refresh_token:
      typeof t.refresh_token === "string" && t.refresh_token
        ? t.refresh_token
        : null,
    expires_in:
      typeof t.expires_in === "number" && t.expires_in > 0
        ? t.expires_in
        : 3600,
    scope: typeof t.scope === "string" ? t.scope : null,
  };
}

async function postToken(
  cfg: ResolvedConfig,
  payload: Record<string, unknown>,
  failureCode: "exchange_failed" | "refresh_failed",
): Promise<TokenSet> {
  let res: Response;
  try {
    res = await fetch(CAL_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new OAuthError("Cal token endpoint unreachable", failureCode, 502);
  }
  let body: TokenBody = {};
  try {
    body = (await res.json()) as TokenBody;
  } catch {
    body = {};
  }
  if (!res.ok) {
    const providerError =
      typeof body.error === "string"
        ? body.error
        : typeof body.message === "string"
          ? body.message
          : `Provider status ${res.status}`;
    throw new OAuthError(providerError, failureCode, res.status);
  }
  return unwrapTokenBody(body);
}

async function exchangeCode(
  cfg: ResolvedConfig,
  code: string,
  codeVerifier: string | null,
): Promise<TokenSet> {
  const payload: Record<string, unknown> = {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: "authorization_code",
    code,
    redirect_uri: cfg.redirectUri,
  };
  if (codeVerifier) payload.code_verifier = codeVerifier;
  return postToken(cfg, payload, "exchange_failed");
}

async function refreshTokens(
  cfg: ResolvedConfig,
  refreshToken: string,
): Promise<TokenSet> {
  return postToken(
    cfg,
    {
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    },
    "refresh_failed",
  );
}

function isInvalidGrant(err: unknown): boolean {
  if (!(err instanceof OAuthError)) return false;
  const text = `${err.code} ${err.message}`;
  return /invalid_grant|revoked|expired/i.test(text);
}

async function calApiGet(
  accessToken: string,
  path: string,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${CAL_API}${path}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "cal-api-version": CAL_API_VERSION,
        "Content-Type": "application/json",
      },
    });
  } catch {
    throw new OAuthError("Cal API unreachable", "provider_unreachable", 502);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new OAuthError(
      (body as { message?: string }).message ||
        `Cal API ${path} failed (${res.status})`,
      "provider_error",
      res.status,
    );
  }
  return body;
}

async function calApiPost(
  accessToken: string,
  path: string,
  payload: unknown,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${CAL_API}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "cal-api-version": CAL_API_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new OAuthError("Cal API unreachable", "provider_unreachable", 502);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new OAuthError(
      (body as { message?: string }).message ||
        `Cal API POST ${path} failed (${res.status})`,
      "provider_error",
      res.status,
    );
  }
  return body;
}

function extractProfile(body: unknown): {
  providerId: string;
  username: string;
  name: string | null;
} | null {
  const root = (body || {}) as {
    data?: Record<string, unknown>;
    id?: unknown;
    username?: unknown;
  };
  const d = (root.data || root) as Record<string, unknown>;
  const providerIdRaw = d.id ?? root.id;
  const providerId =
    providerIdRaw === undefined || providerIdRaw === null
      ? ""
      : String(providerIdRaw).trim();
  const username = normalizeCalUsername(d.username ?? root.username);
  const name = typeof d.name === "string" ? d.name : null;
  if (!providerId || !username) return null;
  return { providerId, username, name };
}

async function ensureWebhook(
  cfg: ResolvedConfig,
  accessToken: string,
  webhookSecret: string,
): Promise<string> {
  const webhookUrl = `${cfg.fixedOrigin}${WEBHOOK_PATH}`;
  const listed = (await calApiGet(accessToken, "/webhooks")) as {
    data?: Array<{ id?: string | number; subscriberUrl?: string }>;
  };
  const hooks = Array.isArray(listed.data) ? listed.data : [];
  const existing = hooks.find(
    (h) =>
      typeof h.subscriberUrl === "string" &&
      h.subscriberUrl.replace(/\/$/, "") === webhookUrl.replace(/\/$/, ""),
  );
  if (existing?.id != null) return String(existing.id);

  const created = (await calApiPost(accessToken, "/webhooks", {
    subscriberUrl: webhookUrl,
    secret: webhookSecret,
    active: true,
    triggers: WEBHOOK_TRIGGERS,
  })) as { data?: { id?: string | number }; id?: string | number };
  const idRaw = created.data?.id ?? created.id;
  if (idRaw == null) {
    throw new OAuthError(
      "Cal webhook response missing id",
      "webhook_failed",
      502,
    );
  }
  return String(idRaw);
}

async function deleteProviderWebhook(
  accessToken: string,
  webhookId: string,
): Promise<"deleted" | "failed"> {
  try {
    const res = await fetch(
      `${CAL_API}/webhooks/${encodeURIComponent(webhookId)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "cal-api-version": CAL_API_VERSION,
        },
      },
    );
    return res.ok || res.status === 404 ? "deleted" : "failed";
  } catch {
    return "failed";
  }
}

async function getConnection(
  env: OAuthEnv,
  userId: string,
): Promise<ConnectionRow | null> {
  return (
    (await env.CAL_DB.prepare(
      `SELECT user_id, provider_id, username, vault, webhook_secret, webhook_id,
              connected_at, expires_at, scope, refresh_lock
       FROM nl_cal_connections WHERE user_id = ?`,
    )
      .bind(userId)
      .first<ConnectionRow>()) || null
  );
}

async function findOwnershipConflict(
  env: OAuthEnv,
  ownerId: string,
  username: string,
  providerId: string,
  slug: string,
): Promise<string | null> {
  const conn = await env.CAL_DB.prepare(
    `SELECT user_id FROM nl_cal_connections
     WHERE user_id != ? AND (lower(username) = ? OR provider_id = ?) LIMIT 1`,
  )
    .bind(ownerId, username.toLowerCase(), providerId)
    .first<{ user_id: string }>();
  if (conn) return "username_taken";

  const user = await env.CAL_DB.prepare(
    `SELECT id FROM users
     WHERE id != ? AND (lower(cal_username) = ? OR lower(slug) = ?) LIMIT 1`,
  )
    .bind(ownerId, username.toLowerCase(), slug)
    .first<{ id: string }>();
  if (user) return "username_taken";
  return null;
}

async function writeConnection(
  env: OAuthEnv,
  ownerId: string,
  vault: VaultData,
  encryptedVault: string,
): Promise<boolean> {
  try {
    await env.CAL_DB.prepare(
      `INSERT INTO nl_cal_connections
        (user_id, provider_id, username, vault, webhook_secret, webhook_id,
         connected_at, expires_at, scope, refresh_lock)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(user_id) DO UPDATE SET
         provider_id = excluded.provider_id,
         username = excluded.username,
         vault = excluded.vault,
         webhook_secret = excluded.webhook_secret,
         webhook_id = excluded.webhook_id,
         connected_at = excluded.connected_at,
         expires_at = excluded.expires_at,
         scope = excluded.scope`,
    )
      .bind(
        ownerId,
        vault.providerId,
        vault.username,
        encryptedVault,
        vault.webhookSecret,
        vault.webhookId,
        vault.connectedAt,
        vault.expiresAt,
        vault.scope,
      )
      .run();

    await env.CAL_DB.prepare(
      `UPDATE users SET slug = ?, cal_username = ?, cal_booking_url = ?, updated_at = ?
       WHERE id = ?`,
    )
      .bind(
        vault.slug,
        vault.username,
        vault.calBookingUrl,
        new Date().toISOString(),
        ownerId,
      )
      .run();
    return true;
  } catch {
    return false;
  }
}

async function clearOwnerConnection(
  env: OAuthEnv,
  ownerId: string,
): Promise<void> {
  await env.CAL_DB.prepare(
    "DELETE FROM nl_cal_connections WHERE user_id = ?",
  )
    .bind(ownerId)
    .run();
}

function stateReturnTarget(state: string): typeof RETURN_WEB | typeof RETURN_NATIVE {
  const idx = state.lastIndexOf(".");
  const suffix = idx >= 0 ? state.slice(idx + 1) : "";
  return suffix === RETURN_NATIVE ? RETURN_NATIVE : RETURN_WEB;
}

async function consumeState(
  env: OAuthEnv,
  state: string,
  fixedOrigin: string,
): Promise<{
  userId: string;
  returnTarget: string;
  nonceHash: string | null;
  codeChallenge: string | null;
  codeVerifier: string | null;
} | null> {
  if (!state || state.length > 256) return null;
  const now = Date.now();
  const row = await env.CAL_DB.prepare(
    "SELECT user_id, origin, expires_at, nonce_hash, code_challenge, code_verifier FROM nl_cal_states WHERE state = ?",
  )
    .bind(state)
    .first<{
      user_id: string;
      origin: string;
      expires_at: number;
      nonce_hash: string | null;
      code_challenge: string | null;
      code_verifier: string | null;
    }>();
  if (!row) return null;
  const del = await env.CAL_DB.prepare(
    "DELETE FROM nl_cal_states WHERE state = ? AND expires_at > ?",
  )
    .bind(state, now)
    .run();
  if (!del.meta.changes) return null;
  if (row.origin !== fixedOrigin) return null;
  if (!Number.isFinite(row.expires_at) || row.expires_at <= now) return null;
  return {
    userId: row.user_id,
    returnTarget: stateReturnTarget(state),
    nonceHash: row.nonce_hash ?? null,
    codeChallenge: row.code_challenge ?? null,
    codeVerifier: row.code_verifier ?? null,
  };
}

function settingsErrorRedirect(
  cfg: ResolvedConfig,
  returnTarget: string,
  code: string,
): Response {
  const safeCode = code.replace(/[^a-z0-9_]/gi, "_").slice(0, 48) || "oauth_error";
  if (returnTarget === RETURN_NATIVE) {
    return redirect(
      `${CAL_OAUTH_NATIVE_RETURN_URL}?error=${encodeURIComponent(safeCode)}`,
    );
  }
  const loc = new URL(
    `${cfg.fixedOrigin || "https://invalid.invalid"}/settings`,
  );
  loc.searchParams.set("cal", "oauth_error");
  loc.searchParams.set("error", safeCode);
  return redirect(loc.toString());
}

function settingsSuccessRedirect(
  cfg: ResolvedConfig,
  returnTarget: string,
  username: string,
): Response {
  if (returnTarget === RETURN_NATIVE) {
    // App must re-fetch authenticated status; never infer success from URL.
    return redirect(`${CAL_OAUTH_NATIVE_RETURN_URL}?pending=1`);
  }
  const loc = new URL(`${cfg.fixedOrigin || "https://invalid.invalid"}/settings`);
  loc.searchParams.set("cal", "connected");
  if (username) loc.searchParams.set("username", username);
  loc.searchParams.set("webhook", "auto");
  return redirect(loc.toString());
}

async function getValidAccess(
  env: OAuthEnv,
  cfg: ResolvedConfig,
  ownerId: string,
  conn: ConnectionRow,
): Promise<
  | { ok: true; accessToken: string; vault: VaultData }
  | { ok: false; status: number; code: string; error: string; revoked?: boolean }
> {
  if (!cfg.keyBytes || !cfg.fixedOrigin) {
    return {
      ok: false,
      status: 503,
      code: "oauth_not_configured",
      error: "Cal OAuth is not configured",
    };
  }
  const key = await importVaultKey(cfg.keyBytes);
  const aad = vaultAad(ownerId, cfg.fixedOrigin);
  const vault = await decryptVault(key, aad, conn.vault);
  if (!vault) {
    return {
      ok: false,
      status: 409,
      code: "reconnect_required",
      error: "Stored Cal connection cannot be decrypted for this account. Reconnect Cal.com.",
    };
  }
  const now = Date.now();
  const effectiveExpiry =
    typeof conn.expires_at === "number" && Number.isFinite(conn.expires_at)
      ? conn.expires_at
      : vault.expiresAt;
  if (effectiveExpiry > now + REFRESH_SKEW_MS) {
    return { ok: true, accessToken: vault.accessToken, vault };
  }
  if (!vault.refreshToken) {
    return {
      ok: false,
      status: 409,
      code: "reconnect_required",
      error: "Cal connection expired. Reconnect Cal.com.",
    };
  }

  const lockVal = now;
  const lock = await env.CAL_DB.prepare(
    `UPDATE nl_cal_connections SET refresh_lock = ?
     WHERE user_id = ? AND (refresh_lock = 0 OR refresh_lock < ?)`,
  )
    .bind(lockVal, ownerId, now - REFRESH_LOCK_STALE_MS)
    .run();
  if (!lock.meta.changes) {
    return {
      ok: false,
      status: 409,
      code: "refresh_in_progress",
      error: "Cal token refresh already in progress. Retry shortly.",
    };
  }

  try {
    let tokens: TokenSet;
    try {
      tokens = await refreshTokens(cfg, vault.refreshToken);
    } catch (err) {
      if (isInvalidGrant(err)) {
        await clearOwnerConnection(env, ownerId);
        return {
          ok: false,
          status: 409,
          code: "reconnect_required",
          error: "Cal access was revoked. Reconnect Cal.com.",
          revoked: true,
        };
      }
      return {
        ok: false,
        status: 502,
        code: "refresh_failed",
        error: "Cal token refresh failed. Retry shortly.",
      };
    }
    const updated: VaultData = {
      ...vault,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || vault.refreshToken,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      scope: tokens.scope || vault.scope,
    };
    const encrypted = await encryptVault(key, aad, updated);
    await env.CAL_DB.prepare(
      `UPDATE nl_cal_connections SET vault = ?, expires_at = ?, scope = ?
       WHERE user_id = ?`,
    )
      .bind(encrypted, updated.expiresAt, updated.scope, ownerId)
      .run();
    return { ok: true, accessToken: updated.accessToken, vault: updated };
  } finally {
    await env.CAL_DB.prepare(
      `UPDATE nl_cal_connections SET refresh_lock = 0
       WHERE user_id = ? AND refresh_lock = ?`,
    )
      .bind(ownerId, lockVal)
      .run();
  }
}

async function handleStatus(
  env: OAuthEnv,
  cfg: ResolvedConfig,
  user: UserRow,
): Promise<Response> {
  const conn = await getConnection(env, user.id);
  return json({
    enabled: cfg.enabled,
    oauthEnabled: cfg.enabled,
    oauthConfigured: cfg.configured,
    configured: cfg.configured,
    provider: "cal.com",
    connected: !!conn,
    username: conn?.username || user.cal_username || null,
    calUserId: conn?.provider_id || null,
    calBookingUrl: user.cal_booking_url || null,
    slug: user.slug || null,
    displayName: user.display_name || user.name || null,
    scope: conn?.scope || null,
    connectedAt: conn?.connected_at || null,
    expiresAt: conn?.expires_at ?? null,
    managedWebhookId: conn?.webhook_id || null,
    webhookProvisioned: !!conn?.webhook_id,
    redirectUri: cfg.redirectUri,
    legacyWebhookEnabled: env.CAL_LEGACY_WEBHOOK_ENABLED === "1",
    returnChoices: [RETURN_WEB, RETURN_NATIVE],
    configErrors: cfg.enabled ? cfg.errors : [],
  });
}

async function handleStart(
  env: OAuthEnv,
  cfg: ResolvedConfig,
  user: UserRow,
  url: URL,
): Promise<Response> {
  if (!cfg.enabled) {
    return errorJson(503, "oauth_disabled", "Cal OAuth is disabled");
  }
  if (!cfg.configured) {
    return errorJson(
      503,
      "oauth_not_configured",
      "Cal OAuth is not configured",
      { missing: cfg.errors },
    );
  }
  const requested = url.searchParams.get("return");
  const returnTarget =
    requested === null || requested === "" ? RETURN_WEB : requested;
  if (returnTarget !== RETURN_WEB && returnTarget !== RETURN_NATIVE) {
    return errorJson(400, "invalid_return", "Invalid return target");
  }

  const now = Date.now();
  await ensureStateSchema(env);
  await env.CAL_DB.prepare("DELETE FROM nl_cal_states WHERE expires_at <= ?")
    .bind(now)
    .run();

  // Browser binding: high-entropy nonce + PKCE verifier live only in the
  // HttpOnly cookie; the state row stores SHA-256(nonce) and S256(verifier).
  // Native flows (Capacitor shell) cannot use the cookie: the WebView cookie
  // jar is not shared with the system browser that completes the callback, so
  // the verifier is stored server-side and the state row carries NULL
  // nonce_hash to mark the native flow (still one-use + user-bound + TTL).
  const nativeFlow = returnTarget === RETURN_NATIVE;
  const nonce = randomHex(32);
  const nonceHash = await sha256Hex(nonce);
  const codeVerifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const codeChallenge = await pkceChallenge(codeVerifier);

  const state = `${randomHex(24)}.${returnTarget}`;
  await env.CAL_DB.prepare(
    "INSERT INTO nl_cal_states (state, user_id, origin, expires_at, nonce_hash, code_challenge, code_verifier) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      state,
      user.id,
      cfg.fixedOrigin,
      now + STATE_TTL_MS,
      nativeFlow ? null : nonceHash,
      codeChallenge,
      nativeFlow ? codeVerifier : null,
    )
    .run();

  const authorize = new URL(CAL_AUTH_URL);
  authorize.searchParams.set("client_id", cfg.clientId);
  authorize.searchParams.set("redirect_uri", cfg.redirectUri || "");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("scope", CAL_SCOPES);
  authorize.searchParams.set("code_challenge", codeChallenge);
  authorize.searchParams.set("code_challenge_method", PKCE_METHOD);

  const cookie = `${NONCE_COOKIE}=${nonce}.${codeVerifier}; Path=${NONCE_COOKIE_PATH}; Max-Age=${Math.floor(
    STATE_TTL_MS / 1000,
  )}; HttpOnly; Secure; SameSite=Lax`;

  return json(
    {
      authorizeUrl: authorize.toString(),
      redirectUri: cfg.redirectUri,
      scopes: CAL_SCOPES,
      returnTarget,
    },
    200,
    nativeFlow ? {} : { "Set-Cookie": cookie },
  );
}

async function handleCallback(
  env: OAuthEnv,
  cfg: ResolvedConfig,
  request: Request,
  url: URL,
): Promise<Response> {
  if (!cfg.enabled) {
    return errorJson(503, "oauth_disabled", "Cal OAuth is disabled");
  }
  if (!cfg.configured || !cfg.fixedOrigin || !cfg.keyBytes) {
    return errorJson(
      503,
      "oauth_not_configured",
      "Cal OAuth is not configured",
    );
  }

  const state = url.searchParams.get("state") || "";
  const providerError = url.searchParams.get("error");
  const code = url.searchParams.get("code") || "";

  if (!state) return settingsErrorRedirect(cfg, RETURN_WEB, "missing_state");
  const consumed = await consumeState(env, state, cfg.fixedOrigin);
  if (!consumed) {
    return settingsErrorRedirect(cfg, RETURN_WEB, "invalid_state");
  }
  const returnTarget = consumed.returnTarget;

  // Fail closed: web flows require the same browser that started the flow
  // (nonce cookie hash) and the PKCE verifier from that cookie. Native flows
  // (nonce_hash NULL, started from the Capacitor shell) complete in the system
  // browser or via App Links — a different cookie jar — so the verifier is
  // read from the consumed state row instead. The state row is already consumed
  // above, so a rejected or completed callback cannot be replayed.
  let codeVerifier: string | null;
  if (consumed.nonceHash === null) {
    codeVerifier = consumed.codeVerifier;
    if (!codeVerifier) {
      return errorJson(400, "invalid_state", "OAuth native binding missing");
    }
  } else {
    const binding = await verifyBrowserBinding(
      readCookie(request, NONCE_COOKIE),
      consumed.nonceHash,
      consumed.codeChallenge,
    );
    if (!binding.ok || !binding.codeVerifier) {
      return errorJson(400, "invalid_nonce", "OAuth browser binding check failed");
    }
    codeVerifier = binding.codeVerifier;
  }

  if (providerError) {
    return settingsErrorRedirect(cfg, returnTarget, "provider_denied");
  }
  if (!code) {
    return settingsErrorRedirect(cfg, returnTarget, "missing_code");
  }

  const user = await env.CAL_DB.prepare(
    "SELECT id FROM users WHERE id = ?",
  )
    .bind(consumed.userId)
    .first<{ id: string }>();
  if (!user) {
    return settingsErrorRedirect(cfg, returnTarget, "invalid_user");
  }

  let stage = "exchange_failed";
  try {
    const tokens = await exchangeCode(cfg, code, codeVerifier);

    stage = "profile_failed";
    const me = await calApiGet(tokens.access_token, "/me");
    const profile = extractProfile(me);
    if (!profile) {
      return settingsErrorRedirect(cfg, returnTarget, "profile_failed");
    }
    const slug = slugifyUsername(profile.username);
    if (!isValidSlug(slug)) {
      return settingsErrorRedirect(cfg, returnTarget, "profile_unusable");
    }

    const conflict = await findOwnershipConflict(
      env,
      user.id,
      profile.username,
      profile.providerId,
      slug,
    );
    if (conflict) {
      return settingsErrorRedirect(cfg, returnTarget, conflict);
    }

    const existing = await getConnection(env, user.id);
    const webhookSecret =
      existing?.webhook_secret && existing.webhook_secret.length >= 16
        ? existing.webhook_secret
        : randomHex(32);

    stage = "webhook_failed";
    let webhookId = existing?.webhook_id || "";
    if (!webhookId) {
      webhookId = await ensureWebhook(cfg, tokens.access_token, webhookSecret);
    }

    const connectedAt = existing?.connected_at || new Date().toISOString();
    const vault: VaultData = {
      v: 2,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      scope: tokens.scope || CAL_SCOPES,
      providerId: profile.providerId,
      username: profile.username,
      webhookId,
      webhookSecret,
      calBookingUrl: `https://cal.com/${profile.username}`,
      slug,
      connectedAt,
    };
    const key = await importVaultKey(cfg.keyBytes);
    const encrypted = await encryptVault(
      key,
      vaultAad(user.id, cfg.fixedOrigin),
      vault,
    );

    const saved = await writeConnection(env, user.id, vault, encrypted);
    if (!saved) {
      return settingsErrorRedirect(cfg, returnTarget, "username_taken");
    }
    return settingsSuccessRedirect(cfg, returnTarget, profile.username);
  } catch {
    return settingsErrorRedirect(cfg, returnTarget, stage);
  }
}

async function handleSync(
  env: OAuthEnv,
  cfg: ResolvedConfig,
  user: UserRow,
): Promise<Response> {
  if (!cfg.enabled) {
    return errorJson(503, "oauth_disabled", "Cal OAuth is disabled");
  }
  if (!cfg.configured || !cfg.fixedOrigin || !cfg.keyBytes) {
    return errorJson(
      503,
      "oauth_not_configured",
      "Cal OAuth is not configured",
    );
  }
  const conn = await getConnection(env, user.id);
  if (!conn) {
    return errorJson(409, "not_connected", "Cal is not connected");
  }

  const access = await getValidAccess(env, cfg, user.id, conn);
  if (!access.ok) {
    return errorJson(access.status, access.code, access.error);
  }

  let stage = "profile_failed";
  try {
    const me = await calApiGet(access.accessToken, "/me");
    const profile = extractProfile(me);
    if (!profile) return errorJson(502, "profile_failed", "Cal profile unavailable");
    const slug = slugifyUsername(profile.username);
    if (!isValidSlug(slug)) {
      return errorJson(409, "reconnect_required", "Cal username cannot be used as a slug");
    }
    const conflict = await findOwnershipConflict(
      env,
      user.id,
      profile.username,
      profile.providerId,
      slug,
    );
    if (conflict) {
      return errorJson(409, "reconnect_required", "Cal username belongs to another account");
    }

    stage = "webhook_failed";
    const webhookSecret =
      access.vault.webhookSecret || conn.webhook_secret || randomHex(32);
    let webhookId = conn.webhook_id || access.vault.webhookId || "";
    if (!webhookId) {
      webhookId = await ensureWebhook(cfg, access.accessToken, webhookSecret);
    }

    const vault: VaultData = {
      ...access.vault,
      providerId: profile.providerId,
      username: profile.username,
      webhookId,
      webhookSecret,
      calBookingUrl: `https://cal.com/${profile.username}`,
      slug,
      connectedAt: access.vault.connectedAt,
    };
    const key = await importVaultKey(cfg.keyBytes);
    const encrypted = await encryptVault(
      key,
      vaultAad(user.id, cfg.fixedOrigin),
      vault,
    );
    const saved = await writeConnection(env, user.id, vault, encrypted);
    if (!saved) {
      return errorJson(409, "reconnect_required", "Cal username belongs to another account");
    }
    return json({
      ok: true,
      username: profile.username,
      calUserId: profile.providerId,
      calBookingUrl: vault.calBookingUrl,
      slug,
      webhook: { id: webhookId, provisioned: true },
    });
  } catch (err) {
    if (err instanceof OAuthError) {
      return errorJson(
        err.status >= 400 && err.status < 600 ? 502 : 502,
        stage === "webhook_failed" ? "webhook_failed" : stage,
        "Cal provider request failed",
      );
    }
    return errorJson(502, stage, "Cal sync failed");
  }
}

async function handleDisconnect(
  env: OAuthEnv,
  cfg: ResolvedConfig,
  user: UserRow,
): Promise<Response> {
  if (!cfg.enabled) {
    return errorJson(503, "oauth_disabled", "Cal OAuth is disabled");
  }
  const conn = await getConnection(env, user.id);
  if (!conn) {
    return json({
      ok: true,
      connected: false,
      cleanup: { webhook: "not_connected" },
      providerCleanup: { webhook: "not_connected" },
    });
  }

  let cleanup: { webhook: "deleted" | "failed" | "none" } = {
    webhook: conn.webhook_id ? "failed" : "none",
  };
  if (conn.webhook_id && cfg.keyBytes && cfg.fixedOrigin) {
    try {
      const key = await importVaultKey(cfg.keyBytes);
      const vault = await decryptVault(
        key,
        vaultAad(user.id, cfg.fixedOrigin),
        conn.vault,
      );
      if (vault) {
        let accessToken = vault.accessToken;
        if (vault.expiresAt <= Date.now() + REFRESH_SKEW_MS && vault.refreshToken && cfg.configured) {
          try {
            const refreshed = await refreshTokens(cfg, vault.refreshToken);
            accessToken = refreshed.access_token;
          } catch {
            /* fall through with existing access token */
          }
        }
        cleanup = {
          webhook: await deleteProviderWebhook(accessToken, conn.webhook_id),
        };
      }
    } catch {
      cleanup = { webhook: "failed" };
    }
  }

  await clearOwnerConnection(env, user.id);
  return json({
    ok: true,
    connected: false,
    cleanup,
    providerCleanup: cleanup,
  });
}

async function handleBindingGet(
  env: OAuthEnv,
  cfg: ResolvedConfig,
  user: UserRow,
): Promise<Response> {
  if (!cfg.enabled) {
    return errorJson(503, "oauth_disabled", "Cal OAuth is disabled");
  }
  if (!cfg.keyBytes || !cfg.fixedOrigin) {
    return errorJson(
      503,
      "oauth_not_configured",
      "Cal OAuth is not configured",
    );
  }
  const conn = await getConnection(env, user.id);
  if (!conn) return json({ binding: null });
  return json({
    binding: {
      v: 2,
      origin: cfg.fixedOrigin,
      wrapped: conn.vault,
    },
  });
}

async function handleBindingPost(
  env: OAuthEnv,
  cfg: ResolvedConfig,
  user: UserRow,
  request: Request,
): Promise<Response> {
  if (!cfg.enabled) {
    return errorJson(503, "oauth_disabled", "Cal OAuth is disabled");
  }
  if (!cfg.keyBytes || !cfg.fixedOrigin) {
    return errorJson(
      503,
      "oauth_not_configured",
      "Cal OAuth is not configured",
    );
  }
  let body: { binding?: { v?: unknown; origin?: unknown; wrapped?: unknown } };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return errorJson(400, "invalid_request", "Invalid JSON");
  }
  const b = body?.binding;
  const reconnect = () =>
    errorJson(
      409,
      "reconnect_required",
      "Cal backup binding is incompatible with this account or environment. Reconnect Cal.com; journal data was not changed.",
    );

  if (
    !b ||
    typeof b !== "object" ||
    b.v !== 2 ||
    typeof b.origin !== "string" ||
    b.origin !== cfg.fixedOrigin ||
    typeof b.wrapped !== "string" ||
    !b.wrapped
  ) {
    return reconnect();
  }

  const key = await importVaultKey(cfg.keyBytes);
  const vault = await decryptVault(
    key,
    vaultAad(user.id, cfg.fixedOrigin),
    b.wrapped,
  );
  if (!vault) return reconnect();

  const username = normalizeCalUsername(vault.username);
  if (!username) return reconnect();
  const slug = slugifyUsername(username);
  if (!isValidSlug(slug) || slug !== vault.slug) {
    if (!isValidSlug(slug)) return reconnect();
  }
  if (!vault.accessToken || !vault.providerId || !vault.webhookSecret) {
    return reconnect();
  }

  const conflict = await findOwnershipConflict(
    env,
    user.id,
    username,
    vault.providerId,
    slug,
  );
  if (conflict) return reconnect();

  const normalized: VaultData = {
    ...vault,
    username,
    slug,
    calBookingUrl: vault.calBookingUrl.startsWith("https://cal.com/")
      ? vault.calBookingUrl
      : `https://cal.com/${username}`,
  };
  const encrypted = await encryptVault(
    key,
    vaultAad(user.id, cfg.fixedOrigin),
    normalized,
  );
  const saved = await writeConnection(env, user.id, normalized, encrypted);
  if (!saved) return reconnect();
  return json({
    ok: true,
    connected: true,
    restored: true,
    username,
    slug,
  });
}

function methodNotAllowed(allow: string): Response {
  return errorJson(405, "method_not_allowed", "Method not allowed", {}, { Allow: allow });
}

/**
 * Handle /api/cal/oauth/* routes. Returns null for non-OAuth paths.
 * Parent worker handles dispatch, no-store headers and legacy webhook fallback.
 */
export async function handleCalOAuthRoutes(
  request: Request,
  url: URL,
  env: OAuthEnv,
): Promise<Response | null> {
  const path = url.pathname;
  const isOAuthPath = path === "/api/cal/oauth" || path.startsWith("/api/cal/oauth/");
  if (!isOAuthPath) return null;

  if (!env || !env.CAL_DB) {
    return errorJson(503, "storage_not_configured", "Storage not configured");
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  const cfg = resolveConfig(env);
  if (!cfg.fixedOrigin) {
    // No fixed origin yet: only status (authenticated) and typed config errors.
    if (path === "/api/cal/oauth/status") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      const user = await authenticate(env, request);
      if (!user) return errorJson(401, "unauthorized", "Unauthorized");
      return handleStatus(env, cfg, user);
    }
    if (path === "/api/cal/oauth/start" || path === "/api/cal/oauth/callback") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return errorJson(
        503,
        "oauth_not_configured",
        "Cal OAuth is not configured",
        { missing: cfg.errors },
      );
    }
    if (
      path === "/api/cal/oauth/sync" ||
      path === "/api/cal/oauth/disconnect" ||
      path === "/api/cal/oauth/binding"
    ) {
      const user = await authenticate(env, request);
      if (!user) return errorJson(401, "unauthorized", "Unauthorized");
      return errorJson(
        503,
        "oauth_not_configured",
        "Cal OAuth is not configured",
        { missing: cfg.errors },
      );
    }
    return errorJson(404, "not_found", "Not found");
  }

  // The callback is a top-level browser navigation produced by Cal.com's
  // redirect (Origin: https://app.cal.com, or none). It must be handled
  // before the origin allowlist: its own protections are the signed one-use
  // state (user-bound, TTL) plus PKCE. The gate protects the token-
  // authenticated API routes below.
  if (path === "/api/cal/oauth/callback") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const res = await handleCallback(env, cfg, request, url);
    res.headers.append("Set-Cookie", clearNonceCookie());
    return res;
  }

  if (!requestOriginAllowed(request, url, cfg)) {
    return errorJson(403, "invalid_origin", "Request origin not allowed");
  }

  const method = request.method;

  if (path === "/api/cal/oauth/status") {
    if (method !== "GET") return methodNotAllowed("GET");
    const user = await authenticate(env, request);
    if (!user) return errorJson(401, "unauthorized", "Unauthorized");
    return handleStatus(env, cfg, user);
  }

  if (path === "/api/cal/oauth/start") {
    if (method !== "GET") return methodNotAllowed("GET");
    const user = await authenticate(env, request);
    if (!user) return errorJson(401, "unauthorized", "Unauthorized");
    return handleStart(env, cfg, user, url);
  }

  if (path === "/api/cal/oauth/sync") {
    if (method !== "POST") return methodNotAllowed("POST");
    const user = await authenticate(env, request);
    if (!user) return errorJson(401, "unauthorized", "Unauthorized");
    return handleSync(env, cfg, user);
  }

  if (path === "/api/cal/oauth/disconnect") {
    if (method !== "POST") return methodNotAllowed("POST");
    const user = await authenticate(env, request);
    if (!user) return errorJson(401, "unauthorized", "Unauthorized");
    return handleDisconnect(env, cfg, user);
  }

  if (path === "/api/cal/oauth/binding") {
    if (method === "GET") {
      const user = await authenticate(env, request);
      if (!user) return errorJson(401, "unauthorized", "Unauthorized");
      return handleBindingGet(env, cfg, user);
    }
    if (method === "POST") {
      const user = await authenticate(env, request);
      if (!user) return errorJson(401, "unauthorized", "Unauthorized");
      return handleBindingPost(env, cfg, user, request);
    }
    return methodNotAllowed("GET, POST");
  }

  return errorJson(404, "not_found", "Not found");
}
