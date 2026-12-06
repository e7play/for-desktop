import { type Presence, Client } from "discord-rpc";

import { APP_NAME } from "../e7/brand";
import { config } from "./config";

/**
 * e7: Discord rich presence is opt-in and points at our own Discord application.
 *
 * Upstream logs into Stoat's Discord application and advertises stoat.chat
 * ("Join Stoat!"); a fork must neither use that application id nor promote
 * Stoat, so both are gone. The application id (the "Application ID" of a
 * Discord application, which doubles as the RPC client id) comes from
 * E7_DISCORD_APP_ID; without it nothing is attempted: no IPC connection, no
 * "Could not connect" rejection, no reconnect loop. The settings toggle then
 * only stores the preference.
 *
 * Optional copy overrides:
 *   E7_DISCORD_STATE     status line        (default "e7")
 *   E7_DISCORD_DETAILS   details line       (default "Chatting with others")
 *   E7_DISCORD_URL       button target      (default: no button)
 *   E7_DISCORD_LABEL     button label       (default "Join e7")
 *   E7_DISCORD_IMAGE_KEY rich-poster asset key uploaded to the application
 *                        (default: none; Stoat's "qr" asset is not ours)
 *   E7_DISCORD_IMAGE_TEXT hover text for that asset
 */
const APP_ID = env("E7_DISCORD_APP_ID");
const STATE = env("E7_DISCORD_STATE") ?? APP_NAME;
const DETAILS = env("E7_DISCORD_DETAILS") ?? "Chatting with others";
const BUTTON_LABEL = env("E7_DISCORD_LABEL") ?? `Join ${APP_NAME}`;
const IMAGE_KEY = env("E7_DISCORD_IMAGE_KEY");
const IMAGE_TEXT = env("E7_DISCORD_IMAGE_TEXT");
const BUTTON_URL = httpUrl(env("E7_DISCORD_URL"));

/** Whether a Discord application is configured; without it RPC stays inert. */
export const discordRpcConfigured = APP_ID !== undefined;

/** Reconnect delay after a disconnect or failed login. */
const RECONNECT_MS = 1e4;

// internal state
let rpc: Client | undefined;
let reconnectTimer: NodeJS.Timeout | undefined;
// bumped on every (re)start so callbacks from a destroyed client are ignored
let generation = 0;

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/** Only http(s) URLs become buttons; anything else is dropped. */
function httpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function activity(): Presence {
  const presence: Presence = { state: STATE, details: DETAILS };
  if (IMAGE_KEY) {
    presence.largeImageKey = IMAGE_KEY;
    if (IMAGE_TEXT) presence.largeImageText = IMAGE_TEXT;
  }
  if (BUTTON_URL) presence.buttons = [{ label: BUTTON_LABEL, url: BUTTON_URL }];
  return presence;
}

export async function initDiscordRpc() {
  if (!config.discordRpc || !APP_ID) return;

  // clean up existing client if one exists
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  rpc?.removeAllListeners();
  await rpc?.destroy().catch(() => {});
  rpc = undefined;

  const current = ++generation;
  const client = new Client({ transport: "ipc" });
  rpc = client;

  client.on("ready", () => {
    if (current !== generation) return;
    client.setActivity(activity()).catch(() => {});
  });

  client.on("disconnected", () => {
    if (current === generation) scheduleReconnect();
  });

  try {
    // rejects with "Could not connect" when Discord is not running: that is
    // an expected state, not an error, so it must never surface as an
    // unhandled rejection
    await client.login({ clientId: APP_ID });
  } catch {
    if (current === generation) scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void initDiscordRpc();
  }, RECONNECT_MS);
  // never keep the process alive for a retry
  reconnectTimer.unref?.();
}

export async function destroyDiscordRpc() {
  generation++;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;

  const client = rpc;
  rpc = undefined;
  client?.removeAllListeners();
  await client?.destroy().catch(() => {});
}
