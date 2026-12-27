/** Talks to the Twinjar hub on this computer. */

export const DEFAULT_PORT = 47321;
const TIMEOUT_MS = 10_000;
const TRUST_MS = 3000;

const hex = (buffer) =>
  [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** What the hub must answer to a nonce: only it and we know the token's hash. */
export async function expectedProof(token, nonce) {
  const encode = (text) => new TextEncoder().encode(text);
  const hash = hex(await crypto.subtle.digest("SHA-256", encode(token)));
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey(
    "raw",
    encode(hash),
    algorithm,
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, encode(nonce)));
}

export class HubError extends Error {
  /** kind: "offline", "unpaired", "stranger" or "refused" */
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export class Hub {
  /** link: { port, id, token }, from pair() */
  constructor(link, { fetch = globalThis.fetch.bind(globalThis) } = {}) {
    this.link = link;
    this.fetch = fetch;
    this.trustedUntil = 0;
    this.boot = "";
  }

  static async pair(port, code, name, options) {
    const hub = new Hub({ port }, options);
    const answer = await hub.#request("POST", "/browser/pair", { code, name });
    return { port, id: answer.id, token: answer.token };
  }

  /**
   * Make sure the program on that port is the hub we paired with, before any
   * cookie leaves the browser. Returns an id that changes when it restarts.
   */
  async verify() {
    if (Date.now() < this.trustedUntil) return this.boot;
    const { id, token } = this.link;
    const nonce = hex(crypto.getRandomValues(new Uint8Array(24)));
    const { proof, boot } = await this.#request(
      "GET",
      `/browser/hello?id=${id}&nonce=${nonce}`,
    );
    if (proof !== (await expectedProof(token, nonce))) {
      throw new HubError(
        "stranger",
        "Another program is using Twinjar's port.",
      );
    }
    this.boot = boot;
    this.trustedUntil = Date.now() + TRUST_MS;
    return boot;
  }

  async call(method, path, body) {
    await this.verify();
    try {
      const answer = await this.#request(method, path, body, this.link.token);
      // Another boot id: it restarted since we checked, and knows nothing.
      this.boot = answer.boot;
      return answer;
    } catch (error) {
      if (error.kind !== "refused") this.trustedUntil = 0;
      throw error;
    }
  }

  async #request(method, path, body, token) {
    let response;
    let answer;
    try {
      response = await this.fetch(`http://127.0.0.1:${this.link.port}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body && JSON.stringify(body),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      answer = await response.json();
    } catch {
      throw new HubError("offline", "Twinjar isn't running.");
    }
    if (response.ok) return answer;
    throw new HubError(
      response.status === 401 ? "unpaired" : "refused",
      answer.error || `The hub refused (${response.status}).`,
    );
  }
}
