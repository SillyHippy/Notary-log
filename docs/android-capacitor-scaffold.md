# Android Capacitor scaffold — Notary-log

Notes for the DartNode Android build (no Android SDK on the scaffold box; nothing
here was `cap add`ed or compiled).

## Files added

| File | Purpose |
| --- | --- |
| `capacitor.config.ts` | `appId: com.notarylog.app`, `appName: Notary Log`, `webDir: artifacts/notary-journal/dist/public` (Vite `outDir`), native host `app.notarylog.native`. |
| `artifacts/notary-journal/src/lib/nativePlatform.ts` | `isNativePlatform()`, `getNativeApiBase()` (`https://notarylog.net`, overridable via `VITE_NATIVE_API_URL`), `resolveNativeApiUrl()` (`/api/*` → production origin, no-op on web), `parseNativeCallbackUrl()`, `startNativeCallbackListener()` (lazy `@capacitor/app` `appUrlOpen` + `getLaunchUrl`). |
| `artifacts/notary-journal/src/lib/app-path.ts` | `apiPath()` now returns `resolveNativeApiUrl(appPath(...))` — byte-identical result on web/PWA. |
| `artifacts/notary-journal/src/main.tsx` | Registers the appUrlOpen/getLaunchUrl listener only when `isNativePlatform()`. Routes Cal / Drive callbacks to `/settings?<params>` (plus `notarylog:native-auth-callback` CustomEvent). |
| `artifacts/notary-journal/public/.well-known/assetlinks.json` | Android App Links (`autoVerify`) for `com.notarylog.app`. **TBD placeholder** for the RELEASE cert SHA-256. |
| `artifacts/notary-journal/public/.well-known/apple-app-site-association` | iOS Universal Links placeholder (`TEAMID.com.notarylog.app`), callbacks only. |
| `package.json` | Scripts `cap:add:android`, `cap:sync`, `cap:copy`, `cap:open:android`, `build:android:web`; deps `@capacitor/core`/`@capacitor/app`, devDeps `@capacitor/cli`/`@capacitor/android`. |

## TODO on DartNode (build host)

1. `pnpm install` (refreshes `pnpm-lock.yaml` for the new Capacitor deps).
2. `pnpm run build` then `pnpm run cap:add:android` (creates `android/`), then `pnpm run cap:sync`.
3. In `android/app/src/main/AndroidManifest.xml`, add the autoVerify App Links filter inside the `.MainActivity` activity. The host/pathPrefix values must mirror `assetlinks.json` and `NATIVE_CAL_OAUTH_CALLBACK_URL` / `NATIVE_DRIVE_CALLBACK_URL`:

```xml
<intent-filter android:autoVerify="true">
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data android:scheme="https" android:host="notarylog.net" android:pathPrefix="/api/cal/oauth/callback" />
    <data android:scheme="https" android:host="notarylog.net" android:pathPrefix="/api/gdrive/oauth/callback" />
</intent-filter>
```

4. Replace the placeholder in `assetlinks.json`:
   - Use the **RELEASE** signing cert SHA-256 (Play App Signing cert if Play-distributed, or the release keystore cert) — never a debug keystore cert.
   - Get it with `keytool -list -v -keystore <release.keystore> -alias <alias>` or the Play Console "App integrity → App signing key certificate → SHA-256 certificate fingerprint".
   - Verify the published file: `https://notarylog.net/.well-known/assetlinks.json` must be reachable, `application/json`, HTTPS, no redirects, no auth.
   - Then on device: `adb shell pm verify-app-links --re-verify com.notarylog.app` / check `adb shell dumpsys package domain-preferred-apps`.
5. iOS later: replace `TEAMID` in `apple-app-site-association`, run `cap add ios`, add the Associated Domains entitlement for `applinks:notarylog.net`, and confirm production serves `/.well-known/apple-app-site-association`.
6. Confirm the Google Drive GIS return path. `https://notarylog.net/api/gdrive/oauth/callback` in `nativePlatform.ts`, `assetlinks.json`, and the AASA is a placeholder — the repo currently has no such server route (GIS token flow is browser popup based in `src/lib/gdrive.ts`). Pick the real server route (or add one) and update all four places together.
7. Cal OAuth native path: when Android App Links intercepts `/api/cal/oauth/callback` directly, the app forwards `fetch(callbackUrl, { redirect: "follow" })` so the server can consume `code`/`state`. This depends on CORS/credentials between the webview origin `https://app.notarylog.native` and `https://notarylog.net` — verify on device; if the fetch is blocked, the app falls back to the raw params (likely `cal=oauth_error`).
