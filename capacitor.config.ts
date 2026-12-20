import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.notarylog.app",
  appName: "Notary Log",
  // `pnpm run build` (vite, artifacts/notary-journal/vite.config.ts) emits here.
  webDir: "artifacts/notary-journal/dist/public",
  server: {
    androidScheme: "https",
    iosScheme: "capacitor",
    hostname: "app.notarylog.native",
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
