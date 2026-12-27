/** Turning bodies from Chrome's formats into { text, size, base64?, cut? }. */

export const MAX_BODY = 1_000_000;

const TEXT_TYPES =
  /^text\/|json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|multipart\/form-data|yaml|csv/i;

function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text) {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

function asUtf8(bytes, stream) {
  try {
    // With `stream`, a character cut in half at the end is not an error.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream });
  } catch {
    return null;
  }
}

/** Text when it is text, base64 when it isn't. */
export function bodyFromBytes(bytes) {
  if (!bytes.length) return null;
  const kept = bytes.subarray(0, MAX_BODY);
  const cut = kept.length < bytes.length;
  const base = { size: bytes.length, ...(cut ? { cut } : {}) };
  const text = asUtf8(kept, cut);
  if (text !== null && !text.includes("\0")) return { text, ...base };
  return { text: toBase64(kept), base64: true, ...base };
}

export function bodyFromText(text) {
  if (!text) return null;
  const kept = text.slice(0, MAX_BODY);
  const cut = kept.length < text.length;
  return { text: kept, size: text.length, ...(cut ? { cut } : {}) };
}

/** An answer of the debugger: { body, base64Encoded }. */
export function bodyFromDebugger(answer, mimeType) {
  if (!answer || typeof answer.body !== "string") return null;
  if (!answer.base64Encoded) return bodyFromText(answer.body);
  const bytes = fromBase64(answer.body);
  return TEXT_TYPES.test(mimeType || "")
    ? bodyFromBytes(bytes)
    : unreadBody(bytes.length);
}

/** A body that was there but isn't kept: images, fonts, very large files. */
export function unreadBody(size) {
  return size ? { text: "", base64: true, size, cut: true } : null;
}
