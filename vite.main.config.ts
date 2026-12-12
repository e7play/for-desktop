import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { type Plugin, defineConfig } from "vite";

// Copy the Windows badge overlays into the build output.
const copyBadges = (): Plugin => ({
  name: "e7:copy-badges",
  apply: "build",
  closeBundle() {
    const root = this.environment.config.root;
    const src = path.join(root, "assets", "desktop", "badges");
    if (!existsSync(src)) {
      console.warn(
        `[e7:copy-badges] ${src} not found (is the assets submodule checked out?) - skipping`,
      );
      return;
    }
    const dest = path.join(root, ".vite", "build", "badges");
    mkdirSync(dest, { recursive: true });
    for (const file of readdirSync(src)) {
      if (file.endsWith(".ico")) {
        cpSync(path.join(src, file), path.join(dest, file), {
          dereference: true,
        });
      }
    }
  },
});

// e7: the instance URL, the auto-update channel and the source-code link (AGPL §13) are baked
// into the main process at build time. Set E7_WEB_URL / E7_UPDATE_REPO / E7_SOURCE_URL in the *build*
// environment (GitHub Actions sets all three; locally `E7_WEB_URL=https://chat.example.com electron-forge make`)
// and the packaged app uses them as defaults. Unset → "" → the app falls back to the runtime
// environment variables and finally to the local dev instance / the upstream source (src/native/window.ts,
// src/main.ts, src/e7/brand.ts).
// Vite substitutes these identifiers only through `define`; `process.env.*` is left untouched in a
// main-process build, hence the dedicated globals.
const DEFAULT_WEB_URL = process.env.E7_WEB_URL ?? "";
const UPDATE_REPO = process.env.E7_UPDATE_REPO ?? "";
const SOURCE_URL = process.env.E7_SOURCE_URL ?? "";

// https://vitejs.dev/config
export default defineConfig({
  define: {
    __E7_DEFAULT_WEB_URL__: JSON.stringify(DEFAULT_WEB_URL),
    __E7_UPDATE_REPO__: JSON.stringify(UPDATE_REPO),
    __E7_SOURCE_URL__: JSON.stringify(SOURCE_URL),
  },
  plugins: [copyBadges()],
  build: {
    rollupOptions: {
      external: ["node-pipewire"],
    },
  },
});
