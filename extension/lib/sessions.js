import { isTokenHeader } from "../shared/credentials.js";
import { coveredBy, hostnameOf } from "../shared/sites.js";

const STORE_KEY = "tokens";
const MAX_TOKENS = 200;

/** Chrome's cookie stores: "0" for normal windows, "1" for incognito. */
const COOKIE_STORES = { normal: "0", incognito: "1" };

export const jarOf = (tab) => (tab.incognito ? "incognito" : "normal");

/**
 * What it takes to be an account on its sites: its cookies, read fresh from the
 * browser each time, and the token headers its pages last sent, which only
 * exist in passing and are remembered here until the browser closes.
 */
export class Sessions {
  constructor(chrome) {
    this.chrome = chrome;
    this.tokens = new Map();
  }

  async load() {
    const saved = await this.chrome.storage.session.get(STORE_KEY);
    this.tokens = new Map(saved[STORE_KEY] || []);
  }

  async read(jar, sites) {
    const lists = await Promise.all(
      sites.map((site) =>
        this.chrome.cookies
          .getAll({
            domain: site.replace(/^\[|\]$/g, ""),
            storeId: COOKIE_STORES[jar],
            partitionKey: {},
          })
          .catch(() => []),
      ),
    );
    const cookies = lists
      .flat()
      .filter((cookie) => {
        // A partitioned cookie belongs to the page it is embedded in.
        const top = cookie.partitionKey?.topLevelSite;
        return !top || coveredBy(sites, hostnameOf(top));
      })
      .map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        hostOnly: cookie.hostOnly,
        expires: cookie.expirationDate || 0,
      }))
      .sort((a, b) =>
        `${a.domain}${a.path}${a.name}` < `${b.domain}${b.path}${b.name}`
          ? -1
          : 1,
      );
    const tokens = [...this.tokens.values()]
      .filter((token) => token.jar === jar && coveredBy(sites, token.host))
      .map(({ host, name, value }) => ({ host, name, value }));
    return { cookies, tokens };
  }

  /** Note the token headers of one request. True when something is new. */
  note(jar, url, headers) {
    const host = hostnameOf(url);
    let changed = false;
    for (const { name, value } of headers || []) {
      if (!value || !isTokenHeader(name)) continue;
      const key = `${jar} ${host} ${name.toLowerCase()}`;
      if (this.tokens.get(key)?.value === value) continue;
      this.tokens.delete(key);
      this.tokens.set(key, { jar, host, name: name.toLowerCase(), value });
      changed = true;
    }
    while (this.tokens.size > MAX_TOKENS) {
      this.tokens.delete(this.tokens.keys().next().value);
    }
    if (changed) this.#save();
    return changed;
  }

  /** Forget tokens that no longer belong to an account's sites. */
  prune(sitesOf) {
    for (const [key, { jar, host }] of this.tokens) {
      if (!coveredBy(sitesOf(jar), host)) this.tokens.delete(key);
    }
    this.#save();
  }

  // storage.session lives in memory: tokens never reach the disk.
  #save() {
    this.chrome.storage.session
      .set({ [STORE_KEY]: [...this.tokens] })
      .catch(() => {});
  }
}
