import AutoLaunch from "auto-launch";

import { ipcMain } from "electron";

import { APP_NAME } from "../e7/brand";

// the name becomes ~/.config/autostart/<name>.desktop on Linux and the login
// item label on macOS / Windows, so it must be ours, not upstream's
export const autoLaunch = new AutoLaunch({
  name: APP_NAME,
});

export function initAutoLaunch() {
  ipcMain.handle("getAutostart", async () => {
    const enabled = await autoLaunch.isEnabled();
    return enabled;
  });

  ipcMain.handle("setAutostart", async (_event, state: boolean) => {
    if (state) {
      await autoLaunch.enable();
      console.log("Received new configuration autoStart: true");
    } else {
      await autoLaunch.disable();
      console.log("Received new configuration autoStart: false");
    }

    const enabled = await autoLaunch.isEnabled();
    return enabled;
  });
}
