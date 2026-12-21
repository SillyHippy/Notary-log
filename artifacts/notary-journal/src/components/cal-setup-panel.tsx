import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Copy,
  ExternalLink,
  Loader2,
  Save,
  ShieldCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useToast } from '@/hooks/use-toast';
import { publicOriginPath } from '@/lib/app-path';
import { parseCalBookingUrl } from '@/lib/cal-link';
import {
  calConnectAvailability,
  ensureNotaryAccount,
  getCalMe,
  getCalOAuthStatus,
  isTrustedCalAuthorizeUrl,
  patchCalMe,
  resolveCalCallbackOutcome,
  resolveWorkingNotaryToken,
  startCalOAuth,
  disconnectCalOAuth,
  verifyNotaryToken,
  type CalOAuthStatus,
} from '@/lib/cal-api';
import { getSettings, saveSettings } from '@/lib/db';
import { isNativePlatform } from '@/lib/nativePlatform';

type StepState = 'done' | 'current' | 'upcoming';

function StepIcon({ state }: { state: StepState }) {
  if (state === 'done') return <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0" />;
  if (state === 'current') return <Circle className="h-5 w-5 text-primary shrink-0 fill-primary/20" />;
  return <Circle className="h-5 w-5 text-muted-foreground/40 shrink-0" />;
}

export const CAL_SETUP_SECTION_ID = 'cal-setup';
export const CAL_SETUP_COLLAPSE_MIGRATION_KEY = 'notary-cal-setup-collapse-v1';
export const SETTINGS_COLLAPSE_MIGRATION_V2_KEY = 'notary-settings-collapse-v2';
const COLLAPSED_SECTIONS_LS_KEY = 'notary-settings-collapsed';

/**
 * Owner-approved default layout (2026-12-21): core working sections stay open
 * (data-integrity, backup-restore, notary-profile — not seeded here); set-once
 * sections default collapsed on Cal hosts.
 */
export const DEFAULT_COLLAPSED_SECTIONS: readonly string[] = [
  CAL_SETUP_SECTION_ID,
  'cal-scheduling',
  'client-intake',
  'journal-compliance',
  'security-appearance',
  'default-fees',
  'stamp-fee',
  'seal-logo',
];

function readCollapsedSections(): string[] {
  try {
    const saved = localStorage.getItem(COLLAPSED_SECTIONS_LS_KEY);
    return saved ? (JSON.parse(saved) as string[]) : [];
  } catch {
    return [];
  }
}

/**
 * One-time migrations on Cal hosts (localStorage keys:
 * notary-settings-collapse-v2, notary-cal-setup-collapse-v1):
 * v2 seeds the owner-approved default-collapsed layout once — safe to call on
 * every load: acts only once, adds ids without removing user choices, and
 * never acts when calHost is false.
 */
export function seedCalSetupDefaultCollapsed(calHost: boolean): string[] {
  try {
    if (!calHost) return readCollapsedSections();
    const ids = readCollapsedSections();
    if (!localStorage.getItem(SETTINGS_COLLAPSE_MIGRATION_V2_KEY)) {
      localStorage.setItem(SETTINGS_COLLAPSE_MIGRATION_V2_KEY, '1');
      // Mark the v1 migration done too: cal-setup is in the v2 set, and the
      // v1 branch must never re-collapse a card the user expanded later.
      localStorage.setItem(CAL_SETUP_COLLAPSE_MIGRATION_KEY, '1');
      for (const id of DEFAULT_COLLAPSED_SECTIONS) {
        if (!ids.includes(id)) ids.push(id);
      }
      localStorage.setItem(COLLAPSED_SECTIONS_LS_KEY, JSON.stringify(ids));
      return ids;
    }
    if (!localStorage.getItem(CAL_SETUP_COLLAPSE_MIGRATION_KEY)) {
      localStorage.setItem(CAL_SETUP_COLLAPSE_MIGRATION_KEY, '1');
      if (!ids.includes(CAL_SETUP_SECTION_ID)) ids.push(CAL_SETUP_SECTION_ID);
      localStorage.setItem(COLLAPSED_SECTIONS_LS_KEY, JSON.stringify(ids));
    }
    return ids;
  } catch {
    return [];
  }
}

/** Pure toggle helper: add/remove `id` in the collapsed-ids list. */
export function applySectionToggle(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
}

export type CalSetupCardShellProps = {
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  children?: ReactNode;
};

