/**
 * What counts as "the same site". The extension and the hub both import this
 * file, so a request the extension would not record is also one the hub will
 * not send.
 *
 * A site is a hostname that covers its subdomains: "example.com" covers
 * "example.com" and "api.example.com". IP addresses and single-label names
 * ("localhost") only cover themselves.
 */

// Domains under which every subdomain belongs to somebody else. This is a small
// hand-picked part of https://publicsuffix.org, enough to suggest a sensible
// site. Additions are welcome.
const SHARED_HOSTING = new Set([
  "amplifyapp.com",
  "appspot.com",
  "azurestaticapps.net",
  "azurewebsites.net",
  "blogspot.com",
  "cloudfront.net",
  "deno.dev",
  "elasticbeanstalk.com",
  "firebaseapp.com",
  "fly.dev",
  "github.io",
  "gitlab.io",
  "glitch.me",
  "herokuapp.com",
  "myshopify.com",
  "netlify.app",
  "ngrok-free.app",
  "ngrok.app",
  "ngrok.io",
  "onrender.com",
  "pages.dev",
  "railway.app",
  "replit.app",
  "run.app",
  "surge.sh",
  "trycloudflare.com",
  "up.railway.app",
  "vercel.app",
  "web.app",
  "workers.dev",
]);

// Second levels that act as a suffix under a country code: co.uk, com.au, gov.br.
const COUNTRY_SECOND_LEVELS = new Set([
  "ac",
  "co",
  "com",
  "edu",
  "go",
  "gob",
  "gov",
  "mil",
  "ne",
  "net",
  "nhs",
  "or",
  "org",
]);

/** The hostname of an http(s) URL, or "" for anything else. */
export function hostnameOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  return parsed.hostname.toLowerCase().replace(/\.$/, "");
}

function isAddress(hostname) {
  return hostname.startsWith("[") || /^\d+(\.\d+){3}$/.test(hostname);
}

/** Can this name be used as a site? Rejects wildcards, URLs and public suffixes. */
export function isSiteName(name) {
  if (typeof name !== "string" || name.length > 253) return false;
  if (/^\[[0-9a-f:.]+\]$/.test(name) || isAddress(name)) return true;
  const labels = name.split(".");
  const valid = labels.every((label) =>
    /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label),
  );
  return valid && !isSharedSuffix(name);
}

function isSharedSuffix(name) {
  if (SHARED_HOSTING.has(name)) return true;
  const labels = name.split(".");
  return (
    labels.length === 2 &&
    labels[1].length === 2 &&
    COUNTRY_SECOND_LEVELS.has(labels[0])
  );
}

/** Does this site cover this hostname? */
export function siteCovers(site, hostname) {
  if (!site || !hostname) return false;
  if (site === hostname) return true;
  if (isAddress(hostname) || !site.includes(".")) return false;
  return hostname.endsWith(`.${site}`);
}

export function coveredBy(sites, hostname) {
  return (sites || []).some((site) => siteCovers(site, hostname));
}

/**
 * The site to offer for a hostname: its registrable domain, so an app and its
 * API on another subdomain are one choice. "app.example.co.uk" → "example.co.uk".
 */
export function suggestSite(hostname) {
  if (!hostname || isAddress(hostname)) return hostname || "";
  const labels = hostname.split(".");
  for (let take = 2; take <= labels.length; take++) {
    const candidate = labels.slice(-take).join(".");
    if (!isSharedSuffix(candidate)) return candidate;
  }
  return hostname;
}

/** Chrome match patterns that give the extension access to a site. */
export function permissionsFor(site) {
  if (isAddress(site) || !site.includes(".")) return [`*://${site}/*`];
  return [`*://*.${site}/*`];
}
