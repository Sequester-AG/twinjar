import { spawn } from "node:child_process";
import { cpSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EXTENSION_DIR, VERSION } from "./config.js";

export const FOLDER_NAME = "twinjar-extension";

/**
 * Copy the extension to a folder people can find. Where npx keeps it is hidden,
 * and npm may empty that at any time, which would break the loaded extension.
 * Running it again updates the copy; Chrome keeps its settings, because it knows
 * an unpacked extension by its folder.
 */
export function placeExtension(home = homedir()) {
  const folder = join(home, FOLDER_NAME);
  const previous = versionIn(folder);
  cpSync(EXTENSION_DIR, folder, { recursive: true });
  return { folder, previous };
}

/** The version of our copy in this folder, or "" when there is none yet. */
function versionIn(folder) {
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (!info) return "";
  if (info.isDirectory()) {
    if (!readdirSync(folder).length) return "";
    try {
      const file = join(folder, "manifest.json");
      const { name, version } = JSON.parse(readFileSync(file, "utf8"));
      if (name === "Twinjar") return version;
    } catch {
      // not ours, so leave it alone
    }
  }
  throw new Error(
    `${folder} already exists and is something else. Move or rename it, then try again.`,
  );
}

export function describePlaced({ folder, previous }, platform) {
  if (previous) {
    return [
      `${previous === VERSION ? "Refreshed" : `Updated to ${VERSION}`}: ${folder}`,
      "",
      "Open chrome://extensions and click the reload arrow on Twinjar.",
      `Not loaded yet? Turn on Developer mode, click "Load unpacked" and pick that folder.`,
    ].join("\n");
  }
  const hint = platform === "darwin" ? " (Shift+Command+H goes there)" : "";
  return [
    `The extension is in ${folder}`,
    "",
    "1. Open chrome://extensions and turn on Developer mode.",
    `2. Click "Load unpacked" and pick ${FOLDER_NAME} in your home folder${hint}.`,
    "",
    "Keep the folder: Chrome loads the extension from it.",
  ].join("\n");
}

/** Show the folder in Finder, Explorer or the like. Nice to have, so it may fail. */
export function showFolder(folder, platform) {
  const [command, ...args] =
    platform === "darwin"
      ? ["open", "-R", folder]
      : platform === "win32"
        ? ["explorer", `/select,${folder}`]
        : ["xdg-open", folder];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}
