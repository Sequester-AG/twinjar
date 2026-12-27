import { bodyFromBytes, bodyFromText } from "./bodies.js";

const NOTE = "Recorded without the response body, which Chrome kept back.";

function headerPairs(headers) {
  return (headers || []).flatMap(({ name, value }) =>
    value === undefined || name.startsWith(":")
      ? []
      : value.split("\n").map((line) => [name, line]),
  );
}

function requestBody(details) {
  const { raw, formData } = details.requestBody || {};
  if (raw?.every((part) => part.bytes)) {
    const chunks = raw.map((part) => new Uint8Array(part.bytes));
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return bodyFromBytes(bytes);
  }
  if (!formData) return null;
  const fields = new URLSearchParams();
  for (const [name, values] of Object.entries(formData)) {
    for (const value of values) fields.append(name, value);
  }
  return bodyFromText(fields.toString());
}

const EVENTS = {
  onBeforeRequest: ["requestBody"],
  onSendHeaders: ["requestHeaders", "extraHeaders"],
  onBeforeRedirect: ["responseHeaders", "extraHeaders"],
  onCompleted: ["responseHeaders", "extraHeaders"],
  onErrorOccurred: null,
};

/**
 * Passes on the requests of every tab while something is recorded. One listener
 * for all tabs, because adding one takes effect too late to see the first
 * request of a tab that was just opened.
 */
export class WebRequestFeed {
  constructor(webRequest, onEvent) {
    this.webRequest = webRequest;
    this.listeners = Object.entries(EVENTS).map(([event, extra]) => ({
      event,
      extra,
      listener: (details) => onEvent(event, details),
    }));
    this.on = false;
  }

  start() {
    if (this.on) return;
    this.on = true;
    for (const { event, extra, listener } of this.listeners) {
      const options = extra ? [extra] : [];
      this.webRequest[event].addListener(
        listener,
        { urls: ["*://*/*"] },
        ...options,
      );
    }
  }

  stop() {
    if (!this.on) return;
    this.on = false;
    for (const { event, listener } of this.listeners) {
      this.webRequest[event].removeListener(listener);
    }
  }
}

/**
 * Records one tab without the debugger, from chrome.webRequest events. Used
 * while Chrome won't let the debugger in. It sees everything but response
 * bodies, and only on sites the person has allowed.
 */
export class WebRequestLog {
  constructor({ wants, onRequest }) {
    this.wants = wants;
    this.onRequest = onRequest;
    this.open = new Map();
    this.accepting = true;
  }

  handle(event, details) {
    if (event === "onBeforeRequest") {
      this.#begin(details);
      return;
    }
    const entry = this.open.get(details.requestId);
    if (!entry) return;
    if (event === "onSendHeaders") {
      entry.requestHeaders = details.requestHeaders;
      return;
    }
    // A redirect goes on under the same id, starting with onBeforeRequest.
    if (event !== "onBeforeRedirect") this.open.delete(details.requestId);
    this.#emit(entry, details);
  }

  #begin(details) {
    if (!this.accepting && !this.open.has(details.requestId)) return;
    if (!this.wants(details.url)) {
      this.open.delete(details.requestId);
      return;
    }
    this.open.set(details.requestId, {
      time: details.timeStamp,
      type: details.type,
      method: details.method,
      url: details.url,
      requestBody: requestBody(details),
    });
  }

  #emit(entry, details) {
    const type = { main_frame: "document", xmlhttprequest: "xhr" };
    const { responseHeaders = [] } = details;
    this.onRequest({
      ...entry,
      time: Math.round(entry.time),
      duration: Math.max(0, Math.round(details.timeStamp - entry.time)),
      type: type[entry.type] || entry.type,
      requestHeaders: headerPairs(entry.requestHeaders),
      status: details.statusCode || 0,
      statusText: (details.statusLine || "").split(" ").slice(2).join(" "),
      responseHeaders: headerPairs(responseHeaders),
      responseBody: null,
      mimeType:
        responseHeaders.find(({ name }) => /^content-type$/i.test(name))
          ?.value || "",
      error: details.error || "",
      note: NOTE,
    });
  }

  /** Take no new requests; the ones under way still finish. */
  finish() {
    this.accepting = false;
  }
}