/**
 * Card shell matching the collapsible cards in settings.tsx (title +
 * chevron button header row, body hidden when collapsed). When both
 * collapse props are absent, renders exactly like the original panel card.
 */
export function CalSetupCardShell({ collapsed, onToggleCollapse, children }: CalSetupCardShellProps) {
  const collapsible = typeof collapsed === 'boolean' && typeof onToggleCollapse === 'function';
  const isCollapsed = collapsible && collapsed;
  return (
    <Card className="border-primary/30">
      <CardHeader>
        <div
          className={collapsible ? 'flex items-center justify-between w-full cursor-pointer' : undefined}
          onClick={collapsible ? onToggleCollapse : undefined}
          data-testid={collapsible ? 'cal-setup-card-header' : undefined}
        >
          <CardTitle className="flex items-center gap-2">
            <Calendar className="w-5 h-5 text-primary" />
            Cal scheduling setup
          </CardTitle>
          {collapsible && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={(e) => {
                e.stopPropagation();
                onToggleCollapse?.();
              }}
              data-testid="button-cal-setup-collapse"
            >
              {collapsed ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
            </Button>
          )}
        </div>
        {!isCollapsed && (
          <CardDescription>
            Your account token is created automatically on this device. Each notary gets their own
            token — bookings only show for the Cal username you link below.
          </CardDescription>
        )}
      </CardHeader>
      {!isCollapsed && (
        <CardContent className="space-y-6 min-w-0">{children}</CardContent>
      )}
    </Card>
  );
}

type CalSetupPanelProps = {
  onTokenChange?: (token: string) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
};

