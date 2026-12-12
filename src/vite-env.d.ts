/// <reference types="vite/client" />

// Replaced at build time by `define` in vite.main.config.ts (always a string, "" when the
// corresponding E7_* variable was not set while building).
declare const __E7_DEFAULT_WEB_URL__: string;
declare const __E7_UPDATE_REPO__: string;
declare const __E7_SOURCE_URL__: string;

declare module "*?asset" {
  const src: string;
  export default src;
}
