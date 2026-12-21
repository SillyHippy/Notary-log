import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { appPath } from "@/lib/app-path";
import {
  NATIVE_CALLBACK_EVENT,
  isNativePlatform,
  nativeCallbackDisplayParams,
  startNativeCallbackListener,
  type NativeCallback,
} from "@/lib/nativePlatform";

createRoot(document.getElementById("root")!).render(<App />);

/**
 * Native shell only: when the OS hands the app an OAuth return URL (Cal.com
 * HTTPS callback or Google Drive GIS bounce), route it to the settings screen
 * with the same query params the browser redirect would produce, so the
 * existing cal-setup-panel handling picks it up. No-op on web/PWA.
 */
function handleNativeAuthCallback(callback: NativeCallback): void {
  try {
    window.dispatchEvent(new CustomEvent(NATIVE_CALLBACK_EVENT, { detail: callback }));
    const qs = nativeCallbackDisplayParams(callback).toString();
    const target = `${appPath("/settings")}${qs ? `?${qs}` : ""}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (current !== target) window.location.replace(target);
  } catch {
    /* non-fatal */
  }
}

if (isNativePlatform()) {
  startNativeCallbackListener((callback) => {
    // Cal callback opened the app directly (App Link intercepted before the
    // server saw it): let the server consume the code first, then route using
    // whatever the server redirect produced (falls back to the raw params).
    if (callback.kind === "cal-oauth" && callback.params.code && !callback.params.cal) {
      // Native flow: the PKCE verifier lives server-side (state row), so no
      // cookies are needed — and `credentials: "include"` would be rejected
      // by the wildcard Access-Control-Allow-Origin the API returns.
      void fetch(callback.url, { redirect: "follow" })
        .then((res) => {
          let params = callback.params;
          try {
            const finalUrl = new URL(res.url);
            if (finalUrl.origin === "https://notarylog.net") {
              const merged: Record<string, string> = {};
              finalUrl.searchParams.forEach((v, k) => {
                merged[k] = v;
              });
              params = merged;
            }
          } catch {
            /* keep raw params */
          }
          handleNativeAuthCallback({ ...callback, params });
        })
        .catch(() => handleNativeAuthCallback(callback));
    } else {
      handleNativeAuthCallback(callback);
    }
  });
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    // Bump ?v= when SW logic changes so browsers bypass CDN/browser cache of /sw.js
    const base = `${import.meta.env.BASE_URL}sw.js`.replace(/\/{2,}/g, "/");
    const swUrl = `${base}?v=20`;
    navigator.serviceWorker.register(swUrl).catch(() => {
      /* non-fatal */
    });
  });
}
