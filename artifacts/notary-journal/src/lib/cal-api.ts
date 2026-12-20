import { getSettings, saveSettings } from '@/lib/db';
import { apiPath } from '@/lib/app-path';
import { isNativePlatform } from '@/lib/nativePlatform';

let ensureInflight: Promise<{ token: string; name: string; email: string }> | null = null;

async function resolveNotaryToken(explicit?: string): Promise<string> {
  const t = explicit?.trim() || (await getSettings()).zoComputerToken?.trim();
  if (!t) {
    throw new Error(
      'No account token yet. Open Settings — your token is created automatically at the top under Cal scheduling setup.',
    );
  }
  return t;
}

/** Returns true if token exists on server; false if missing/401. */
export async function verifyNotaryToken(token: string): Promise<boolean> {
  const t = token.trim();
  if (!t) return false;
  const res = await fetch(apiPath('/api/me'), { headers: authHeaders(t) });
  return res.ok;
}

function authHeaders(token: string): HeadersInit {
  return {
    'Content-Type': 'application/json',
    'X-Notary-Token': token,
    Authorization: `Bearer ${token}`,
  };
}

/** Only the exact Cal.com OAuth authorize endpoint is allowed as a redirect target. */
const TRUSTED_CAL_AUTHORIZE_HOST = 'app.cal.com';
const TRUSTED_CAL_AUTHORIZE_PATH = '/auth/oauth2/authorize';

export function isTrustedCalAuthorizeUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.hostname !== TRUSTED_CAL_AUTHORIZE_HOST) return false;
  // URL normalizes explicit :443 to ""; any other port is rejected.
  if (u.port !== '') return false;
  if (u.pathname !== TRUSTED_CAL_AUTHORIZE_PATH) return false;
  return true;
}

/**
 * Read a JSON body from the Cal API without assuming success. HTML pages
 * (proxy/login/error pages) and non-JSON bodies become clear errors so the UI
 * can show availability instead of pretending a call worked.
 */
async function parseCalJsonResponse<T>(
  res: Response,
  label: string,
): Promise<{ data: T | null; errorMessage: string }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      data: null,
      errorMessage: res.ok
        ? `${label}: unexpected empty response from Cal service`
        : `${label} failed (${res.status})`,
    };
  }
  if (contentType.includes('text/html') || trimmed.startsWith('<')) {
    return {
      data: null,
      errorMessage: `${label}: Cal service returned an HTML page instead of JSON (unexpected response)`,
    };
  }
  try {
    return {
      data: JSON.parse(trimmed) as T,
      errorMessage: `${label} failed (${res.status})`,
    };
  } catch {
    return {
      data: null,
      errorMessage: `${label}: unexpected non-JSON response from Cal service`,
    };
  }
}

/** Defensive strip: even if the old API returns secrets, they never reach UI state. */
function stripCalSecrets<T extends object>(data: T): T {
  const out: Record<string, unknown> = { ...(data as Record<string, unknown>) };
  for (const key of [
    'webhookSecret',
    'platformWebhookSecret',
    'calWebhookSecret',
    'webhook_secret',
  ]) {
    delete out[key];
  }
  return out as T;
}

export type CalMeConfig = {
  slug: string | null;
  calBookingUrl: string | null;
  calUsername?: string | null;
  displayName: string;
  hasWebhookSecret: boolean;
  webhookPath: string;
};

export type PublicBookConfig = {
  displayName: string;
  calBookingUrl: string;
  calLink: string | null;
  slug: string;
};

export type CalBooking = {
  id: string;
  cal_uid: string;
  status: string;
  title: string | null;
  start_time: string;
  end_time: string | null;
  attendee_name: string | null;
  attendee_email: string | null;
  attendee_phone: string | null;
  location: string | null;
  price_cents: number | null;
  currency: string | null;
  journal_linked_at: string | null;
  dismissed_at: string | null;
  created_at: string;
};

