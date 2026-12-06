import { contextBridge, ipcRenderer } from "electron";

import { version } from "../../package.json";
import { brand } from "../e7/brand";
import type {
  JoinBundle,
  PortCheck,
  SidecarStatus,
  TailscaleInfo,
} from "../native/rooms";

// e7:// links wait in the main process until the app is ready for them,
// so a reload before then loses nothing
let onNavigate: ((path: string) => void) | undefined;
async function takeNavigation() {
  const pending: { id: number; target: string } | null =
    await ipcRenderer.invoke("takeNavigation");
  if (pending && onNavigate) {
    onNavigate(pending.target);
    ipcRenderer.send("navigationDone", pending.id);
  }
}
ipcRenderer.on("navigate", () => {
  if (onNavigate) void takeNavigation();
});

contextBridge.exposeInMainWorld("native", {
  versions: {
    node: () => process.versions.node,
    chrome: () => process.versions.chrome,
    electron: () => process.versions.electron,
    desktop: () => version,
  },

  // e7: attribution for the client's About page (name, licence, "Powered by
  // Stoat", source link from E7_SOURCE_URL, third-party-build notice)
  brand: { ...brand },

  minimise: () => ipcRenderer.send("minimise"),
  maximise: () => ipcRenderer.send("maximise"),
  close: () => ipcRenderer.send("close"),

  setBadgeCount: (count: number) => ipcRenderer.send("setBadgeCount", count),

  onceScreenPicker: (
    onScreenPick: (
      sources: {
        idx: number;
        name: string;
        isFullScreen: boolean;
        image?: string;
      }[],
    ) => void,
  ) => {
    const eventName = "screenPicker";
    ipcRenderer.removeAllListeners(eventName);
    ipcRenderer.once(eventName, (_, sources) => onScreenPick(sources));
  },
  screenPickerCallback: (idx: number, audio: boolean) =>
    ipcRenderer.send("screenPickerCallback", idx, audio),

  isWayland: () => ipcRenderer.invoke("getIsWayland"),
  destroyVirtualMic: () => ipcRenderer.invoke("destroyVirtualMic"),

  // e7: networking sidecar for rooms (EasyTier bundles and Tailscale / Headscale bundles)
  rooms: {
    /** Start the sidecar for a join bundle; resolves with the first SidecarStatus (plus log). */
    join: (bundle: JoinBundle): Promise<SidecarStatus & { log: string[] }> =>
      ipcRenderer.invoke("rooms:join", bundle),
    leave: (): Promise<SidecarStatus & { log: string[] }> =>
      ipcRenderer.invoke("rooms:leave"),
    status: (): Promise<SidecarStatus & { log: string[] }> =>
      ipcRenderer.invoke("rooms:status"),
    /** Download + verify the EasyTier runtime on demand; Tailscale is only detected. */
    ensure: (): Promise<
      | { ok: true; version?: string; core?: string; tailscale: TailscaleInfo }
      | { ok: false; error: string }
    > => ipcRenderer.invoke("rooms:ensure"),
    portCheck: (): Promise<PortCheck> => ipcRenderer.invoke("rooms:portCheck"),
    onStatus: (callback: (status: SidecarStatus) => void) => {
      ipcRenderer.on("rooms:status", (_event, status) => callback(status));
    },
  },
  onNavigate: (callback: (path: string) => void) => {
    onNavigate = callback;
    void takeNavigation();
  },
});
