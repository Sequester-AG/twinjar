import { isCredentialHeader } from "../shared/credentials.js";
import { hostnameOf } from "../shared/sites.js";
import {
  bodyFromBytes,
  bodyFromDebugger,
  bodyFromText,
  fromBase64,
  unreadBody,
} from "./bodies.js";

const SKIPPED_BODIES = new Set(["Image", "Media", "Font"]);
const MAX_READ = 5_000_000;
const MAX_OPEN = 3000;
const LATE_HEADERS_MS = 300;

export const NETWORK_OPTIONS = {
  maxTotalBufferSize: 100_000_000,
  maxResourceBufferSize: 10_000_000,
  maxPostDataSize: 1_000_000,
};

// Chrome joins repeated headers with a newline and marks HTTP/2's own with ":".
function headerPairs(headers) {
  return Object.entries(headers || {}).flatMap(([name, value]) =>
    name.startsWith(":")
      ? []
      : String(value)
          .split("\n")
          .map((line) => [name, line]),
  );
}

function requestBody(request) {
  const parts = request.postDataEntries;
  if (parts?.length && parts.every((part) => typeof part.bytes === "string")) {
    const chunks = parts.map((part) => fromBase64(part.bytes));
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return bodyFromBytes(bytes);
  }
  return bodyFromText(request.postData);
}

/** Only hops that reached the network report the headers really sent. */
function usedNetwork(hop) {
  const response = hop.response;
  return !(
    hop.fromCache ||
    response?.fromDiskCache ||
    response?.fromServiceWorker ||
    response?.fromPrefetchCache
  );
}

/**
 * Turns the debugger's Network events for one tab into finished requests.
 *
 * Chrome describes a request in pieces: the request, the headers really sent
 * (cookies included), the response, the headers really received, and the end.
 * The two "ExtraInfo" pieces come in any order relative to the others, and a
 * redirect reuses the request id, so they are matched up by position.
 */
export class DebuggerLog {
  constructor({
    wants,
    readBody,
    readPostData,
    onRequest,
    onOther = () => {},
  }) {
    this.wants = wants;
    this.readBody = readBody;
    this.readPostData = readPostData;
    this.onRequest = onRequest;
    this.onOther = onOther;
    this.open = new Map();
    this.finishing = new Set();
    this.closed = false;
  }

