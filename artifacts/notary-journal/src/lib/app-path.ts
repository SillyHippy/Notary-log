import {
  getNativeApiBase,
  isNativePlatform,
  resolveNativeApiUrl,
} from '@/lib/nativePlatform';

/** App base path from Vite (e.g. "" or "/notary"). */
export function appBasePath(): string {
  const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL;
  return (base ?? '').replace(/\/$/, '') || '';
}

/** In-app route path with base prefix (for window.location or absolute URLs). */
export function appPath(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const base = appBasePath();
  return base ? `${base}${normalized}` : normalized;
}

/** Full URL for an in-app route on the current origin. */
export function appOriginPath(path: string): string {
  return `${window.location.origin}${appPath(path)}`;
}

/**
 * Full absolute URL for SHAREABLE routes (book links, intake links, webhook
 * subscriber URLs) — anything the user copies or sends off-device.
 * Inside the Capacitor native shell window.location.origin is the synthetic
 * https://app.notarylog.native, so public URLs must point at the production
 * API origin instead (VITE_NATIVE_API_URL override respected). On web/PWA this
 * is identical to appOriginPath.
 */
export function publicOriginPath(path: string): string {
  if (isNativePlatform()) return `${getNativeApiBase()}${appPath(path)}`;
  return appOriginPath(path);
}

/** Strip the Vite base prefix from a browser pathname (e.g. /notary/intake → /intake). */
export function relativeAppPath(pathname: string): string {
  const base = appBasePath();
  if (base && (pathname === base || pathname.startsWith(`${base}/`))) {
    const rest = pathname.slice(base.length) || '/';
    return rest.startsWith('/') ? rest : `/${rest}`;
  }
  return pathname;
}

/** Public routes that must work without PIN (client intake + Cal book). */
export function isPublicAppPath(pathname?: string): boolean {
  const p = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '/');
  const rel = relativeAppPath(p);
  return (
    rel === '/features' ||
    rel.startsWith('/features/') ||
    rel === '/about' ||
    rel.startsWith('/about/') ||
    rel === '/intake' ||
    rel.startsWith('/intake/') ||
    rel === '/book' ||
    rel.startsWith('/book/')
  );
}

/** Same-origin API path respecting base (e.g. /notary/api/intake behind reverse proxy).
 *  In the Capacitor native shell `/api/*` is rewritten to the production API
 *  origin (https://notarylog.net); on web/PWA the path is returned unchanged. */
export function apiPath(path: string): string {
  return resolveNativeApiUrl(appPath(path.startsWith('/') ? path : `/${path}`));
}
