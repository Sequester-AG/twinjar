import { hostnameOf } from "../shared/sites.js";
import { DebuggerLog, NETWORK_OPTIONS } from "./debugger-log.js";
import { WebRequestLog } from "./web-request-log.js";

const RETRY_MS = 3000;
const CHILD_TARGETS = new Set(["iframe", "worker"]);

// Chrome refuses the debugger while the page holds another extension's frame.
// Password managers put one on most sign-in forms.
const BLOCKED = /different extension/i;

function explain(message) {
  if (/already attached/i.test(message)) {
    return "Another tool is debugging this tab.";
  }
  if (/cannot access|cannot attach|chrome:\/\//i.test(message)) {
    return "Chrome doesn't allow recording this page.";
  }
  return `This tab can't be recorded: ${message}`;
}

/**
 * Records one tab. It uses the debugger, which sees everything, and falls back
 * to webRequest while another extension keeps the debugger out.
 */
export class Recorder {
  constructor({ chrome, tabId, wants, onRequest, onOther, onChange, onEnd }) {
    this.chrome = chrome;
    this.tabId = tabId;
    this.wants = wants;
    this.onRequest = onRequest;
    this.onOther = onOther;
    this.onChange = onChange;
    this.onEnd = onEnd;
    this.mode = "starting";
    this.log = null;
    this.fallback = null; // the WebRequestLog taking new requests
    this.ending = null; // an earlier one that is finishing its last requests
  }

  /**
   * Throws with a message for the person when the tab can't be recorded.
   * `early`: webRequest events of a tab that was loading before we knew it.
   */
  async start({ early } = {}) {
    if (early) {
      this.#startFallback();
      for (const [event, details] of early) {
        this.handleWebRequest(event, details);
      }
    }
    try {
      await this.#attach();
    } catch (error) {
      if (!BLOCKED.test(error.message)) {
        this.#stopFallback();
        this.mode = "stopped";
        throw new Error(explain(error.message), { cause: error });
      }
      this.#useFallback();
    }
  }

  #command(session, method, params) {
    const target = { tabId: this.tabId };
    if (session) target.sessionId = session;
    return this.chrome.debugger.sendCommand(target, method, params);
  }

  async #attach() {
    const target = { tabId: this.tabId };
    await this.chrome.debugger.attach(target, "1.3");
    const log = new DebuggerLog({
      wants: this.wants,
      onRequest: this.onRequest,
      onOther: this.onOther,
      readBody: (requestId, session) =>
        this.#command(session, "Network.getResponseBody", { requestId }),
      readPostData: (requestId, session) =>
        this.#command(session, "Network.getRequestPostData", { requestId }),
    });
    this.log = log;
    try {
      await this.#command("", "Network.enable", NETWORK_OPTIONS);
    } catch (error) {
      this.log = null;
      await this.chrome.debugger.detach(target).catch(() => {});
      throw error;
    }
    if (this.mode === "stopped" || this.log !== log) {
      // Stopped or thrown out again while attaching.
      await this.chrome.debugger.detach(target).catch(() => {});
      if (this.mode !== "stopped") throw new Error("different extension");
      return;
    }
    this.#followChildren("");
    this.#stopFallback();
    this.mode = "full";
    this.onChange();
  }

  // Cross-site frames and workers are separate targets. They wait until their
  // recording is on, so their first request isn't missed.
  #followChildren(session) {
    this.#command(session, "Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    }).catch(() => {});
  }

  async #addChild({ sessionId, targetInfo, waitingForDebugger }) {
    if (CHILD_TARGETS.has(targetInfo.type)) {
      await this.#command(sessionId, "Network.enable", NETWORK_OPTIONS).catch(
        () => {},
      );
      this.#followChildren(sessionId);
    }
    if (waitingForDebugger) {
      this.#command(sessionId, "Runtime.runIfWaitingForDebugger").catch(
        () => {},
      );
    }
  }

  /** chrome.debugger.onEvent for this tab. */
  handleEvent(session, method, params) {
    if (method === "Target.attachedToTarget") this.#addChild(params);
    else this.log?.handle(method, params, session || "");
  }

  /** chrome.debugger.onDetach for this tab. */
  async handleDetach(reason) {
    const log = this.log;
    this.log = null;
    if (this.mode !== "full") return;
    if (reason === "canceled_by_user") {
      this.mode = "stopped";
      log?.close();
      this.onEnd("You closed Chrome's debugging bar.");
      return;
    }
    // Chrome says the same when the tab closed and when a foreign frame came in.
    this.#useFallback();
    log?.close();
  }

  /** A chrome.webRequest event for this tab. */
  handleWebRequest(event, details) {
    this.ending?.handle(event, details);
    this.fallback?.handle(event, details);
  }

  #startFallback() {
    this.fallback ||= new WebRequestLog({
      wants: this.wants,
      onRequest: this.onRequest,
    });
  }

  #stopFallback() {
    if (!this.fallback) return;
    this.fallback.finish();
    this.ending = this.fallback;
    this.fallback = null;
  }

  #useFallback() {
    this.#startFallback();
    this.mode = "partial";
    this.onChange();
    this.#retryLater();
  }

  #retryLater() {
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      const tab = await this.chrome.tabs.get(this.tabId).catch(() => null);
      if (this.mode !== "partial") return;
      if (!tab) {
        this.end("");
        return;
      }
      try {
        await this.#attach();
      } catch {
        if (this.mode === "partial") this.#retryLater();
      }
    }, RETRY_MS);
  }

  /** The recording ends by itself, with a reason for the person or none. */
  async end(reason) {
    if (this.mode === "stopped") return;
    await this.stop();
    this.onEnd(reason);
  }

  async stop() {
    const wasFull = this.mode === "full";
    this.mode = "stopped";
    clearTimeout(this.timer);
    this.fallback = null;
    this.ending = null;
    const log = this.log;
    this.log = null;
    await log?.close();
    if (wasFull) {
      await this.chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
    }
  }

  static canRecord(url) {
    return !!hostnameOf(url);
  }
}
