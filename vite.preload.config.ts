import { defineConfig } from "vite";

// e7: preload imports src/e7/brand.ts (via src/world/window.ts), which reads
// __E7_SOURCE_URL__. Define it here as well as in vite.main.config.ts, otherwise
// preload throws ReferenceError before exposing window.native.
const SOURCE_URL = process.env.E7_SOURCE_URL ?? "";

// https://vitejs.dev/config
export default defineConfig({
  define: {
    __E7_SOURCE_URL__: JSON.stringify(SOURCE_URL),
  },
});