  #entry(id) {
    let entry = this.open.get(id);
    if (!entry) {
      entry = { id, hops: [], sent: [], received: [], length: 0 };
      this.open.set(id, entry);
      if (this.open.size > MAX_OPEN) {
        this.open.delete(this.open.keys().next().value);
      }
    }
    return entry;
  }

  handle(method, params, session) {
    if (!params?.requestId || this.closed) return;
    const { requestId } = params;
    switch (method) {
      case "Network.requestWillBeSent":
        this.#request(params, session);
        break;
      case "Network.requestWillBeSentExtraInfo":
        this.#entry(requestId).sent.push(params.headers);
        break;
      case "Network.responseReceivedExtraInfo":
        this.#entry(requestId).received.push(params.headers);
        break;
      case "Network.requestServedFromCache": {
        const hop = this.open.get(requestId)?.hops.at(-1);
        if (hop) hop.fromCache = true;
        break;
      }
      case "Network.responseReceived": {
        const hop = this.open.get(requestId)?.hops.at(-1);
        if (!hop) break;
        hop.response = params.response;
        hop.hasReceived = params.hasExtraInfo;
        hop.type = params.type || hop.type;
        break;
      }
      case "Network.dataReceived": {
        const entry = this.open.get(requestId);
        if (entry) entry.length += params.dataLength || 0;
        break;
      }
      case "Network.loadingFinished":
        this.#end(params, session, "");
        break;
      case "Network.loadingFailed":
        this.#end(params, session, params.errorText || "failed");
        break;
    }
  }

  #request(params, session) {
    const { request, redirectResponse } = params;
    if (!hostnameOf(request.url)) return;
    const known = this.open.get(params.requestId);
    // A redirect of a request that began before recording did.
    if (redirectResponse && !known?.hops.length) return;
    const entry = this.#entry(params.requestId);
    const previous = entry.hops.at(-1);
    if (previous && !redirectResponse) return;
    if (previous) {
      previous.response = redirectResponse;
      previous.hasReceived = params.redirectHasExtraInfo;
      previous.end = params.timestamp;
    }
    const wanted = this.wants(request.url);
    const hop = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      type: params.type,
      time: (params.wallTime || Date.now() / 1000) * 1000,
      start: params.timestamp,
      wanted,
      body: wanted ? requestBody(request) : null,
    };
    if (wanted && !hop.body && request.hasPostData) {
      hop.body = this.readPostData(params.requestId, session).then(
        (answer) => bodyFromText(answer?.postData),
        () => null,
      );
    }
    entry.hops.push(hop);
  }

  #end(params, session, error) {
    const entry = this.open.get(params.requestId);
    if (!entry) return;
    this.open.delete(params.requestId);
    const hop = entry.hops.at(-1);
    if (!hop) return;
    hop.end = params.timestamp;
    hop.error = error;
    const job = this.#finish(entry, session).finally(() =>
      this.finishing.delete(job),
    );
    this.finishing.add(job);
  }

  async #finish(entry, session) {
    const last = entry.hops.at(-1);
    const { response } = last;
    let responseBody = null;
    if (last.wanted && response && !last.error) {
      if (SKIPPED_BODIES.has(last.type) || entry.length > MAX_READ) {
        responseBody = unreadBody(entry.length);
      } else {
        responseBody = await this.readBody(entry.id, session).then(
          (answer) => bodyFromDebugger(answer, response.mimeType),
          () => unreadBody(entry.length),
        );
      }
    }
    // The headers really sent can trail the end of the request a little. New
    // ones no longer reach `entry` once it left `open`, so put it back.
    if (this.#lacksHeaders(entry)) {
      this.open.set(entry.id, entry);
      const until = Date.now() + LATE_HEADERS_MS;
      while (this.#lacksHeaders(entry) && Date.now() < until && !this.closed) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      if (this.open.get(entry.id) === entry) this.open.delete(entry.id);
    }
    await this.#emit(entry, responseBody);
  }

  #lacksHeaders(entry) {
    const sent = entry.hops.filter((hop) => hop.response && usedNetwork(hop));
    const received = entry.hops.filter((hop) => hop.hasReceived);
    return (
      entry.sent.length < sent.length || entry.received.length < received.length
    );
  }

  async #emit(entry, responseBody) {
    let sent = 0;
    let received = 0;
    for (const hop of entry.hops) {
      const sentHeaders = usedNetwork(hop) ? entry.sent[sent++] : null;
      const receivedHeaders =
        hop.response && hop.hasReceived !== false
          ? entry.received[received++]
          : null;
      const requestHeaders = headerPairs(sentHeaders || hop.headers);
      if (!hop.wanted) {
        if (requestHeaders.some(([name]) => isCredentialHeader(name))) {
          this.onOther(hostnameOf(hop.url), hop.type);
        }
        continue;
      }
      const isLast = hop === entry.hops.at(-1);
      this.onRequest({
        time: Math.round(hop.time),
        duration: Math.max(0, Math.round(((hop.end || 0) - hop.start) * 1000)),
        type: String(hop.type || "other").toLowerCase(),
        method: hop.method,
        url: hop.url,
        requestHeaders,
        requestBody: await hop.body,
        status: hop.response?.status || 0,
        statusText: hop.response?.statusText || "",
        responseHeaders: headerPairs(receivedHeaders || hop.response?.headers),
        responseBody: isLast ? responseBody : null,
        mimeType: hop.response?.mimeType || "",
        error: hop.error || "",
        note: hop.note || "",
      });
    }
  }

  /** Recording ends: keep requests that were answered but are still loading. */
  async close() {
    for (const [id, entry] of this.open) {
      const hop = entry.hops.at(-1);
      this.open.delete(id);
      if (!hop?.response) continue;
      hop.note = "Still loading when recording stopped.";
      await this.#emit(entry, unreadBody(entry.length));
    }
    this.closed = true;
    await Promise.all(this.finishing);
  }
}
