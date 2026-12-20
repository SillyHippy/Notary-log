import { describe, expect, it } from 'vitest';
import { appOriginPath, publicOriginPath } from './app-path';
import { getNativeApiBase, NATIVE_SITE_ORIGIN } from './nativePlatform';

// Deterministic synthetic-origin stub — mirrors the Capacitor webview origin.
const NATIVE_SYNTHETIC_ORIGIN = 'https://app.notarylog.native';
type CapTestGlobal = { Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string } };
const capGlobal = () => globalThis as unknown as CapTestGlobal & { window?: { location: { origin: string } } };

// appOriginPath reads window.location.origin; provide the stub deterministically.
if (!capGlobal().window) {
  capGlobal().window = { location: { origin: NATIVE_SYNTHETIC_ORIGIN } };
}

// appBasePath() reads import.meta.env.BASE_URL (Vite injects it at build time).
try {
  const env = (import.meta as { env?: Record<string, string> }).env ?? {};
  env.BASE_URL = env.BASE_URL ?? '/';
  (import.meta as { env?: Record<string, string> }).env = env;
} catch {
  /* frozen env — BASE_URL should still be defined under Vite */
}

function setNative(on: boolean) {
  capGlobal().Capacitor = on
    ? { isNativePlatform: () => true, getPlatform: () => 'android' }
    : undefined;
}

describe('publicOriginPath (native shell)', () => {
  it('uses the production API origin for the Cal webhook URL', () => {
    setNative(true);
    expect(publicOriginPath('/api/cal/webhook')).toBe(`${getNativeApiBase()}/api/cal/webhook`);
  });

  it('uses the production API origin for book links', () => {
    setNative(true);
    expect(publicOriginPath('/book/jlsok')).toBe(`${getNativeApiBase()}/book/jlsok`);
  });

  it('strips trailing slashes from the API base', () => {
    setNative(true);
    // getNativeApiBase() normalizes a trailing slash off the configured base.
    expect(publicOriginPath('/book/jlsok')).not.toContain('//book/');
    expect(publicOriginPath('/book/jlsok')).toBe(`${NATIVE_SITE_ORIGIN}/book/jlsok`);
  });

  it('appOriginPath is unchanged in native mode (synthetic origin)', () => {
    setNative(true);
    expect(appOriginPath('/api/cal/webhook')).toBe(
      `${NATIVE_SYNTHETIC_ORIGIN}/api/cal/webhook`,
    );
    expect(appOriginPath('/book/jlsok')).toBe(`${NATIVE_SYNTHETIC_ORIGIN}/book/jlsok`);
  });
});

describe('publicOriginPath (web/PWA)', () => {
  it('matches window.location.origin behavior', () => {
    setNative(false);
    expect(publicOriginPath('/api/cal/webhook')).toBe(`${NATIVE_SYNTHETIC_ORIGIN}/api/cal/webhook`);
    expect(publicOriginPath('/book/jlsok')).toBe(`${NATIVE_SYNTHETIC_ORIGIN}/book/jlsok`);
  });

  it('appOriginPath is unchanged in web mode', () => {
    setNative(false);
    expect(appOriginPath('/book/jlsok')).toBe(`${NATIVE_SYNTHETIC_ORIGIN}/book/jlsok`);
  });
});