export function CalSetupPanel({ onTokenChange, collapsed, onToggleCollapse }: CalSetupPanelProps) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [token, setToken] = useState('');
  const [accountReady, setAccountReady] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [calInput, setCalInput] = useState('');
  const [calUsername, setCalUsername] = useState('');
  const [bookSlug, setBookSlug] = useState('');
  const [oauth, setOauth] = useState<CalOAuthStatus | null>(null);
  const [oauthStatusError, setOauthStatusError] = useState<string | null>(null);
  const [oauthBusy, setOauthBusy] = useState(false);

  const copyText = useCallback(
    async (label: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast({ title: 'Copied', description: label });
      } catch {
        toast({ title: 'Copy failed', variant: 'destructive' });
      }
    },
    [toast],
  );

  const applyToken = useCallback(
    async (nextToken: string, verified = false) => {
      const trimmed = nextToken.trim();
      setToken(trimmed);
      setAccountReady(verified && !!trimmed);
      onTokenChange?.(trimmed);
      const settings = await getSettings();
      await saveSettings({ ...settings, zoComputerToken: trimmed || undefined });
    },
    [onTokenChange],
  );

  const loadCalConfig = useCallback(async (authToken: string) => {
    // Existing account and journal stay usable even if the Cal profile or
    // OAuth status is unavailable (errors, HTML, unconfigured server).
    try {
      const cal = await getCalMe(authToken);
      setCalUsername(cal.calUsername || cal.slug || '');
      setBookSlug(cal.slug || '');
      setCalInput(cal.calBookingUrl || cal.calUsername || '');
      setDisplayName(cal.displayName || '');
    } catch {
      /* keep manual username/link setup available */
    }
    try {
      const st = await getCalOAuthStatus(authToken);
      setOauth(st);
      setOauthStatusError(null);
    } catch (err) {
      setOauth(null);
      setOauthStatusError(
        err instanceof Error ? err.message : 'Could not load Cal connection status',
      );
    }
  }, []);

  const bootstrapAccount = useCallback(async () => {
    setCreating(true);
    try {
      const settings = await getSettings();
      const working = await resolveWorkingNotaryToken({
        name: settings.notaryName?.trim() || undefined,
        email: (settings as { notaryEmail?: string }).notaryEmail?.trim() || undefined,
      });
      const ok = await verifyNotaryToken(working);
      if (!ok) {
        throw new Error('Could not create a working account token');
      }
      await applyToken(working, true);
      // loadCalConfig never throws — profile/status failures surface in state.
      await loadCalConfig(working);
      return working;
    } finally {
      setCreating(false);
    }
  }, [applyToken, loadCalConfig]);

  useEffect(() => {
    let cancelled = false;
    const safety = window.setTimeout(() => {
      if (!cancelled) setLoading(false);
    }, 10000);

    void (async () => {
      try {
        const workingToken = await Promise.race([
          bootstrapAccount(),
          new Promise<never>((_, rej) =>
            window.setTimeout(() => rej(new Error('account bootstrap timeout')), 8000),
          ),
        ]);
        if (cancelled) return;

        const hasCallbackParams = new URLSearchParams(window.location.search).has('cal');
        if (hasCallbackParams) {
          // Never assume success from the query string — confirm with server status.
          let freshStatus: CalOAuthStatus | null = null;
          try {
            freshStatus = await getCalOAuthStatus(workingToken);
            if (!cancelled) {
              setOauth(freshStatus);
              setOauthStatusError(null);
            }
          } catch (err) {
            if (!cancelled) {
              setOauth(null);
              setOauthStatusError(
                err instanceof Error ? err.message : 'Could not load Cal connection status',
              );
            }
          }
          if (cancelled) return;

          const resolved = resolveCalCallbackOutcome(window.location.search, freshStatus);
          if (resolved.outcome === 'connected') {
            await loadCalConfig(workingToken);
            if (cancelled) return;
            toast({
              title: 'Cal connected',
              description: resolved.username
                ? `Linked as ${resolved.username} — webhook auto-setup when available.`
                : 'OAuth connected. Profile and webhook syncing.',
            });
          } else if (resolved.outcome === 'not_connected') {
            toast({
              title: 'Cal not connected',
              description: resolved.message || 'Cal connection could not be confirmed.',
              variant: 'destructive',
            });
          } else if (resolved.outcome === 'error') {
            toast({
              title: 'Cal OAuth failed',
              description: resolved.message || 'Authorization failed',
              variant: 'destructive',
            });
          }
          if (resolved.outcome !== 'none') {
            const u = new URL(window.location.href);
            ['cal', 'username', 'webhook', 'error', 'error_description'].forEach((k) =>
              u.searchParams.delete(k),
            );
            window.history.replaceState({}, '', u.pathname + u.search);
          }
          return;
        }

        toast({
          title: 'Account ready',
          description: 'Your personal token is shown below. Link your Cal username next.',
        });
      } catch (err) {
        if (!cancelled) {
          toast({
            title: 'Setup failed',
            description: err instanceof Error ? err.message : 'Could not initialize account',
            variant: 'destructive',
          });
        }
      } finally {
        window.clearTimeout(safety);
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(safety);
    };
  }, [bootstrapAccount, loadCalConfig, toast]);

  const handleConnectCal = async () => {
    setOauthBusy(true);
    try {
      const settings = await getSettings();
      const authToken = await resolveWorkingNotaryToken({
        name: settings.notaryName?.trim() || undefined,
        email: (settings as { notaryEmail?: string }).notaryEmail?.trim() || undefined,
      });
      await applyToken(authToken, true);
      const { authorizeUrl } = await startCalOAuth(authToken);
      if (!isTrustedCalAuthorizeUrl(authorizeUrl)) {
        throw new Error('Untrusted Cal authorize URL — refusing to redirect.');
      }
      if (isNativePlatform()) {
        // Native shell: the authorize page opens in the system browser. The
        // app stays on this screen, so the button must not spin forever; when
        // the user returns (app becomes visible again), re-check the real
        // server status instead of trusting anything about the redirect.
        window.location.href = authorizeUrl;
        window.setTimeout(() => setOauthBusy(false), 1200);
        const refreshOnReturn = (): void => {
          void (async () => {
            try {
              const workingToken = await resolveWorkingNotaryToken({});
              const freshStatus = await getCalOAuthStatus(workingToken);
              setOauth(freshStatus);
              setOauthStatusError(null);
              await loadCalConfig(workingToken);
              if (freshStatus.connected) {
                toast({
                  title: 'Cal connected',
                  description: freshStatus.username
                    ? `Linked as ${freshStatus.username}`
                    : 'OAuth connected. Profile and webhook syncing.',
                });
              }
            } catch {
              /* user returned before connecting — leave current state */
            }
          })();
        };
        document.addEventListener('visibilitychange', refreshOnReturn, { once: true });
        window.addEventListener('focus', refreshOnReturn, { once: true });
        return;
      }
      window.location.href = authorizeUrl;
    } catch (err) {
      toast({
        title: 'Connect Cal failed',
        description: err instanceof Error ? err.message : 'Unknown error',
        variant: 'destructive',
      });
      setOauthBusy(false);
    }
  };

  const handleDisconnectCal = async () => {
    if (!window.confirm('Disconnect Cal.com OAuth? Paste-link settings stay unless you clear them.')) {
      return;
    }
    setOauthBusy(true);
    try {
      await disconnectCalOAuth(token);
      let st: CalOAuthStatus | null = null;
      try {
        st = await getCalOAuthStatus(token);
        setOauthStatusError(null);
      } catch (err) {
        setOauthStatusError(
          err instanceof Error ? err.message : 'Could not load Cal connection status',
        );
      }
      setOauth(st);
      toast({ title: 'Disconnected', description: 'Cal OAuth tokens removed.' });
    } catch (err) {
      toast({
        title: 'Disconnect failed',
        description: err instanceof Error ? err.message : 'Unknown error',
        variant: 'destructive',
      });
    }
    setOauthBusy(false);
  };

  const publicBookUrl = bookSlug.trim()
    ? publicOriginPath(`/book/${bookSlug.trim().toLowerCase()}`)
    : calUsername.trim()
      ? publicOriginPath(`/book/${calUsername.trim().toLowerCase()}`)
      : '';

  const webhookUrl = publicOriginPath('/api/cal/webhook');
  const connectAvailability = useMemo(
    () => calConnectAvailability(oauth, oauthStatusError),
    [oauth, oauthStatusError],
  );

  const hasToken = accountReady && !!token.trim();
  const oauthConnected = !!oauth?.connected;
  const hasCal = !!calUsername.trim() || !!(oauthConnected && oauth?.username);
  const hasBookLink = !!publicBookUrl;
  const webhookAuto = oauthConnected && !!oauth?.managedWebhookId;

  const steps = useMemo(() => {
    const s1: StepState = hasToken ? 'done' : creating ? 'current' : 'current';
    const s2: StepState =
      oauthConnected || hasCal ? 'done' : hasToken ? 'current' : 'upcoming';
    // With OAuth, webhook is automatic — mark done when connected (or known id)
    const s3: StepState = oauthConnected
      ? webhookAuto || hasCal
        ? 'done'
        : 'current'
      : hasCal
        ? 'current'
        : 'upcoming';
    const s4: StepState = hasBookLink ? 'done' : hasCal || oauthConnected ? 'current' : 'upcoming';
    return { s1, s2, s3, s4 };
  }, [creating, hasBookLink, hasCal, hasToken, oauthConnected, webhookAuto]);

  const handleSaveCal = async () => {
    setSaving(true);
    try {
      const settings = await getSettings();
      const authToken = await resolveWorkingNotaryToken({
        name: settings.notaryName?.trim() || undefined,
        email: (settings as { notaryEmail?: string }).notaryEmail?.trim() || undefined,
      });
      await applyToken(authToken, true);

      const raw = calInput.trim();
      const parsed = raw ? parseCalBookingUrl(raw) : null;
      if (!raw || !parsed) {
        throw new Error('Enter your Cal username (e.g. your-cal-username) or cal.com link');
      }

      const result = await patchCalMe(
        {
          calBookingUrl: parsed.bookingUrl,
          displayName: displayName.trim() || undefined,
        },
        authToken,
      );
      setCalUsername(result.calUsername || result.slug || '');
      setBookSlug(result.slug || '');
      setCalInput(result.calBookingUrl || parsed.bookingUrl);
      setDisplayName(result.displayName || '');
      toast({
        title: 'Cal linked',
        description: `Book page: /book/${result.slug || result.calUsername}`,
      });
    } catch (err) {
      toast({
        title: 'Cal save failed',
        description: err instanceof Error ? err.message : 'Unknown error',
        variant: 'destructive',
      });
    }
    setSaving(false);
  };

  const handleRecreateAccount = async () => {
    if (
      !window.confirm(
        'Create a new account? Your old token stops working and bookings tied to it will not show here.',
      )
    ) {
      return;
    }
    setCreating(true);
    try {
      const settings = await getSettings();
      await saveSettings({ ...settings, zoComputerToken: undefined });
      const created = await ensureNotaryAccount({
        name: settings.notaryName?.trim() || undefined,
        email: (settings as { notaryEmail?: string }).notaryEmail?.trim() || undefined,
        force: true,
      });
      await applyToken(created.token, true);
      setCalUsername('');
      setBookSlug('');
      setCalInput('');
      toast({ title: 'New account created', description: 'Link your Cal username again.' });
    } catch (err) {
      toast({
        title: 'Create failed',
        description: err instanceof Error ? err.message : 'Unknown error',
        variant: 'destructive',
      });
    }
    setCreating(false);
  };

  if (loading) {
    return (
      <Card>
        <CardContent className="py-10 flex items-center justify-center gap-2 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          Setting up your account…
        </CardContent>
      </Card>
    );
  }

  return (
    <CalSetupCardShell collapsed={collapsed} onToggleCollapse={onToggleCollapse}>
        <section className="space-y-3">
          <div className="flex items-start gap-3">
            <StepIcon state={steps.s1} />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="font-medium">1. Your account token (automatic)</p>
              <p className="text-sm text-muted-foreground">
                Generated when you open Settings on this phone. Stored on this device only — not
                your Cal password.
              </p>
              {creating ? (
                <Alert>
                  <AlertDescription>Creating your account…</AlertDescription>
                </Alert>
              ) : hasToken ? (
                <>
                  <p className="text-sm font-mono break-all rounded-md border bg-muted/40 p-3">{token}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="gap-1"
                      onClick={() => void copyText('Account token', token)}
                    >
                      <Copy className="w-3 h-3" /> Copy token
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void handleRecreateAccount()}
                      disabled={creating}
                    >
                      Create new account
                    </Button>
                  </div>
                </>
              ) : (
                <Button type="button" size="sm" onClick={() => void bootstrapAccount()} disabled={creating}>
                  Retry account setup
                </Button>
              )}
            </div>
          </div>
        </section>

        <section className="space-y-3">
          <div className="flex items-start gap-3">
            <StepIcon state={steps.s2} />
            <div className="min-w-0 flex-1 space-y-3">
              <p className="font-medium">2. Connect Cal.com</p>
              <p className="text-sm text-muted-foreground">
                {oauthConnected
                  ? 'Your Cal account is linked. Username, book page, and webhook are handled automatically.'
                  : 'One tap — we pull your username, build your book page, and register the webhook. Manual username/link setup below still works if connect is unavailable.'}
              </p>

              <div className="rounded-lg border border-primary/25 bg-primary/5 p-3 space-y-2">
                {oauthConnected ? (
                  <>
                    <p className="text-sm font-medium text-emerald-700 dark:text-emerald-300">
                      Cal.com connected
                      {(oauth?.username || calUsername) ? (
                        <>
                          {' '}
                          as{' '}
                          <span className="font-mono">
                            {oauth?.username || calUsername}
                          </span>
                        </>
                      ) : null}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {webhookAuto
                        ? 'Webhook auto-registered. Bookings will land in the Bookings tab.'
                        : 'Access granted. Webhook will auto-register on reconnect if missing — you do not need to paste anything in Cal.'}
                    </p>
                    {displayName ? (
                      <p className="text-xs text-muted-foreground">
                        Display name: <span className="font-medium">{displayName}</span>
                      </p>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={oauthBusy || !hasToken}
                        onClick={() => void handleConnectCal()}
                      >
                        {oauthBusy ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <ExternalLink className="w-3 h-3" />
                        )}
                        Reconnect
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={oauthBusy || !hasToken}
                        onClick={() => void handleDisconnectCal()}
                      >
                        Disconnect
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    {connectAvailability.available ? (
                      <p className="text-sm">
                        Approve access on Cal.com — profile, event types, and webhook setup are
                        automatic. No manual paste required.
                      </p>
                    ) : (
                      <Alert>
                        <AlertDescription className="text-xs">
                          {connectAvailability.reason ||
                            'Cal connect is unavailable right now. Use the manual Cal username/link setup below.'}
                        </AlertDescription>
                      </Alert>
                    )}
                    <Button
                      type="button"
                      className="gap-2"
                      disabled={
                        oauthBusy || !hasToken || creating || !connectAvailability.available
                      }
                      onClick={() => void handleConnectCal()}
                      data-testid="button-connect-cal"
                    >
                      {oauthBusy ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <ExternalLink className="w-4 h-4" />
                      )}
                      Connect Cal.com
                    </Button>
                  </>
                )}
              </div>

              {/* Manual paste fallback — works even when Cal OAuth is unavailable */}
              {!oauthConnected && (
                <details className="rounded-lg border bg-muted/20 p-3">
                  <summary className="cursor-pointer text-sm font-medium">
                    Advanced: paste Cal username or link manually
                  </summary>
                  <div className="mt-3 space-y-3">
                    <div>
                      <Label htmlFor="cal-setup-username">Cal username or link</Label>
                      <Input
                        id="cal-setup-username"
                        className="mt-1 font-mono text-sm"
                        value={calInput}
                        onChange={(e) => setCalInput(e.target.value)}
                        placeholder="your-cal-username"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        disabled={!hasToken || creating}
                      />
                    </div>
                    <div>
                      <Label htmlFor="cal-setup-display">Display name (public)</Label>
                      <Input
                        id="cal-setup-display"
                        className="mt-1"
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        placeholder="Jane Mobile Notary"
                        disabled={!hasToken || creating}
                      />
                    </div>
                    <Button
                      type="button"
                      onClick={() => void handleSaveCal()}
                      disabled={saving || !hasToken || creating || !calInput.trim()}
                      className="gap-2"
                    >
                      {saving ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Save className="w-4 h-4" />
                      )}
                      Save Cal link
                    </Button>
                  </div>
                </details>
              )}
            </div>
          </div>
        </section>

        <section className="space-y-3">
          <div className="flex items-start gap-3">
            <StepIcon state={steps.s3} />
            <div className="min-w-0 flex-1 space-y-3">
              <p className="font-medium">3. Webhook</p>
              {oauthConnected ? (
                <div className="rounded-lg border bg-emerald-50/50 dark:bg-emerald-950/20 p-3 space-y-1">
                  <p className="text-sm font-medium text-emerald-800 dark:text-emerald-200">
                    {webhookAuto ? 'Auto-registered via OAuth' : 'Handled by Connect Cal.com'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    You do not need to copy URL/secret into Cal when OAuth is connected.
                    {oauth?.managedWebhookId
                      ? ` Webhook id: ${oauth.managedWebhookId}`
                      : ' Reconnect once if a booking does not appear.'}
                  </p>
                </div>
              ) : (
                <>
                  <p className="text-sm text-muted-foreground">
                    Only needed if you skipped Cal connect. In Cal → Settings → Developer → Webhooks
                    → New, paste the Subscriber URL below. Webhook secrets are managed on the server
                    and are never shown or copied here.
                  </p>
                  <div className="rounded-lg border bg-muted/40 p-3 space-y-3">
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Subscriber URL</p>
                      <p className="text-sm font-mono break-all">{webhookUrl}</p>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="gap-1 mt-2"
                        onClick={() => void copyText('Webhook URL', webhookUrl)}
                      >
                        <Copy className="w-3 h-3" /> Copy URL
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Enable <strong>Booking created</strong> (and cancelled/rescheduled if you
                      want).
                    </p>
                  </div>
                </>
              )}
            </div>
          </div>
        </section>

        <section className="space-y-3">
          <div className="flex items-start gap-3">
            <StepIcon state={steps.s4} />
            <div className="min-w-0 flex-1 space-y-3">
              <p className="font-medium">4. Share your booking page</p>
              <p className="text-sm text-muted-foreground">
                Clients open this link — Cal widget embedded on Notary-log. Fees stay in Cal.
              </p>
              {publicBookUrl ? (
                <div className="rounded-lg border bg-muted/40 p-3 space-y-2">
                  <p className="text-sm font-mono break-all">{publicBookUrl}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="gap-1"
                      onClick={() => void copyText('Book link', publicBookUrl)}
                    >
                      <Copy className="w-3 h-3" /> Copy book link
                    </Button>
                    <Button type="button" size="sm" variant="outline" className="gap-1" asChild>
                      <a href={publicBookUrl} target="_blank" rel="noreferrer">
                        <ExternalLink className="w-3 h-3" /> Preview
                      </a>
                    </Button>
                  </div>
                </div>
              ) : (
                <Alert>
                  <AlertDescription>
                    {oauthConnected
                      ? 'Reconnect Cal.com once to finish linking your book page.'
                      : 'Connect Cal.com (or paste username under Advanced) to get your book link.'}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          </div>
        </section>

        <Alert className="bg-muted/30">
          <ShieldCheck className="h-4 w-4" />
          <AlertDescription className="text-xs">
            Bookings appear under the <strong>Bookings</strong> tab (not Client Requests). Status
            comes from Cal — if your event requires confirmation, it shows as pending in Cal first.
          </AlertDescription>
        </Alert>
    </CalSetupCardShell>
  );
}
