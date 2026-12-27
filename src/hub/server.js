import { randomUUID } from "node:crypto";
import http from "node:http";
import { VERSION } from "../config.js";
import { Accounts, JARS } from "./accounts.js";
import { compare } from "./compare.js";
import { HubError } from "./errors.js";
import { Registry } from "./registry.js";
import { Sender } from "./sender.js";
import { Traffic } from "./traffic.js";
import { Vault } from "./vault.js";
import {
  describeAccount,
  describeGuest,
  describeRecord,
  summarize,
} from "./views.js";

const MAX_BODY = 1_000_000;
const MAX_TRAFFIC_BODY = 40_000_000;
const MAX_BATCH = 200;
const REMEMBERED_BATCHES = 100;
const MAX_LIST = 200;
const PREVIEW_CHARS = 300;

async function readJson(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HubError(413, "That is too large.");
    chunks.push(chunk);
  }
  if (!size) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HubError(400, "That is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HubError(400, "Send a JSON object.");
  }
  return parsed;
}

const bearer = (request) =>
  /^Bearer (\S+)$/.exec(request.headers.authorization || "")?.[1] || "";

/**
 * The hub: a small server on this computer that the extension reports to and
 * agents ask. Browsers and agents have separate tokens and separate routes.
 */
export async function startHub(config, { log = () => {}, onStop } = {}) {
  const boot = randomUUID();
  const registry = new Registry(config.home);
  const vault = new Vault();
  const traffic = new Traffic(config.limits);
  const accounts = new Accounts({ registry, vault });
  const sender = new Sender({
    accounts,
    traffic,
    vault,
    perMinute: config.sendsPerMinute,
  });
  const batches = new Set();
  let lastUsed = Date.now();
  let port = config.port;

  const browserRoutes = {
    "PUT /browser/state": async (browser, request) => {
      const names = accounts.update(browser, await readJson(request, MAX_BODY));
      return { boot, names };
    },
    "PUT /browser/session": async (browser, request) => {
      accounts.updateSession(browser, await readJson(request, 8_000_000));
      return { boot };
    },
    "POST /browser/traffic": async (browser, request) => {
      const { batch, jar, requests } = await readJson(
        request,
        MAX_TRAFFIC_BODY,
      );
      if (!JARS.includes(jar) || !Array.isArray(requests)) {
        throw new HubError(400, "Send a jar and a list of requests.");
      }
      // The same batch can arrive twice when an answer got lost on the way.
      const seen = `${browser.id}:${String(batch).slice(0, 100)}`;
      if (batch && batches.has(seen)) return { boot, added: 0 };
      if (batch) batches.add(seen);
      if (batches.size > REMEMBERED_BATCHES) {
        batches.delete(batches.values().next().value);
      }
      let added = 0;
      for (const raw of requests.slice(0, MAX_BATCH)) {
        const record = traffic.add(raw, {
          account: Accounts.key(browser.id, jar),
        });
        if (!record) continue;
        vault.addHeaders(record.requestHeaders);
        vault.addHeaders(record.responseHeaders);
        added++;
      }
      return { boot, added };
    },
    "DELETE /browser/pair": async (browser) => {
      registry.forget(browser.id);
      accounts.removeBrowser(browser.id);
      traffic.removeWhere((record) =>
        String(record.account).startsWith(`${browser.id}:`),
      );
      return { boot };
    },
  };

  const view = { accounts, vault };
  const agentRoutes = {
    "GET /agent/status": async () => ({
      version: VERSION,
      paired: registry.browsers.length,
      accounts: accounts.all().map(describeAccount),
      guests: accounts.guests.all().map(describeGuest),
      requests: traffic.records.size,
    }),
    "POST /agent/code": async () => registry.createCode(),
    "POST /agent/list": async (request) => {
      const input = await readJson(request, MAX_BODY);
      const filter = { ...input, account: undefined };
      if (input.account) {
        filter.account =
          input.account.toLowerCase() === "signed out"
            ? null
            : accounts.named(input.account).key;
      }
      const wanted = String(input.contains || "").toLowerCase();
      const found = traffic.find(
        filter,
        wanted && ((record) => containsText(record, wanted, vault)),
      );
      const limit = Math.min(Math.max(1, input.limit || 50), MAX_LIST);
      return {
        total: found.length,
        requests: found.slice(0, limit).map((item) => summarize(item, view)),
      };
    },
    "POST /agent/get": async (request) => {
      const { id } = await readJson(request, MAX_BODY);
      const record = traffic.get(id);
      if (!record) {
        throw new HubError(404, `There is no recorded request ${id}.`);
      }
      return describeRecord(record, view);
    },
    "POST /agent/send": async (request) =>
      describeRecord(
        await sender.send(await readJson(request, 5_000_000)),
        view,
      ),
    "POST /agent/compare": async (request) => {
      const input = await readJson(request, MAX_BODY);
      const rows = await compare({ accounts, traffic, sender }, input);
      return {
        url: vault.hide(rows[0].record.url),
        method: rows[0].record.method,
        rows: rows.map(({ record, ...row }) => ({
          ...row,
          error: vault.hide(record.error),
          note: vault.hide(record.note),
          preview: previewOf(record.responseBody, vault),
        })),
      };
    },
    "POST /agent/clear": async () => {
      traffic.removeWhere(() => true);
      accounts.guests.clear();
      return {};
    },
    "POST /agent/stop": async () => {
      setTimeout(stop, 50);
      return {};
    },
  };

  async function handle(request) {
    // Only this computer, under its own name. This also stops a website that
    // points its own domain at 127.0.0.1 (DNS rebinding).
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(request.headers.host)) {
      throw new HubError(403, "Wrong host.");
    }
    // Web pages always send their origin; the extension's is its own scheme.
    const origin = request.headers.origin || "";
    const { pathname, searchParams } = new URL(request.url, "http://hub");
    const route = `${request.method} ${pathname}`;
    const fromExtension = origin.startsWith("chrome-extension://");
    if (origin && !(fromExtension && !pathname.startsWith("/agent/"))) {
      throw new HubError(403, "Not for web pages.");
    }

    if (route === "GET /health" || route === "GET /browser/hello") {
      const nonce = searchParams.get("nonce") || "";
      if (nonce.length < 16 || nonce.length > 200) {
        throw new HubError(400, "Send a nonce.");
      }
      if (route === "GET /health") {
        const proof = registry.proveToAgent(nonce);
        return { app: "twinjar", version: VERSION, boot, proof };
      }
      const proof = registry.prove(searchParams.get("id"), nonce);
      if (!proof) throw new HubError(401, "This browser is not paired.");
      return { boot, proof };
    }
    if (route === "POST /browser/pair") {
      const { code, name } = await readJson(request, MAX_BODY);
      lastUsed = Date.now();
      return { ...registry.pair(code, name), boot };
    }
    if (Object.hasOwn(browserRoutes, route)) {
      const browser = registry.browserFor(bearer(request));
      if (!browser) throw new HubError(401, "This browser is not paired.");
      lastUsed = Date.now();
      return browserRoutes[route](browser, request);
    }
    if (Object.hasOwn(agentRoutes, route)) {
      if (!registry.isAgent(bearer(request))) {
        throw new HubError(401, "Wrong agent token.");
      }
      lastUsed = Date.now();
      return agentRoutes[route](request);
    }
    throw new HubError(404, "Not found.");
  }

  const server = http.createServer(async (request, response) => {
    let status = 200;
    let answer;
    try {
      answer = await handle(request);
    } catch (error) {
      status = error instanceof HubError ? error.status : 500;
      answer = {
        error:
          error instanceof HubError ? error.message : "Something went wrong.",
      };
      // Never the request itself: it may hold a sign-in.
      if (status === 500) log(`Error: ${error.stack || error}`);
    }
    response.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(JSON.stringify(answer));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, "127.0.0.1", resolve);
  });
  port = server.address().port;
  sender.hubPort = port;

  const idle = setInterval(() => {
    if (Date.now() - lastUsed > config.idleHours * 3_600_000) stop();
  }, 60_000);
  idle.unref();

  let stopping = null;
  function stop() {
    stopping ||= new Promise((resolve) => {
      clearInterval(idle);
      server.close(() => resolve());
      server.closeAllConnections();
      onStop?.();
    });
    return stopping;
  }
  return { port, stop, registry, accounts, traffic, vault };
}

function previewOf(body, vault) {
  if (!body) return "";
  if (body.base64) return "(binary)";
  const text = vault.hide(body.text);
  if (text.length <= PREVIEW_CHARS) return text;
  return `${text.slice(0, PREVIEW_CHARS)}… (cut, get_request shows the rest)`;
}

/**
 * Text search over what the agent is allowed to see. Searching the raw text
 * would let it guess a hidden value one character at a time.
 */
function containsText(record, wanted, vault) {
  const parts = [
    record.url,
    record.requestBody?.base64 ? "" : record.requestBody?.text,
    record.responseBody?.base64 ? "" : record.responseBody?.text,
  ];
  return parts.some(
    (part) =>
      part &&
      part.toLowerCase().includes(wanted) &&
      vault.hide(part).toLowerCase().includes(wanted),
  );
}
