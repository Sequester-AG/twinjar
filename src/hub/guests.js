import { cookiesFor, parseSetCookie } from "./cookies.js";

const GUEST = /^guest( [\w-]{1,20})?$/;
const MAX_GUESTS = 50;
const MAX_COOKIES = 300;

const sameCookie = (a, b) =>
  a.name === b.name && a.domain === b.domain && a.path === b.path;

/**
 * Visitors without a browser window, for testing as somebody who isn't signed
 * in: "guest", "guest 2" and so on. Each starts without cookies and keeps what
 * the site sets and what the agent gives it. In memory only.
 */
export class Guests {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.byName = new Map();
  }

  static isName(name) {
    return GUEST.test(name);
  }

  /** Any guest name works. It is only kept once it has a cookie. */
  named(name) {
    return (
      this.byName.get(name) || {
        key: name,
        name,
        guest: true,
        cookies: [],
        tokens: [],
      }
    );
  }

  all() {
    return [...this.byName.values()];
  }

  clear() {
    this.byName.clear();
  }

  /** Cookies the agent chose, by name. null takes one away. */
  choose(guest, url, chosen) {
    const current = cookiesFor(this.#kept(guest).cookies, url, this.now());
    for (const [name, value] of Object.entries(chosen)) {
      const cookies = this.#kept(guest).cookies.filter(
        (cookie) => cookie.name !== name || !current.includes(cookie),
      );
      if (value !== null) {
        cookies.push({
          name,
          value,
          domain: new URL(url).hostname,
          path: "/",
          hostOnly: true,
          chosen: true,
        });
      }
      this.#keep(guest, cookies);
    }
  }

  /** Cookies the site set in its answer. */
  learn(guest, url, headers) {
    for (const [name, value] of headers) {
      if (name.toLowerCase() !== "set-cookie") continue;
      const cookie = parseSetCookie(value, url, this.now());
      if (!cookie) continue;
      const others = this.#kept(guest).cookies.filter(
        (item) => !sameCookie(item, cookie),
      );
      const expired = cookie.expires && cookie.expires * 1000 <= this.now();
      this.#keep(guest, expired ? others : [...others, cookie]);
    }
  }

  // Two requests of a new guest can be under way at once: always continue from
  // what is kept now, not from what this request started with.
  #kept(guest) {
    return this.byName.get(guest.name) || guest;
  }

  #keep(guest, cookies) {
    this.byName.delete(guest.name);
    this.byName.set(guest.name, {
      ...guest,
      cookies: cookies.slice(-MAX_COOKIES),
    });
    if (this.byName.size > MAX_GUESTS) {
      this.byName.delete(this.byName.keys().next().value);
    }
  }
}
