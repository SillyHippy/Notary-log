import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  calConnectAvailability,
  fetchCalPlatformConfig,
  getCalOAuthStatus,
  isTrustedCalAuthorizeUrl,
  patchCalMe,
  resolveCalCallbackOutcome,
  startCalOAuth,
  type CalOAuthStatus,
} from './cal-api';

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

function htmlResponse(html = '<!doctype html><html><body>Login</body></html>') {
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

const connectedStatus: CalOAuthStatus = {
  oauthConfigured: true,
  connected: true,
  username: 'jane-notary',
  calUserId: '1',
  calBookingUrl: 'https://cal.com/jane-notary',
  slug: 'jane-notary',
  displayName: 'Jane',
  scope: 'PROFILE_READ',
  connectedAt: '2026-12-20T00:00:00.000Z',
  expiresAt: '2026-12-20T01:00:00.000Z',
  managedWebhookId: 'wh_1',
  redirectUri: 'https://notarylog.net/api/cal/oauth/callback',
};

const disconnectedStatus: CalOAuthStatus = {
  ...connectedStatus,
  connected: false,
  username: null,
  calUserId: null,
  calBookingUrl: null,
  slug: null,
  connectedAt: null,
  expiresAt: null,
  managedWebhookId: null,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('trusted Cal authorize endpoint', () => {
  it('accepts the exact https app.cal.com authorize endpoint with query params', () => {
    expect(
      isTrustedCalAuthorizeUrl(
        'https://app.cal.com/auth/oauth2/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fnotarylog.net%2Fapi%2Fcal%2Foauth%2Fcallback&state=xyz&scope=PROFILE_READ',
      ),
    ).toBe(true);
  });

  it('rejects non-Cal, non-https, credential-bearing, port-shifted and path-substituted URLs', () => {
    const bad = [
      '',
      '/auth/oauth2/authorize',
      'http://app.cal.com/auth/oauth2/authorize?x=1',
      'https://app.cal.com.evil.example/auth/oauth2/authorize',
      'https://evil.example/auth/oauth2/authorize',
      'https://api.cal.com/auth/oauth2/authorize',
      'https://cal.com/auth/oauth2/authorize',
      'https://app.cal.com/auth/oauth2/authorize/extra',
      'https://app.cal.com/auth/oauth2/authorize/../other',
      'https://app.cal.com/other/path',
      'https://user:pass@app.cal.com/auth/oauth2/authorize',
      'https://app.cal.com:8443/auth/oauth2/authorize',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ];
    for (const url of bad) {
      expect(isTrustedCalAuthorizeUrl(url), url).toBe(false);
    }
  });
});

describe('startCalOAuth validation and no retries', () => {
  it('refuses to return an untrusted authorize URL from the server payload', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ authorizeUrl: 'https://evil.example/phish' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(startCalOAuth('tok')).rejects.toThrow(/trusted Cal|authorize/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses an HTML response and does not retry', async () => {
    const fetchMock = vi.fn(async () => htmlResponse());
    vi.stubGlobal('fetch', fetchMock);
    await expect(startCalOAuth('tok')).rejects.toThrow(/HTML|unexpected/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns a trusted authorize URL unchanged', async () => {
    const trusted =
      'https://app.cal.com/auth/oauth2/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fnotarylog.net%2Fapi%2Fcal%2Foauth%2Fcallback&state=s';
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ authorizeUrl: trusted })));
    await expect(startCalOAuth('tok')).resolves.toEqual({ authorizeUrl: trusted });
  });
});

describe('OAuth status parsing', () => {
  it('rejects HTML with a clear availability error instead of pretending to be configured', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => htmlResponse()));
    await expect(getCalOAuthStatus('tok')).rejects.toThrow(/HTML|unexpected/i);
  });

  it('rejects non-JSON bodies', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('not json at all', {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          }),
      ),
    );
    await expect(getCalOAuthStatus('tok')).rejects.toThrow(/unexpected|JSON/i);
  });

  it('keeps oauthConfigured false as reported by the server', async () => {
    const status = { ...disconnectedStatus, oauthConfigured: false };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(status)));
    await expect(getCalOAuthStatus('tok')).resolves.toMatchObject({ oauthConfigured: false });
  });
});

