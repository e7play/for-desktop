import { Menu, Tray, nativeImage, shell } from "electron";

import trayIconAsset from "../../assets/desktop/icon.png?asset";
import macOsTrayIconAsset from "../../assets/desktop/iconTemplate.png?asset";
import { version } from "../../package.json";

import { APP_NAME, ATTRIBUTION_LINE, SOURCE_URL } from "../e7/brand";
import { mainWindow, quitApp } from "./window";

// internal tray state
let tray: Tray | undefined;

// Create and resize tray icon for macOS
function createTrayIcon() {
  if (process.platform === "darwin") {
    const image = nativeImage.createFromDataURL(macOsTrayIconAsset);
    const resized = image.resize({ width: 20, height: 20 });
    resized.setTemplateImage(true);
    return resized;
  } else {
    return nativeImage.createFromDataURL(trayIconAsset);
  }
}

export function initTray() {
  const trayIcon = createTrayIcon();
  tray = new Tray(trayIcon);
  updateTrayMenu();
  tray.setToolTip(APP_NAME);
  tray.setImage(trayIcon);
  tray.on("click", () => {
    if (mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

export function updateTrayMenu() {
  tray!.setContextMenu(
    Menu.buildFromTemplate([
      { label: APP_NAME, type: "normal", enabled: false },
      {
        // the desktop's About surface: version, attribution, licence, source
        label: "About",
        type: "submenu",
        submenu: Menu.buildFromTemplate([
          {
            label: `${APP_NAME} ${version}`,
            type: "normal",
            enabled: false,
          },
          { label: ATTRIBUTION_LINE, type: "normal", enabled: false },
          { type: "separator" },
          {
            label: "Source Code",
            type: "normal",
            click() {
              void shell.openExternal(SOURCE_URL);
            },
          },
        ]),
      },
      { type: "separator" },
      {
        label: mainWindow.isVisible() ? "Hide App" : "Show App",
        type: "normal",
        click() {
          if (mainWindow.isVisible()) {
            mainWindow.hide();
          } else {
            mainWindow.show();
          }
        },
      },
      {
        label: "Quit App",
        type: "normal",
        click: quitApp,
      },
    ]),
  );
}
