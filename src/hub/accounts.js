import { coveredBy, isSiteName } from "../../extension/shared/sites.js";
import { isTokenHeader } from "../../extension/shared/credentials.js";
import { cookiesFor } from "./cookies.js";
import { HubError } from "./errors.js";
import { Guests } from "./guests.js";

export const JARS = ["normal", "incognito"];
export const ACCESS_LEVELS = ["off", "read", "full"];
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const MAX_SITES = 50;
const MAX_COOKIES = 1000;
const MAX_TOKENS = 200;
const MAX_VALUE = 32_000;

const isHeaderSafe = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= MAX_VALUE &&
  !/[\r\n\0]/.test(value);

/**
 * The signed-in accounts of every paired browser, in memory only. One account
 * is one cookie jar: a browser profile's normal windows, or its incognito ones.
 */
export class Accounts {
  constructor({ registry, vault, now = Date.now }) {
    this.registry = registry;
    this.vault = vault;
    this.now = now;
    this.byKey = new Map();
    this.guests = new Guests({ now });
  }

  static key(browserId, jar) {
    return `${browserId}:${jar}`;
  }

  /** What a browser currently shares. Jars it leaves out are signed off. */
  update(browser, { access, jars }) {
    if (!ACCESS_LEVELS.includes(access)) {
      throw new HubError(400, "Unknown access level.");
    }
    const names = {};
    const present = new Set();
    for (const item of Array.isArray(jars) ? jars : []) {
      if (!JARS.includes(item?.jar)) continue;
      const sites = (Array.isArray(item.sites) ? item.sites : [])
        .filter(isSiteName)
        .slice(0, MAX_SITES);
      const key = Accounts.key(browser.id, item.jar);
      const known = this.byKey.get(key);
      const account = {
        key,
        browser: browser.name,
        jar: item.jar,
        name: this.registry.nameAccount(browser, item.jar, item.name),
        sites,
        access,
        connected: true,
        recording: typeof item.recording === "string" ? item.recording : "",
        // A site that was removed must not leave its sign-in behind.
        cookies: (known?.cookies || []).filter((cookie) =>
          coveredBy(sites, cookie.domain.replace(/^\./, "")),
        ),
        tokens: (known?.tokens || []).filter((token) =>
          coveredBy(sites, token.host),
        ),
        refreshedAt: known?.refreshedAt || null,
      };
      this.byKey.set(key, account);
      present.add(key);
      names[item.jar] = account.name;
    }
    for (const account of this.#ofBrowser(browser.id)) {
      if (present.has(account.key)) continue;
      Object.assign(account, {
        connected: false,
        recording: "",
        sites: [],
        cookies: [],
        tokens: [],
      });
    }
    return names;
  }

  /** The complete, current sign-in of one jar. Replaces what was there. */
  updateSession(browser, { jar, cookies, tokens }) {
    const account = this.byKey.get(Accounts.key(browser.id, jar));
    if (!account?.connected) {
      throw new HubError(409, "Send the browser's state first.");
    }
    account.cookies = (Array.isArray(cookies) ? cookies : [])
      .filter(
        (cookie) =>
          cookie &&
          typeof cookie.name === "string" &&
          !/[=;\s\0]/.test(cookie.name) &&
          isHeaderSafe(cookie.value) &&
          typeof cookie.domain === "string" &&
          coveredBy(
            account.sites,
            cookie.domain.replace(/^\./, "").toLowerCase(),
          ),
      )
      .slice(0, MAX_COOKIES)
      .map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain.toLowerCase(),
        path: typeof cookie.path === "string" ? cookie.path : "/",
        secure: !!cookie.secure,
        httpOnly: !!cookie.httpOnly,
        hostOnly: !!cookie.hostOnly,
        expires: Number(cookie.expires) || 0,
      }));
    account.tokens = (Array.isArray(tokens) ? tokens : [])
      .filter(
        (token) =>
          token &&
          isTokenHeader(token.name) &&
          isHeaderSafe(token.value) &&
          coveredBy(account.sites, String(token.host || "")),
      )
      .slice(0, MAX_TOKENS)
      .map(({ host, name, value }) => ({
        host,
        name: name.toLowerCase(),
        value,
      }));
    account.refreshedAt = this.now();
    for (const cookie of account.cookies) this.vault.addCookie(cookie);
    for (const token of account.tokens) this.vault.addToken(token);
  }

  removeBrowser(browserId) {
    for (const { key } of this.#ofBrowser(browserId)) this.byKey.delete(key);
  }

  #ofBrowser(browserId) {
    return [...this.byKey.values()].filter((account) =>
      account.key.startsWith(`${browserId}:`),
    );
  }

  all() {
    return [...this.byKey.values()];
  }

  connected() {
    return this.all().filter((account) => account.connected);
  }

  nameOf(key) {
    if (!key) return "signed out";
    if (Guests.isName(key)) return key;
    return this.byKey.get(key)?.name || "removed account";
  }

  named(name) {
    const wanted = String(name || "")
      .trim()
      .toLowerCase();
    const account = this.connected().find(
      (item) => item.name.toLowerCase() === wanted,
    );
    if (account) return account;
    // Somebody may have called their own account "guest": that one goes first,
    // also while its window is closed.
    const taken = this.all().some((item) => item.name.toLowerCase() === wanted);
    if (Guests.isName(wanted) && !taken) return this.guests.named(wanted);
    const names = this.connected().map((item) => `"${item.name}"`);
    throw new HubError(
      404,
      names.length
        ? `There is no connected account "${name}". Connected: ${names.join(", ")}.`
        : "No account is connected. Add a site in the Twinjar extension first.",
    );
  }

  /**
   * May an agent send this? The person chooses the sites and the access level
   * in the extension; nothing an agent says can change either.
   */
  assertMaySend(account, method, hostname) {
    const own = account && !account.guest;
    const candidates = own ? [account] : this.connected();
    const allowed = candidates.filter((item) =>
      coveredBy(item.sites, hostname),
    );
    if (!allowed.length) {
      throw new HubError(
        403,
        `${hostname} is not one of ${own ? `${account.name}'s` : "the connected"} sites. ` +
          "The person at the browser can add it in the Twinjar extension.",
      );
    }
    if (allowed.some((item) => item.access === "full")) return;
    if (allowed.every((item) => item.access === "off")) {
      throw new HubError(
        403,
        "Sending is off. The person at the browser can turn it on in the Twinjar extension.",
      );
    }
    if (!READ_METHODS.has(method)) {
      throw new HubError(
        403,
        `Sending is read-only (GET, HEAD, OPTIONS), and this is a ${method}. ` +
          "The person at the browser can allow changes in the Twinjar extension.",
      );
    }
  }

  cookiesFor(account, url) {
    return cookiesFor(account.cookies, url, this.now());
  }

  tokensFor(account, hostname) {
    return account.tokens.filter((token) => token.host === hostname);
  }
}
