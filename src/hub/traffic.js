import { hostnameOf, siteCovers } from "../../extension/shared/sites.js";

const MAX_RECORDS = 5000;
const MAX_BYTES = 200_000_000;
const MAX_HEADERS = 200;
const MAX_HEADER_CHARS = 32_000;
const MAX_BODY_CHARS = 1_400_000;

const text = (value, max) =>
  typeof value === "string" ? value.slice(0, max) : "";

/** "401, 403" as ["401", "403"], or null when nothing is asked for. */
const choices = (value) => {
  const list = String(value ?? "")
    .toLowerCase()
    .split(/[\s,|]+/)
    .filter(Boolean);
  return list.length ? list : null;
};

function headerList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (pair) =>
        Array.isArray(pair) &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string",
    )
    .slice(0, MAX_HEADERS)
    .map(([name, content]) => [
      name.slice(0, 200),
      content.slice(0, MAX_HEADER_CHARS),
    ]);
}

function body(value) {
  if (!value || typeof value.text !== "string") return null;
  const cut = value.cut || value.text.length > MAX_BODY_CHARS;
  return {
    text: value.text.slice(0, MAX_BODY_CHARS),
    size: Number(value.size) || value.text.length,
    ...(value.base64 ? { base64: true } : {}),
    ...(cut ? { cut: true } : {}),
  };
}

/** Recorded and sent requests, newest last, in memory only. */
export class Traffic {
  constructor({ maxRecords = MAX_RECORDS, maxBytes = MAX_BYTES } = {}) {
    this.maxRecords = maxRecords;
    this.maxBytes = maxBytes;
    this.records = new Map();
    this.bytes = 0;
    this.count = 0;
  }

  /** Returns the stored record, or null when it isn't an http(s) request. */
  add(raw, { account = null, source = "browser" } = {}) {
    const url = text(raw?.url, 16_000);
    if (!hostnameOf(url)) return null;
    const record = {
      id: `r${++this.count}`,
      account,
      source,
      time: Number(raw.time) || Date.now(),
      duration: Math.max(0, Number(raw.duration) || 0),
      type: text(raw.type, 40),
      method: (text(raw.method, 20) || "GET").toUpperCase(),
      url,
      requestHeaders: headerList(raw.requestHeaders),
      requestBody: body(raw.requestBody),
      status: Number(raw.status) || 0,
      statusText: text(raw.statusText, 200),
      responseHeaders: headerList(raw.responseHeaders),
      responseBody: body(raw.responseBody),
      mimeType: text(raw.mimeType, 200),
      error: text(raw.error, 300),
      note: text(raw.note, 300),
      basedOn: text(raw.basedOn, 20),
    };
    record.bytes =
      url.length +
      (record.requestBody?.text.length || 0) +
      (record.responseBody?.text.length || 0) +
      1000;
    this.records.set(record.id, record);
    this.bytes += record.bytes;
    this.#trim();
    return record;
  }

  #trim() {
    for (const [id, record] of this.records) {
      if (this.records.size <= this.maxRecords && this.bytes <= this.maxBytes) {
        return;
      }
      this.records.delete(id);
      this.bytes -= record.bytes;
    }
  }

  get(id) {
    return this.records.get(String(id || "").trim()) || null;
  }

  removeWhere(test) {
    for (const [id, record] of this.records) {
      if (!test(record)) continue;
      this.records.delete(id);
      this.bytes -= record.bytes;
    }
  }

  /** Newest first. */
  find({ account, site, before, ...filter }) {
    const out = [];
    const methods = choices(filter.method);
    const types = choices(filter.type);
    const statuses = choices(filter.status)?.map((s) => s.replace(/x+$/, ""));
    const beforeNumber = before ? Number(String(before).slice(1)) : Infinity;
    for (const record of [...this.records.values()].reverse()) {
      if (Number(record.id.slice(1)) >= beforeNumber) continue;
      if (account !== undefined && record.account !== account) continue;
      if (site && !siteCovers(site, hostnameOf(record.url))) continue;
      if (methods && !methods.includes(record.method.toLowerCase())) continue;
      if (types && !types.includes(record.type.toLowerCase())) continue;
      const answer = String(record.status);
      if (statuses && !statuses.some((s) => answer.startsWith(s))) continue;
      out.push(record);
    }
    return out;
  }
}
