import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { EXTENSION_DIR } from "../../src/config.js";

const ANSWER_MS = 5000;

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(what, check, timeout = 10_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await check().catch((error) => error);
    if (last && !(last instanceof Error)) return last;
    await wait(100);
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${last}` : ""}`);
}

/** Chrome for Testing: regular Chrome no longer loads extensions from flags. */
export function findChrome() {
  if (process.env.CHROME_FOR_TESTING) return process.env.CHROME_FOR_TESTING;
  const roots = [
    join(homedir(), ".cache/puppeteer/chrome"),
    join(homedir(), "Library/Caches/ms-playwright"),
    join(homedir(), ".cache/ms-playwright"),
  ];
  const binaries = [
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
  ];
  for (const root of roots.filter(existsSync)) {
    for (const version of readdirSync(root).sort().reverse()) {
      for (const binary of binaries) {
        const file = join(root, version, binary);
        if (existsSync(file)) return file;
      }
    }
  }
  return null;
}

/** Chrome names an unpacked extension after a hash of its folder. */
function extensionId(dir) {
  const hash = createHash("sha256").update(realpathSync(dir)).digest("hex");
  return hash
    .slice(0, 32)
    .replace(/./g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
}

/** A very small DevTools client: enough to open pages and run code in them. */
class Session {
  constructor(socket, sessionId, targetId) {
    Object.assign(this, { socket, sessionId, targetId });
  }

  send(method, params = {}) {
    return this.socket.request(method, params, this.sessionId);
  }

  async run(fn, ...args) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (exceptionDetails) {
      throw new Error(
        exceptionDetails.exception?.description || exceptionDetails.text,
      );
    }
    return result.value;
  }

  async screenshot(file) {
    const { data } = await this.send("Page.captureScreenshot");
    writeFileSync(file, Buffer.from(data, "base64"));
  }
}

async function openSocket(url) {
  const socket = new WebSocket(url);
  const waiting = new Map();
  let nextId = 0;
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("DevTools connection failed"));
  });
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    if (!waiting.has(id)) return;
    const { resolve, reject, timer } = waiting.get(id);
    waiting.delete(id);
    clearTimeout(timer);
    if (error) reject(new Error(error.message));
    else resolve(result);
  };
  socket.request = (method, params, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      // A page that closes or restarts takes its answer with it.
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`Chrome didn't answer ${method}`));
      }, ANSWER_MS);
      waiting.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  return socket;
}

/**
 * Chrome with a copy of the extension that already has access to `sites`: a
 * test can't click Chrome's own permission question. `others` are folders of
 * more extensions to load.
 */
