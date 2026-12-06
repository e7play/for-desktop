/**
 * e7: brand + legal attribution for the desktop shell.
 *
 * This is a fork of Stoat for Desktop (AGPL-3.0-or-later). Upstream:
 * https://github.com/stoatchat/for-desktop — keep the attribution surfaces
 * ("Powered by Stoat", licence, source links) intact wherever the app shows
 * its own name; see docs/decoupling.md §2 in the outer e7 repository.
 *
 * Everything here is compile-time constant except the source link, which the
 * operator points at the published fork with E7_SOURCE_URL (AGPL §13: users
 * interacting with a modified version over a network must be offered the
 * corresponding source; the desktop About surface and the web client's
 * settings page both read this value).
 */

/** Name shown in the tray, in the autostart entry and as the desktop name. */
export const APP_NAME = "e7";

/** Licence of the whole work (upstream + e7 changes). */
export const LICENSE = "AGPL-3.0-or-later";

/** Required attribution to the upstream project. */
export const ATTRIBUTION = "Powered by Stoat";

/** Where the unmodified upstream lives. */
export const UPSTREAM_SOURCE_URL = "https://github.com/stoatchat/for-desktop";

/**
 * Source of the build the user is running. Unset → the upstream source, so
 * the link never dangles; operators who ship binaries must set E7_SOURCE_URL
 * to the fork at the commit the build was made from.
 */
export const SOURCE_URL = httpsUrl(
  process.env.E7_SOURCE_URL,
  UPSTREAM_SOURCE_URL,
);

/** Notice for custom clients (upstream FAQ: warn users of third-party builds). */
export const THIRD_PARTY_NOTICE =
  "Third-party build by e7, not provided by the Stoat team.";

/** One line for menus: "Powered by Stoat · AGPL-3.0". */
export const ATTRIBUTION_LINE = `${ATTRIBUTION} · ${LICENSE.split("-or-")[0]}`;

/**
 * Accept only http(s) URLs from the environment: the value is handed to
 * shell.openExternal, and a custom scheme would be a privilege escalation.
 */
function httpsUrl(value: string | undefined, fallback: string): string {
  const candidate = value?.trim();
  if (!candidate) return fallback;
  try {
    const url = new URL(candidate);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.toString();
    }
  } catch {
    // fall through to the fallback below
  }
  console.warn(
    `[brand] ignoring E7_SOURCE_URL=${JSON.stringify(candidate)} (not an http(s) URL), using ${fallback}`,
  );
  return fallback;
}

/** Everything the renderer (web client) may need for its About page. */
export const brand = {
  name: APP_NAME,
  license: LICENSE,
  attribution: ATTRIBUTION,
  attributionLine: ATTRIBUTION_LINE,
  sourceUrl: SOURCE_URL,
  upstreamSourceUrl: UPSTREAM_SOURCE_URL,
  thirdPartyNotice: THIRD_PARTY_NOTICE,
} as const;
