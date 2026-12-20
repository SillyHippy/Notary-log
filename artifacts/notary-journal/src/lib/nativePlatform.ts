/**
 * Native (Capacitor) platform helpers for the Notary-log PWA.
 *
 * Design rules:
 *  - Zero static imports from @capacitor/* so the plain web/PWA bundle stays
 *    behavior-identical (every helper is a no-op when not running natively).
 *  - Native detection reads the runtime Capacitor bridge object that the
 *    native shell injects (same pattern as src/lib/unity20-thumbprint.ts).
 *  - All API traffic in native builds goes to the production origin
 *    (https://notarylog.net) because the webview origin is
 *    https://app.notarylog.native, not the site origin.
 */

export const NATIVE_APP_ID = "com.notarylog.app";
export const NATIVE_CUSTOM_SCHEME = "com.notarylog.app";
export const NATIVE_SITE_ORIGIN = "https://notarylog.net";
export const NATIVE_DEFAULT_API_BASE = NATIVE_SITE_ORIGIN;

/** Cal.com OAuth HTTPS callback (server route: server/cal-oauth.ts GET /api/cal/oauth/callback). */
export const NATIVE_CAL_OAUTH_CALLBACK_URL = `${NATIVE_SITE_ORIGIN}/api/cal/oauth/callback`;
/** Cal.com OAuth native scheme return (server native success redirect: notarylog://oauth/return). */
export const CAL_OAUTH_SCHEME_RETURN_URL = "notarylog://oauth/return";
/** Google Drive GIS return bounce (route TBD on server — see docs/android-capacitor-scaffold.md). */
export const NATIVE_DRIVE_CALLBACK_URL = `${NATIVE_SITE_ORIGIN}/api/gdrive/oauth/callback`;

/** DOM event dispatched with the parsed callback when the shell receives one. */
export const NATIVE_CALLBACK_EVENT = "notarylog:native-auth-callback";

type CapacitorGlobal = {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
};

function capGlobal(): CapacitorGlobal | undefined {
  try {
    return (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor;
  } catch {
    return undefined;
  }
}

/** True only inside a Capacitor native Android/iOS shell (always false in browser/PWA). */
export function isNativePlatform(): boolean {
  const cap = capGlobal();
  try {
    return !!cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform() === true;
  } catch {
    return false;
  }
}

export function isAndroidNative(): boolean {
  const cap = capGlobal();
  try {
    return isNativePlatform() && cap?.getPlatform?.() === "android";
  } catch {
    return false;
  }
}

export function getNativeApiBase(): string {
  const envBase =
    typeof import.meta !== "undefined" && import.meta.env?.VITE_NATIVE_API_URL
      ? String(import.meta.env.VITE_NATIVE_API_URL)
      : NATIVE_DEFAULT_API_BASE;
  return envBase.replace(/\/+$/, "");
}

/**
 * Rewrite a root-relative `/api/*` path to the native API origin.
 * Non-native (web/PWA) callers get `path` back untouched — the web build is
 * behavior-identical, no URL changes.
 */
export function resolveNativeApiUrl(path: string): string {
  if (!isNativePlatform()) return path;
  if (/^https?:\/\//i.test(path)) return path;
  if (!path.startsWith("/api/")) return path;
  return `${getNativeApiBase()}${path}`;
}

export type NativeCallbackKind = "cal-oauth" | "google-drive";

export type NativeCallback = {
  kind: NativeCallbackKind;
  url: string;
  /** Query params as the browser redirect would have delivered them. */
  params: Record<string, string>;
};

function matchesCallbackBase(url: string, base: string): boolean {
  return (
    url === base ||
    url.startsWith(`${base}?`) ||
    url.startsWith(`${base}#`) ||
    url.startsWith(`${base}/`)
  );
}

/**
 * Accept only the OAuth return URLs this app registers for (App Links:
 * autoVerify intent-filter + public/.well-known/assetlinks.json, plus the
 * notarylog:// custom scheme the server's native success redirect uses).
 * Anything else — other hosts, other paths — returns null.
 */
export function parseNativeCallbackUrl(url: string | null | undefined): NativeCallback | null {
  if (!url || typeof url !== "string") return null;
  let kind: NativeCallbackKind | null = null;
  if (matchesCallbackBase(url, NATIVE_CAL_OAUTH_CALLBACK_URL)) kind = "cal-oauth";
  else if (matchesCallbackBase(url, CAL_OAUTH_SCHEME_RETURN_URL)) kind = "cal-oauth";
  else if (matchesCallbackBase(url, NATIVE_DRIVE_CALLBACK_URL)) kind = "google-drive";
  if (!kind) return null;

  const params: Record<string, string> = {};
  try {
    const parsed = new URL(url);
    parsed.searchParams.forEach((value, key) => {
      params[key] = value;
    });
    if (parsed.hash) {
      new URLSearchParams(parsed.hash.replace(/^#/, "")).forEach((value, key) => {
        if (!(key in params)) params[key] = value;
      });
    }
  } catch {
    return null;
  }
  return { kind, url, params };
}

/** Params the web Cal settings panel understands (mirrors the server redirect). */
const CAL_DISPLAY_PARAMS = ["cal", "username", "webhook", "error", "error_description"] as const;

export function nativeCallbackDisplayParams(callback: NativeCallback): URLSearchParams {
  const out = new URLSearchParams();
  const keys: readonly string[] =
    callback.kind === "cal-oauth" ? CAL_DISPLAY_PARAMS : Object.keys(callback.params);
  for (const key of keys) {
    const value = callback.params[key];
    if (typeof value === "string" && value !== "") out.set(key, value);
  }
  return out;
}

export type NativeCallbackListenerHandle = () => void;

/**
 * Register the appUrlOpen (warm) + getLaunchUrl (cold) listeners. Native only;
 * returns a no-op unsubscribe on web. The @capacitor/app module is loaded
 * lazily so the web bundle never depends on it at runtime.
 */
export function startNativeCallbackListener(
  onCallback: (callback: NativeCallback) => void,
): NativeCallbackListenerHandle {
  if (!isNativePlatform()) return () => {};

  let active = true;
  const removers: Array<() => void> = [];

  const deliver = (url?: string | null): void => {
    if (!active || !url) return;
    const callback = parseNativeCallbackUrl(url);
    if (callback) onCallback(callback);
  };

  void import("@capacitor/app")
    .then(async ({ App }) => {
      if (!active) return;
      const handle = await App.addListener("appUrlOpen", (event) => {
        deliver((event as { url?: string } | undefined)?.url);
      });
      if (!active) {
        await handle.remove().catch(() => {});
        return;
      }
      removers.push(() => {
        try {
          void handle.remove();
        } catch {
          /* already removed */
        }
      });
      try {
        const launch = await App.getLaunchUrl();
        deliver(launch?.url);
      } catch {
        /* no cold-start URL */
      }
    })
    .catch(() => {
      /* @capacitor/app unavailable — nothing to listen to */
    });

  return () => {
    active = false;
    for (const remove of removers.splice(0)) remove();
  };
}