export async function fetchPublicBook(slug: string): Promise<PublicBookConfig> {
  const res = await fetch(apiPath(`/api/book/${encodeURIComponent(slug)}`));
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { error?: string }).error || `Book page not found (${res.status})`);
  }
  return res.json() as Promise<PublicBookConfig>;
}

export async function registerNotaryAccount(body?: {
  name?: string;
  email?: string;
}): Promise<{ token: string; name: string; email: string }> {
  const res = await fetch(apiPath('/api/notary/register'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { error?: string }).error || `Register failed (${res.status})`);
  }
  const data = (await res.json()) as { token: string; name: string; email: string };
  return data;
}

async function persistNotaryToken(token: string): Promise<void> {
  const latest = await getSettings();
  await saveSettings({ ...latest, zoComputerToken: token });
}

/** Create or recover a server account for this device (deduped). */
export async function ensureNotaryAccount(body?: {
  name?: string;
  email?: string;
  /** Always register a fresh server user (old token stops working). */
  force?: boolean;
}): Promise<{ token: string; name: string; email: string }> {
  const settings = await getSettings();
  const existing = settings.zoComputerToken?.trim();
  if (!body?.force && existing && (await verifyNotaryToken(existing))) {
    return {
      token: existing,
      name: settings.notaryName?.trim() || 'Notary',
      email: settings.notaryEmail?.trim() || 'notary@localhost',
    };
  }
  if (existing) {
    await persistNotaryToken('');
  }
  if (body?.force) {
    const created = await registerNotaryAccount(body);
    await persistNotaryToken(created.token);
    return created;
  }
  if (!ensureInflight) {
    ensureInflight = registerNotaryAccount(body)
      .then(async (created) => {
        await persistNotaryToken(created.token);
        return created;
      })
      .finally(() => {
        ensureInflight = null;
      });
  }
  return ensureInflight;
}

/** Resolve a token that works on the server — register if missing/invalid. */
export async function resolveWorkingNotaryToken(body?: {
  name?: string;
  email?: string;
}): Promise<string> {
  const settings = await getSettings();
  const existing = settings.zoComputerToken?.trim();
  if (existing && (await verifyNotaryToken(existing))) {
    return existing;
  }
  const created = await ensureNotaryAccount(body);
  return created.token;
}

export type CalPlatformConfig = {
  webhookUrl: string;
  webhookPath: string;
};

/** Shared Cal webhook URL (same for all notaries on this host). Never returns secrets. */
export async function fetchCalPlatformConfig(): Promise<CalPlatformConfig> {
  const res = await fetch(apiPath('/api/cal/platform'));
  const { data, errorMessage } = await parseCalJsonResponse<
    Partial<CalPlatformConfig> & Record<string, unknown>
  >(res, 'Cal webhook config');
  if (!res.ok) throw new Error((data as { error?: string } | null)?.error || errorMessage);
  if (!data) throw new Error(errorMessage);
  const clean = stripCalSecrets(data);
  return {
    webhookUrl: typeof clean.webhookUrl === 'string' ? clean.webhookUrl : '',
    webhookPath:
      typeof clean.webhookPath === 'string' ? clean.webhookPath : '/api/cal/webhook',
  };
}

export async function getCalMe(authToken?: string): Promise<CalMeConfig> {
  const token = await resolveNotaryToken(authToken);
  const res = await fetch(apiPath('/api/me/cal'), { headers: authHeaders(token) });
  if (res.status === 401) throw new Error('Unauthorized: invalid account token');
  const { data, errorMessage } = await parseCalJsonResponse<
    CalMeConfig & { error?: string }
  >(res, 'Cal settings');
  if (!res.ok) throw new Error(data?.error || errorMessage);
  if (!data) return Promise.reject(new Error(errorMessage));
  return stripCalSecrets(data) as CalMeConfig;
}