describe('connect availability', () => {
  it('is unavailable with a clear reason when oauthConfigured is false', () => {
    const res = calConnectAvailability({ ...disconnectedStatus, oauthConfigured: false }, null);
    expect(res.available).toBe(false);
    expect(res.reason).toMatch(/not available|not configured|unavailable/i);
  });

  it('is unavailable with the failure reason when status failed (errors or HTML)', () => {
    const res = calConnectAvailability(null, 'Cal service returned an HTML page instead of JSON');
    expect(res.available).toBe(false);
    expect(res.reason).toMatch(/HTML/);
  });

  it('is available when oauthConfigured is true and status loaded', () => {
    expect(calConnectAvailability(disconnectedStatus, null).available).toBe(true);
  });
});

describe('callback outcome never trusts the query string', () => {
  it('does not report connected from ?cal=connected when server status is disconnected', () => {
    const res = resolveCalCallbackOutcome(
      '?cal=connected&username=spoofed&webhook=auto',
      disconnectedStatus,
    );
    expect(res.outcome).toBe('not_connected');
    expect(res.outcome).not.toBe('connected');
  });

  it('reports connected only when the server status confirms connected', () => {
    const res = resolveCalCallbackOutcome('?cal=connected&username=jane-notary', connectedStatus);
    expect(res.outcome).toBe('connected');
  });

  it('ignores a bare username query without cal=connected', () => {
    const res = resolveCalCallbackOutcome('?username=jane-notary', connectedStatus);
    expect(res.outcome).toBe('none');
  });

  it('surfaces server redirect errors', () => {
    const res = resolveCalCallbackOutcome(
      '?cal=oauth_error&error=access_denied&error_description=User+denied',
      connectedStatus,
    );
    expect(res.outcome).toBe('error');
    expect(res.message).toMatch(/User denied/);
  });
});

describe('secrets are never returned to the UI', () => {
  it('strips webhook secrets from the platform config payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          webhookUrl: 'https://notarylog.net/api/cal/webhook',
          webhookPath: '/api/cal/webhook',
          webhookSecret: 'SHARED-SECRET-VALUE',
          platformWebhookSecret: 'LEGACY-SECRET-VALUE',
        }),
      ),
    );
    const cfg = await fetchCalPlatformConfig();
    expect(cfg.webhookUrl).toBe('https://notarylog.net/api/cal/webhook');
    const serialized = JSON.stringify(cfg);
    expect(serialized).not.toContain('SHARED-SECRET-VALUE');
    expect(serialized).not.toContain('LEGACY-SECRET-VALUE');
    expect((cfg as Record<string, unknown>).webhookSecret).toBeUndefined();
    expect((cfg as Record<string, unknown>).platformWebhookSecret).toBeUndefined();
  });

  it('strips any secret fields returned by patchCalMe legacy API', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          ok: true,
          slug: 'jane',
          calUsername: 'jane',
          calBookingUrl: 'https://cal.com/jane',
          displayName: 'Jane',
          webhookPath: '/api/cal/webhook',
          platformWebhookSecret: 'OLD-SECRET',
          calWebhookSecret: 'OLD-USER-SECRET',
        }),
      ),
    );
    const res = await patchCalMe({ calBookingUrl: 'https://cal.com/jane' }, 'tok');
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('OLD-SECRET');
    expect(serialized).not.toContain('OLD-USER-SECRET');
    expect((res as Record<string, unknown>).platformWebhookSecret).toBeUndefined();
    expect((res as Record<string, unknown>).calWebhookSecret).toBeUndefined();
  });

  it('reports HTML on patchCalMe instead of throwing a generic parse error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => htmlResponse()));
    await expect(
      patchCalMe({ calBookingUrl: 'https://cal.com/jane' }, 'tok'),
    ).rejects.toThrow(/HTML|unexpected/i);
  });
});
