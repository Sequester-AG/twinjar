/**
 * Which request and response headers carry a sign-in. The extension uses this
 * to know which headers belong to an account, the hub to know which values the
 * agent must never see.
 */

const EXACT = new Set([
  "authorization",
  "cookie",
  "cookie2",
  "proxy-authorization",
  "set-cookie",
  "x-amz-security-token",
]);

const PART =
  /(^|-)(auth|token|jwt|secret|session|sessionid|api-?key|csrf|xsrf|csrftoken|xsrftoken)(-|$)/;

export function isCredentialHeader(name) {
  const lower = String(name || "").toLowerCase();
  return EXACT.has(lower) || PART.test(lower);
}

/** Credential headers other than cookies, which travel separately. */
export function isTokenHeader(name) {
  const lower = String(name || "").toLowerCase();
  return isCredentialHeader(lower) && !/^(set-)?cookie2?$/.test(lower);
}