export async function launch(t, { sites = [], others = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "twinjar-chrome-"));
  const extension = join(dir, "extension");
  cpSync(EXTENSION_DIR, extension, { recursive: true });
  const manifestFile = join(extension, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  manifest.host_permissions.push(...sites);
  writeFileSync(manifestFile, JSON.stringify(manifest));

  const id = extensionId(extension);

  const profile = join(dir, "profile");
  const child = spawn(
    findChrome(),
    [
      process.env.HEADED ? "" : "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      `--load-extension=${[extension, ...others].join(",")}`,
      "--disable-features=DisableLoadExtensionCommandLineSwitch",
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      ...(process.env.CI ? ["--no-sandbox"] : []),
      "about:blank",
    ].filter(Boolean),
    { stdio: "ignore" },
  );
  const portFile = join(profile, "DevToolsActivePort");
  await until("Chrome", async () => existsSync(portFile), 20_000);
  await wait(200);
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
  const socket = await openSocket(`ws://127.0.0.1:${port}${path}`);
  t.after(async () => {
    const gone = new Promise((resolve) => child.once("exit", resolve));
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    socket.request("Browser.close", {}).catch(() => {});
    await gone;
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const targets = async () =>
    (await socket.request("Target.getTargets", {})).targetInfos;
  const attach = async (targetId) => {
    const { sessionId } = await socket.request("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return new Session(socket, sessionId, targetId);
  };
  const attachTo = async (what, matches) => {
    const target = await until(what, async () =>
      (await targets()).find(matches),
    );
    return attach(target.targetId);
  };
  // Chrome's extension APIs, for opening tabs and incognito windows. Called from
  // a page of the extension that runs no code of its own. Not from its worker:
  // attached while Chrome starts or stops it, that can hang or be refused.
  const openDriver = (timeout = 45_000) =>
    until(
      "the extension",
      async () => {
        const { targetId } = await socket.request("Target.createTarget", {
          url: `chrome-extension://${id}/icons/16.png`,
        });
        const page = await attach(targetId);
        // The page is empty at first, and has no APIs until it has loaded.
        for (let tries = 0; tries < 10; tries++) {
          const answered = page
            .run(async () => (await chrome.tabs.query({})).length > 0)
            .catch(() => false);
          const late = wait(2000).then(() => false);
          if (await Promise.race([answered, late])) return page;
          await wait(200);
        }
        await socket.request("Target.closeTarget", { targetId });
        return null;
      },
      timeout,
    );
  let driver = await openDriver();

  /** Open a page through the extension, so it can be an incognito one. */
  async function open(url, { incognito = false } = {}) {
    const before = new Set((await targets()).map((item) => item.targetId));
    const tabId = await driver.run(
      async (url, incognito) => {
        const window = incognito
          ? await chrome.windows.create({ url, incognito: true })
          : null;
        return window
          ? window.tabs[0].id
          : (await chrome.tabs.create({ url })).id;
      },
      url,
      incognito,
    );
    const page = await attachTo(
      url,
      (target) =>
        target.type === "page" &&
        target.url.startsWith(url) &&
        !before.has(target.targetId),
    );
    return Object.assign(page, { tabId });
  }

  async function allowIncognito() {
    const { targetId } = await socket.request("Target.createTarget", {
      url: `chrome://extensions/?id=${id}`,
    });
    const page = await attach(targetId);
    await until("chrome://extensions", () =>
      page.run(() => !!chrome.developerPrivate),
    );
    await page.run(async (extensionId) => {
      const { developerPrivate } = chrome;
      // Without developer mode, Chrome disables the extension when it reloads.
      await developerPrivate.updateProfileConfiguration({
        inDeveloperMode: true,
      });
      await developerPrivate.updateExtensionConfiguration({
        extensionId,
        incognitoAccess: true,
      });
    }, id);
    // Chrome restarts the extension for this, which closes its pages.
    await until("the restart", async () =>
      (await targets()).every((item) => item.targetId !== driver.targetId),
    );
    try {
      driver = await openDriver(10_000);
    } catch {
      // Sometimes it doesn't come back until somebody clicks the reload arrow.
      await page.run((id) => chrome.developerPrivate.reload(id), id);
      driver = await openDriver();
    }
    await socket.request("Target.closeTarget", { targetId });
  }

  /**
   * The popup in a tab of its own, made to believe `tab` is the active one.
   * With `view`, it shows that state instead of the real one.
   */
  async function openPopup(
    tab,
    { incognito = false, dark = false, view } = {},
  ) {
    const { targetId } = await socket.request("Target.createTarget", {
      url: "about:blank",
    });
    const page = await attach(targetId);
    await page.send("Page.enable");
    await page.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: dark ? "dark" : "light" },
      ],
    });
    await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: [
        `chrome.tabs.query = async () => [${JSON.stringify({ id: tab, incognito })}];`,
        view &&
          `chrome.runtime.sendMessage = async () => (${JSON.stringify({ value: view })});`,
      ]
        .filter(Boolean)
        .join("\n"),
    });
    await page.send("Page.navigate", {
      url: `chrome-extension://${id}/popup/popup.html`,
    });
    await until("the popup", () =>
      page.run(() => document.querySelector("main")?.childElementCount > 0),
    );
    // Now and then Chrome refuses an extension that just restarted. Do what the
    // popup tells a person to do.
    const restarts = await page.run(() => {
      const button = document.querySelector(".notice button");
      if (button?.textContent !== "Restart") return false;
      setTimeout(() => button.click());
      return true;
    });
    if (!restarts) return page;
    await wait(500);
    driver = await openDriver();
    return openPopup(tab, { incognito, dark, view });
  }

  const browser = { id, open, openPopup, attachTo, allowIncognito, targets };
  browser.close = (page) =>
    socket.request("Target.closeTarget", { targetId: page.targetId });
  return browser;
}
