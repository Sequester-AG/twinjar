import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";

const TIMEOUT_MS = 30_000;
const MAX_WIRE_BYTES = 5_000_000;
const MAX_KEPT_BYTES = 1_000_000;

const DECODERS = {
  gzip: zlib.gunzipSync,
  "x-gzip": zlib.gunzipSync,
  deflate: zlib.inflateSync,
  br: zlib.brotliDecompressSync,
};

function decode(buffer, encoding) {
  const decoder = DECODERS[String(encoding || "").toLowerCase()];
  if (!decoder || !buffer.length) return buffer;
  try {
    return decoder(buffer, { maxOutputLength: MAX_WIRE_BYTES * 4 });
  } catch {
    return buffer;
  }
}

/** Bytes as text when they are valid UTF-8, as base64 when they aren't. */
export function bodyOf(buffer, { cut = false } = {}) {
  if (!buffer.length) return null;
  const kept = buffer.subarray(0, MAX_KEPT_BYTES);
  const shortened = cut || kept.length < buffer.length;
  const base = {
    size: buffer.length,
    ...(shortened ? { cut: true } : {}),
  };
  const decoded = new TextDecoder("utf-8").decode(kept);
  // One broken character at the very end is only where the text was cut.
  const broken = decoded.indexOf("\uFFFD");
  if (
    !decoded.includes("\0") &&
    (broken === -1 || (shortened && broken >= decoded.length - 1))
  ) {
    return { text: decoded, ...base };
  }
  return { text: kept.toString("base64"), base64: true, ...base };
}

/**
 * Send one request and return what came back. Redirects are returned, not
 * followed: a redirect can lead to a site the person didn't choose.
 */
export function transmit({ method, url, headers, body }) {
  const target = new URL(url);
  const client = target.protocol === "https:" ? https : http;
  const started = Date.now();
  const grouped = {};
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    grouped[key] =
      key in grouped ? [].concat(grouped[key], value) : String(value);
  }
  grouped["accept-encoding"] = "gzip, deflate, br";
  if (body?.length) grouped["content-length"] = String(body.length);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ time: started, duration: Date.now() - started, ...result });
    };
    const fail = (error) => finish({ status: 0, error: error.message });
    let request;
    const timer = setTimeout(() => {
      fail(new Error(`No answer within ${TIMEOUT_MS / 1000} seconds.`));
      request?.destroy();
    }, TIMEOUT_MS);
    try {
      request = client.request(target, { method, headers: grouped });
    } catch (error) {
      fail(error);
      return;
    }
    request.on("error", fail);
    request.on("response", (response) => {
      const chunks = [];
      let size = 0;
      const done = (cut) => {
        const raw = Buffer.concat(chunks);
        const decoded = decode(raw, response.headers["content-encoding"]);
        const responseHeaders = [];
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          responseHeaders.push([
            response.rawHeaders[i],
            response.rawHeaders[i + 1],
          ]);
        }
        finish({
          status: response.statusCode,
          statusText: response.statusMessage || "",
          responseHeaders,
          responseBody: bodyOf(decoded, { cut }),
          mimeType: response.headers["content-type"] || "",
        });
      };
      response.on("data", (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > MAX_WIRE_BYTES) {
          done(true);
          request.destroy();
        }
      });
      response.on("end", () => done(false));
      response.on("error", fail);
    });
    request.end(body?.length ? body : undefined);
  });
}