export async function patchCalMe(
  body: {
    slug?: string;
    calBookingUrl?: string;
    calWebhookSecret?: string;
    displayName?: string;
  },
  authToken?: string,
): Promise<CalMeConfig & { ok: boolean }> {
  const token = await resolveNotaryToken(authToken);
  const res = await fetch(apiPath('/api/me/cal'), {
    method: 'PATCH',
    headers: authHeaders(token),
    body: JSON.stringify(body),
  });
  const { data, errorMessage } = await parseCalJsonResponse<
    CalMeConfig & { ok: boolean; error?: string }
  >(res, 'Cal save');
  if (!res.ok) {
    throw new Error(data?.error || errorMessage);
  }
  if (!data) throw new Error(errorMessage);
  return stripCalSecrets(data) as CalMeConfig & { ok: boolean };
}

export async function listBookings(opts?: {
  status?: string;
  limit?: number;
  cursor?: string;
}): Promise<{ bookings: CalBooking[]; nextCursor?: string | null }> {
  const token = await resolveNotaryToken();
  const q = new URLSearchParams();
  if (opts?.status) q.set('status', opts.status);
  if (opts?.limit) q.set('limit', String(opts.limit));
  if (opts?.cursor) q.set('cursor', opts.cursor);
  const qs = q.toString();
  const res = await fetch(apiPath(`/api/bookings${qs ? `?${qs}` : ''}`), {
    headers: authHeaders(token),
  });
  if (!res.ok) throw new Error('Failed to load bookings');
  const data = (await res.json()) as { bookings: CalBooking[]; nextCursor?: string | null };
  return { bookings: data.bookings || [], nextCursor: data.nextCursor };
}

export async function deleteBooking(id: string): Promise<void> {
  const token = await resolveNotaryToken();
  const res = await fetch(apiPath(`/api/bookings/${encodeURIComponent(id)}`), {
    method: 'DELETE',
    headers: authHeaders(token),
  });
  if (!res.ok && res.status !== 404) {
    throw new Error('Delete booking failed');
  }
}

export async function dismissBooking(id: string): Promise<void> {
  const token = await resolveNotaryToken();
  const res = await fetch(apiPath(`/api/bookings/${encodeURIComponent(id)}/dismiss`), {
    method: 'POST',
    headers: authHeaders(token),
  });
  if (!res.ok) throw new Error('Dismiss failed');
}

export async function markBookingJournalLinked(id: string): Promise<void> {
  const token = await resolveNotaryToken();
  const res = await fetch(
    apiPath(`/api/bookings/${encodeURIComponent(id)}/journal-linked`),
    { method: 'POST', headers: authHeaders(token) },
  );
  if (!res.ok) throw new Error('Link mark failed');
}

/** Server-side Cal OAuth ciphertext + profile for journal backup (same host). */
export type CalOAuthBinding = {
  v: number;
  accessTokenEnc: string;
  refreshTokenEnc?: string | null;
  expiresAt?: string | null;
  scope?: string | null;
  connectedAt?: string | null;
  calUsername?: string | null;
  calBookingUrl?: string | null;
  calUserId?: string | null;
  calEventSlug?: string | null;
  calDefaultEventTypeId?: number | null;
  managedWebhookId?: string | null;
  slug?: string | null;
  displayName?: string | null;
};

