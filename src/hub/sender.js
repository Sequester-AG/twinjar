import { hostnameOf } from "../../extension/shared/sites.js";
import {
  isCredentialHeader,
  isTokenHeader,
} from "../../extension/shared/credentials.js";
import { cookieHeader, isLocal, parseCookieHeader } from "./cookies.js";
import { HubError } from "./errors.js";
import { bodyOf, transmit } from "./transmit.js";
import { HIDDEN_PATTERN } from "./vault.js";

// Set by the connection itself, or they would change what the server answers
// ("304, use your cached copy") instead of showing it.
const DROPPED = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "expect",
  "host",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "keep-alive",
  "proxy-connection",
  "range",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const METHOD = /^[A-Z][A-Z0-9_-]{0,19}$/;
const HEADER_NAME = /^[\w!#$%&'*+.^`|~-]+$/;
const MAX_CHOSEN_COOKIES = 100;
const MIN_SWAP_LENGTH = 8;
const MAX_AT_ONCE = 4;

const valueOf = (headers, wanted) =>
  headers.find(([name]) => name.toLowerCase() === wanted)?.[1];

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Values of the original account's cookies that also travel elsewhere in the
 * request (a CSRF token repeated in a header or a form field), with what the
 * other account has in the same cookie.
 */
export function cookieSwaps(originalCookies, cookies) {
  const swaps = [];
  for (const { name, value } of originalCookies) {
    const own = cookies.find((cookie) => cookie.name === name)?.value;
    if (!own || own === value || value.length < MIN_SWAP_LENGTH) continue;
    swaps.push({ name, from: value, to: own });
    const decoded = safeDecode(value);
    if (decoded !== value) {
      swaps.push({ name, from: decoded, to: safeDecode(own) });
    }
    const encoded = encodeURIComponent(value);
    if (encoded !== value) {
      swaps.push({ name, from: encoded, to: encodeURIComponent(own) });
    }
  }
  return swaps.sort((a, b) => b.from.length - a.from.length);
}

/** The cookies an agent chose itself, checked: { name: value, or null }. */
function chosenCookies({ cookies, headers }) {
  const chosen = Object.entries(cookies || {});
  if (!chosen.length) return {};
  if (Object.keys(headers || {}).some((n) => n.toLowerCase() === "cookie")) {
    throw new HubError(
      400,
      "Give either cookies or a Cookie header, not both.",
    );
  }
  if (chosen.length > MAX_CHOSEN_COOKIES) {
    throw new HubError(400, `At most ${MAX_CHOSEN_COOKIES} cookies.`);
  }
  for (const [name, value] of chosen) {
    const valid =
      HEADER_NAME.test(name) &&
      (value === null ||
        (typeof value === "string" && !/[;\r\n\0]/.test(value)));
    if (!valid) throw new HubError(400, `"${name}" is not a valid cookie.`);
  }
  return Object.fromEntries(chosen);
}

/**
 * Work out the request to send: a recorded one (or a new one) with the chosen
 * account's sign-in in place of the original's. Pure, so it is easy to test.
 *
 * account: { cookies, tokens, guest } for this URL, or null to send signed out.
 *
 * `known` are the headers whose sign-ins the vault should learn. What the agent
 * wrote is left out: it knows that already, and should see it if a page shows
 * it. It would also let an agent crowd the real ones out of the vault.
 */
export function prepare({ record, input, account }) {
  const notes = [];
  const url = input.url || record?.url;
  const method = String(input.method || record?.method || "GET").toUpperCase();
  if (!url || !hostnameOf(url)) {
    throw new HubError(400, "Give a full http(s) URL or a recorded request.");
  }
  if (!METHOD.test(method) || method === "CONNECT") {
    throw new HubError(400, `"${method}" is not a method Twinjar can send.`);
  }
  const custom = input.headers || {};
  const chosen = chosenCookies(input);
  for (const given of [
    url,
    input.body,
    ...Object.values(custom),
    ...Object.values(chosen),
  ]) {
    if (typeof given === "string" && HIDDEN_PATTERN.test(given)) {
      throw new HubError(
        400,
        "This contains a [hidden] placeholder. Leave that part out: Twinjar fills in the account's sign-in by itself.",
      );
    }
  }

  const original = record?.requestHeaders || [];
  const originalCookies = parseCookieHeader(valueOf(original, "cookie"));
  const kept = account?.cookies || [];
  const cookies = [
    ...kept.filter(({ name }) => !Object.hasOwn(chosen, name)),
    ...Object.entries(chosen)
      .filter(([, value]) => value !== null)
      .map(([name, value]) => ({ name, value, chosen: true })),
  ];
  // What the agent chose belongs to a guest, but not to somebody's account: there
  // it changes that one cookie and nothing else in the request.
  const own = account?.guest ? cookies : kept;
  const swaps = account ? cookieSwaps(originalCookies, own) : [];
  const swapped = new Set();
  const swap = (text) => {
    let out = text;
    for (const { name, from, to } of swaps) {
      if (!out.includes(from)) continue;
      out = out.split(from).join(to);
      swapped.add(name);
    }
    return out;
  };

  const headers = [];
  const customNames = new Set(
    Object.keys(custom).map((name) => name.toLowerCase()),
  );
  for (const [name, value] of original) {
    const lower = name.toLowerCase();
    if (DROPPED.has(lower) || customNames.has(lower)) continue;
    if (name.startsWith(":") || isCredentialHeader(lower)) continue;
    headers.push([name, swap(value)]);
  }

  // Cookies know whether they may travel unencrypted. Tokens don't, so they
  // only do where the site itself was recorded doing it.
  const exposed =
    url.toLowerCase().startsWith("http:") &&
    !isLocal(hostnameOf(url)) &&
    !record?.url.toLowerCase().startsWith("http:");

  if (cookies.length && !customNames.has("cookie")) {
    headers.push(["Cookie", cookieHeader(cookies)]);
  }
  if (account) {
    const originalTokens = exposed
      ? []
      : original.filter(([name]) => isTokenHeader(name));
    if (exposed) {
      notes.push("Sent without token headers: this address is not https.");
    }
    const signedIn = originalCookies.length > 0 || originalTokens.length > 0;
    for (const [name, value] of originalTokens) {
      const lower = name.toLowerCase();
      if (customNames.has(lower)) continue;
      // A header that repeats a cookie follows the cookie. Others are whatever
      // the account's own pages last sent to this host.
      const mirrored = swap(value);
      const repeatsCookie = own.some(
        (cookie) =>
          cookie.value === value || safeDecode(cookie.value) === value,
      );
      if (mirrored !== value || repeatsCookie) {
        headers.push([name, mirrored]);
        continue;
      }
      const token = account.tokens.find((item) => item.name === lower);
      if (token) headers.push([name, token.value]);
      else {
        notes.push(
          account.guest
            ? `Sent without ${name}: a guest has none. Set it in headers if the site needs it.`
            : `Sent without ${name}: this account has not sent one to this host yet. Use the site in its window for a moment, then try again.`,
        );
      }
    }
    if (!signedIn && !exposed) {
      for (const token of account.tokens) {
        if (!customNames.has(token.name)) {
          headers.push([token.name, token.value]);
        }
      }
    }
    if (!cookies.length && !account.tokens.length) {
      notes.push(
        account.guest
          ? "This guest has no cookies for this host yet."
          : "This account has no cookies or tokens for this host.",
      );
    }
  }
  const known = [
    ...headers.filter(([name]) => name !== "Cookie"),
    ["Cookie", cookieHeader(cookies.filter((cookie) => !cookie.chosen))],
  ];

  for (const [name, value] of Object.entries(custom)) {
    if (value === null) continue;
    if (!HEADER_NAME.test(name) || /[\r\n\0]/.test(String(value))) {
      throw new HubError(400, `"${name}" is not a valid header.`);
    }
    if (DROPPED.has(name.toLowerCase())) {
      throw new HubError(400, `Twinjar sets ${name} itself.`);
    }
    headers.push([name, String(value)]);
  }

  let body = null;
  if (typeof input.body === "string") {
    body = Buffer.from(input.body, "utf8");
    if (!body.length && record?.requestBody) {
      notes.push(
        "Sent with an empty body instead of the recorded one. Leave body out to keep that.",
      );
    }
  } else if (record?.requestBody && method !== "GET" && method !== "HEAD") {
    if (record.requestBody.cut) {
      throw new HubError(
        400,
        "The recorded body was too large to keep whole, so this can't be sent again as it was. Give a body.",
      );
    }
    body = record.requestBody.base64
      ? Buffer.from(record.requestBody.text, "base64")
      : Buffer.from(swap(record.requestBody.text), "utf8");
  }
  const finalUrl = input.url ? url : swap(url);
  if (swapped.size) {
    notes.push(
      `Also replaced where they were repeated: ${[...swapped].join(", ")}.`,
    );
  }
  return { method, url: finalUrl, headers, body, notes, chosen, known };
}

/**
 * Does the request still carry the original account's sign-in in its address or
 * body? Then an answer says nothing about the account it was sent as.
 */
function carriesOriginal(record, prepared, vault) {
  const parts = (url, body) => `${url}\n${body || ""}`;
  const before = vault.secretsIn(
    parts(
      record.url,
      record.requestBody?.base64 ? "" : record.requestBody?.text,
    ),
  );
  const after = parts(prepared.url, prepared.body?.toString("utf8"));
  return [...before].some((secret) => after.includes(secret));
}

/** Sends requests for the agent, within the limits the person set. */
export class Sender {
  constructor({ accounts, traffic, vault, perMinute, now = Date.now }) {
    this.accounts = accounts;
    this.traffic = traffic;
    this.vault = vault;
    this.perMinute = perMinute;
    this.now = now;
    this.recent = [];
    this.active = 0;
    this.hubPort = 0;
  }

  #takeSlot() {
    const now = this.now();
    this.recent = this.recent.filter((at) => now - at < 60_000);
    if (this.recent.length >= this.perMinute) {
      throw new HubError(
        429,
        `At most ${this.perMinute} requests a minute. Wait a little.`,
      );
    }
    if (this.active >= MAX_AT_ONCE) {
      throw new HubError(429, "Too many requests at once. Send them in turn.");
    }
    this.recent.push(now);
  }

  #recordFor(id) {
    if (!id) return null;
    const record = this.traffic.get(id);
    if (!record) {
      throw new HubError(404, `There is no recorded request ${id}.`);
    }
    return record;
  }

  /** `as`: an account or guest name, "signed out", or nothing for the original. */
  #accountFor(as, record) {
    if (String(as || "").toLowerCase() === "signed out") return null;
    if (as && String(as).toLowerCase() !== "same") {
      return this.accounts.named(as);
    }
    if (!record) {
      throw new HubError(400, 'Say which account to use, or "signed out".');
    }
    return record.account
      ? this.accounts.named(this.accounts.nameOf(record.account))
      : null;
  }

  async send(input) {
    const record = this.#recordFor(input.request);
    const account = this.#accountFor(input.as, record);
    const url = input.url || record?.url;
    const hostname = hostnameOf(url);
    if (!hostname) {
      throw new HubError(400, "Give a full http(s) URL or a recorded request.");
    }
    const prepared = prepare({
      record,
      input,
      account: account && {
        cookies: this.accounts.cookiesFor(account, url),
        tokens: this.accounts.tokensFor(account, hostname),
        guest: account.guest,
      },
    });
    const target = new URL(prepared.url);
    this.accounts.assertMaySend(account, prepared.method, hostnameOf(target));
    if (
      Number(target.port) === this.hubPort &&
      /^(localhost|127\.|\[::1\])/.test(target.hostname)
    ) {
      throw new HubError(403, "Twinjar doesn't send requests to itself.");
    }
    if (
      record &&
      record.account !== (account?.key || null) &&
      carriesOriginal(record, prepared, this.vault)
    ) {
      prepared.notes.push(
        "The address or body still carries a sign-in value from the original request, so this answer may be for the original account.",
      );
    }
    this.#takeSlot();
    const { guests } = this.accounts;
    if (account?.guest) guests.choose(account, prepared.url, prepared.chosen);
    this.active++;
    let result;
    try {
      result = await transmit(prepared);
    } finally {
      this.active--;
    }
    const answered = result.responseHeaders || [];
    if (account?.guest) guests.learn(account, prepared.url, answered);
    this.vault.addHeaders(prepared.known);
    this.vault.addHeaders(answered);
    return this.traffic.add(
      {
        type: "agent",
        method: prepared.method,
        url: prepared.url,
        requestHeaders: prepared.headers,
        requestBody: prepared.body && bodyOf(prepared.body),
        note: prepared.notes.join(" "),
        basedOn: record?.id || "",
        ...result,
      },
      { account: account?.key || null, source: "agent" },
    );
  }
}
