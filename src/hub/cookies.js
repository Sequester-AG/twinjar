/** The parts of RFC 6265 needed to send an account's cookies like a browser does. */

export function parseCookieHeader(header) {
  const pairs = [];
  for (const part of String(header || "").split(";")) {
    const at = part.indexOf("=");
    if (at < 1) continue;
    pairs.push({
      name: part.slice(0, at).trim(),
      value: part.slice(at + 1).trim(),
    });
  }
  return pairs;
}

function domainMatches(cookie, hostname) {
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  if (hostname === domain) return true;
  return !cookie.hostOnly && hostname.endsWith(`.${domain}`);
}

function pathMatches(cookie, pathname) {
  const path = cookie.path || "/";
  if (pathname === path) return true;
  if (!pathname.startsWith(path)) return false;
  return path.endsWith("/") || pathname[path.length] === "/";
}

export function isLocal(hostname) {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]"
  );
}

/** The cookies a browser would send to this URL, longest path first. */
export function cookiesFor(cookies, url, now = Date.now()) {
  const { hostname, pathname, protocol } = new URL(url);
  const secure = protocol === "https:" || isLocal(hostname);
  return cookies
    .filter(
      (cookie) =>
        domainMatches(cookie, hostname) &&
        pathMatches(cookie, pathname) &&
        (secure || !cookie.secure) &&
        (!cookie.expires || cookie.expires * 1000 > now),
    )
    .sort((a, b) => (b.path || "/").length - (a.path || "/").length);
}

export function cookieHeader(cookies) {
  return cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
}