export async function fetchCalOAuthBinding(
  authToken?: string,
): Promise<CalOAuthBinding | null> {
  try {
    const token = await resolveNotaryToken(authToken);
    const res = await fetch(apiPath('/api/cal/oauth/binding'), {
      headers: authHeaders(token),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { binding?: CalOAuthBinding | null };
    return data.binding ?? null;
  } catch {
    return null;
  }
}

export async function restoreCalOAuthBinding(
  binding: CalOAuthBinding,
  authToken?: string,
): Promise<{ ok: boolean; username?: string | null }> {
  const token = await resolveNotaryToken(authToken);
  const res = await fetch(apiPath('/api/cal/oauth/binding'), {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ binding }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      (data as { error?: string }).error || `Restore OAuth failed (${res.status})`,
    );
  }
  return data as { ok: boolean; username?: string | null };
}

export type CalOAuthStatus = {
  oauthConfigured: boolean;
  connected: boolean;
  username: string | null;
  calUserId: string | null;
  calBookingUrl: string | null;
  slug: string | null;
  displayName: string | null;
  scope: string | null;
  connectedAt: string | null;
  expiresAt: string | null;
  managedWebhookId: string | null;
  redirectUri: string;
};

export async function getCalOAuthStatus(authToken?: string): Promise<CalOAuthStatus> {
  const token = await resolveNotaryToken(authToken);
  const res = await fetch(apiPath('/api/cal/oauth/status'), {
    headers: authHeaders(token),
  });
  if (res.status === 401) throw new Error('Unauthorized: invalid account token');
  const { data, errorMessage } = await parseCalJsonResponse<
    CalOAuthStatus & { error?: string }
  >(res, 'Cal OAuth status');
  if (!res.ok) throw new Error(data?.error || errorMessage);
  if (!data) throw new Error(errorMessage);
  return data;
}

export async function startCalOAuth(authToken?: string): Promise<{ authorizeUrl: string }> {
  const token = await resolveNotaryToken(authToken);
  // Native shell: request the native return target so the server stores the
  // PKCE verifier server-side (the WebView cookie jar is not shared with the
  // system browser that completes the callback).
  const startPath = isNativePlatform()
    ? '/api/cal/oauth/start?return=native'
    : '/api/cal/oauth/start';
  const res = await fetch(apiPath(startPath), {
    headers: authHeaders(token),
  });
  const { data, errorMessage } = await parseCalJsonResponse<
    { authorizeUrl?: string; error?: string }
  >(res, 'Cal OAuth start');
  if (!res.ok) {
    throw new Error(data?.error || errorMessage);
  }
  if (!data) throw new Error(errorMessage);
  const authorizeUrl = typeof data.authorizeUrl === 'string' ? data.authorizeUrl.trim() : '';
  if (!isTrustedCalAuthorizeUrl(authorizeUrl)) {
    throw new Error(
      'Cal OAuth server returned an untrusted or missing authorize URL — refusing to redirect.',
    );
  }
  return { authorizeUrl };
}

export async function disconnectCalOAuth(authToken?: string): Promise<void> {
  const token = await resolveNotaryToken(authToken);
  const res = await fetch(apiPath('/api/cal/oauth/disconnect'), {
    method: 'POST',
    headers: authHeaders(token),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data as { error?: string }).error || 'Disconnect failed');
  }
}

/** Whether the Connect button can be offered, with a clear reason when it cannot. */
export function calConnectAvailability(
  status: CalOAuthStatus | null,
  statusError?: string | null,
): { available: boolean; reason: string | null } {
  const err = statusError?.trim();
  if (err) {
    return { available: false, reason: err };
  }
  if (!status) {
    return {
      available: false,
      reason:
        'Cal connection status is unavailable right now. Manual Cal username/link setup still works below.',
    };
  }
  if (status.oauthConfigured !== true) {
    return {
      available: false,
      reason:
        'Cal connect is not available on this server right now (OAuth is not configured). Use the manual Cal username/link setup below.',
    };
  }
  return { available: true, reason: null };
}

export type CalCallbackOutcome = {
  outcome: 'connected' | 'not_connected' | 'error' | 'none';
  message?: string;
  username?: string | null;
};

/**
 * Resolve the OAuth redirect query string WITHOUT trusting it. A "connected"
 * flag only counts when the server status confirms an active connection.
 */
export function resolveCalCallbackOutcome(
  search: string,
  status: CalOAuthStatus | null,
): CalCallbackOutcome {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  const params = new URLSearchParams(raw);
  const calFlag = params.get('cal');
  if (calFlag === 'connected') {
    if (status?.connected === true) {
      return {
        outcome: 'connected',
        username: status.username ?? params.get('username') ?? null,
      };
    }
    return {
      outcome: 'not_connected',
      message:
        'Cal redirected back, but the server does not show an active connection. Reconnect Cal.com or use manual username/link setup.',
    };
  }
  if (calFlag === 'oauth_error') {
    return {
      outcome: 'error',
      message:
        params.get('error_description') || params.get('error') || 'Cal authorization failed',
    };
  }
  return { outcome: 'none' };
}
