import { coveredBy, hostnameOf } from "../../extension/shared/sites.js";
import { HubError } from "./errors.js";

/** The facts in a body: "path=value" for JSON, trimmed lines for the rest. */
function features(body) {
  if (!body?.text) return new Set();
  if (!body.base64) {
    try {
      const out = new Set();
      flatten(JSON.parse(body.text), "", out);
      return out;
    } catch {
      // not JSON
    }
  }
  return new Set(
    body.text
      .split(/\n|(?<=>)/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

function flatten(value, path, out) {
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      flatten(item, Array.isArray(value) ? `${path}[]` : `${path}.${key}`, out);
    }
    return;
  }
  out.add(`${path}=${JSON.stringify(value)}`);
}

/** 0 to 100: how much of the two bodies is the same. */
export function similarity(a, b) {
  if ((a?.text || "") === (b?.text || "")) return 100;
  const left = features(a);
  const right = features(b);
  let shared = 0;
  for (const item of left) if (right.has(item)) shared++;
  const total = left.size + right.size - shared;
  // Bodies that differ are never rounded up to "the same".
  return total ? Math.min(99, Math.round((shared / total) * 100)) : 0;
}

/**
 * Send one recorded request as several accounts, and as nobody, and lay the
 * answers side by side. It reports facts and leaves the judgement to the reader.
 */
export async function compare({ accounts, traffic, sender }, { request, as }) {
  const record = traffic.get(request);
  if (!record) {
    throw new HubError(404, `There is no recorded request ${request}.`);
  }
  const hostname = hostnameOf(record.url);
  const connected = accounts.connected();
  const original = connected.find((item) => item.key === record.account);
  if (!original) {
    throw new HubError(
      409,
      `${request} was not recorded by an account that is still connected, so there is nothing to compare with.`,
    );
  }
  const others = as?.length
    ? as.filter((name) => name.toLowerCase() !== original.name.toLowerCase())
    : [
        ...connected
          .filter(
            (item) => item !== original && coveredBy(item.sites, hostname),
          )
          .map((item) => item.name),
        "signed out",
      ];
  // The original account goes first: its fresh answer is what the others are
  // measured against, since the recorded one may be out of date.
  const baseline = await sender.send({ request, as: original.name });
  const rows = [{ name: original.name, record: baseline }];
  for (const name of others) {
    rows.push({ name, record: await sender.send({ request, as: name }) });
  }
  return rows.map(({ name, record: answer }, index) => ({
    account: name,
    id: answer.id,
    status: answer.status,
    size: answer.responseBody?.size || 0,
    similarity: index
      ? similarity(baseline.responseBody, answer.responseBody)
      : null,
    record: answer,
  }));
}
