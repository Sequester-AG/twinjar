import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { HubClient } from "../src/client.js";
import { testHub, twoAccounts } from "./helpers.js";

test("a code pairs one browser, once", async (t) => {
  const hub = await testHub(t);
  const { data } = await hub.agent("POST", "code");
  assert.match(data.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const typed = data.code.toLowerCase().replace("-", " ");
  const pair = () =>
    hub.call("POST", "/browser/pair", { body: { code: typed } });
  assert.equal((await pair()).status, 200);
  assert.equal((await pair()).status, 400);
});

test("a code stops working after five wrong tries", async (t) => {
  const hub = await testHub(t);
  const { data } = await hub.agent("POST", "code");
  for (let i = 0; i < 5; i++) {
    const body = { code: "AAAA-AAAA" };
    assert.equal(
      (await hub.call("POST", "/browser/pair", { body })).status,
      400,
    );
  }
  const body = { code: data.code };
  assert.equal((await hub.call("POST", "/browser/pair", { body })).status, 400);
});

test("web pages, other hosts and wrong tokens are refused", async (t) => {
  const hub = await testHub(t);
  const browser = await hub.pair();
  const origin = { origin: "https://evil.example" };
  for (const path of ["/health", "/agent/status", "/browser/state"]) {
    const { status } = await hub.call("GET", path, { headers: origin });
    assert.equal(status, 403, path);
  }
  const extension = { origin: "chrome-extension://abc" };
  const asExtension = await hub.call("GET", "/agent/status", {
    token: hub.agentToken,
    headers: extension,
  });
  assert.equal(asExtension.status, 403, "an extension is not an agent");
  const swapped = await hub.call("GET", "/agent/status", {
    token: browser.token,
  });
  assert.equal(swapped.status, 401, "a browser token is not an agent token");

  const rebound = await new Promise((resolve, reject) => {
    http
      .get(
        { port: hub.port, path: "/health", headers: { host: "evil.example" } },
        (response) => resolve(response.statusCode),
      )
      .on("error", reject);
  });
  assert.equal(rebound, 403, "DNS rebinding");
});

test("the hub proves it is the one the browser paired with", async (t) => {
  const hub = await testHub(t);
  const { id, token } = await hub.pair();
  const nonce = "n".repeat(32);
  const { data } = await hub.call(
    "GET",
    `/browser/hello?id=${id}&nonce=${nonce}`,
  );
  const key = createHash("sha256").update(token).digest("hex");
  const expected = createHmac("sha256", key).update(nonce).digest("hex");
  assert.equal(data.proof, expected);
});

test("the command line only talks to a hub of the same home", async (t) => {
  const hub = await testHub(t);
  const other = await testHub(t);
  const client = (home) => new HubClient({ home, port: hub.port });
  assert.equal((await client(hub.home).health()).app, "twinjar");
  await assert.rejects(client(other.home).ensure(), /another program/);

  // Something that only says it is Twinjar gets neither token nor code.
  const seen = [];
  const impostor = http.createServer((request, response) => {
    seen.push(`${request.url} ${request.headers.authorization}`);
    response.end('{"app":"twinjar","proof":"made up"}');
  });
  await new Promise((resolve) => impostor.listen(0, "127.0.0.1", resolve));
  t.after(() => impostor.close());
  const { port } = impostor.address();
  const fooled = new HubClient({ home: hub.home, port });
  await assert.rejects(fooled.ensure(), /another program/);
  assert.equal(seen.length, 1);
  assert.ok(!seen[0].includes(hub.agentToken));
});

test("nothing recorded or signed in is written to disk", async (t) => {
  const { hub, ana, record, browser } = await twoAccounts(t);
  await record("/api/notes/101");
  for (const name of readdirSync(hub.home)) {
    const file = join(hub.home, name);
    const text = readFileSync(file, "utf8");
    assert.equal(statSync(file).mode & 0o077, 0, `${name} is private`);
    for (const secret of [ana.csrf, ana.token, browser.token, "blue pot"]) {
      assert.ok(!text.includes(secret), `${name} holds a secret`);
    }
  }
});

test("accounts get unique names and keep the ones people give", async (t) => {
  const hub = await testHub(t);
  const [one, two] = [await hub.pair(), await hub.pair()];
  const state = (jars) => ({ access: "read", jars });
  const jar = (name, more) => ({ jar: name, sites: ["example.com"], ...more });
  const first = await one(
    "PUT",
    "state",
    state([jar("normal"), jar("incognito", { name: "Admin" })]),
  );
  assert.deepEqual(first.data.names, {
    normal: "Account A",
    incognito: "Admin",
  });
  const second = await two(
    "PUT",
    "state",
    state([jar("normal"), jar("incognito", { name: "admin" })]),
  );
  assert.deepEqual(second.data.names, {
    normal: "Account B",
    incognito: "admin 2",
  });
});

test("cookies and tokens outside the chosen sites are not kept", async (t) => {
  const hub = await testHub(t);
  const browser = await hub.pair();
  await browser("PUT", "state", {
    access: "read",
    jars: [{ jar: "normal", sites: ["example.com"] }],
  });
  const cookie = (domain) => ({ name: "a", value: "b", domain, path: "/" });
  await browser("PUT", "session", {
    jar: "normal",
    cookies: [
      ".example.com",
      "api.example.com",
      "notexample.com",
      "other.org",
    ].map(cookie),
    tokens: ["api.example.com", "other.org"].map((host) => ({
      host,
      name: "Authorization",
      value: "Bearer 1234567890",
    })),
  });
  const { data } = await hub.agent("GET", "status");
  assert.equal(data.accounts[0].cookies, 2);
  assert.deepEqual(data.accounts[0].tokens, [
    { host: "api.example.com", name: "authorization" },
  ]);
});

test("closing incognito signs that account off", async (t) => {
  const { hub, browser, names } = await twoAccounts(t);
  await browser("PUT", "state", {
    access: "read",
    jars: [{ jar: "normal", sites: ["localhost"] }],
  });
  const { data } = await hub.agent("GET", "status");
  const ben = data.accounts.find((item) => item.name === names.incognito);
  assert.equal(ben.connected, false);
  assert.equal(ben.cookies, 0);
});

test("unpairing forgets the browser's accounts and traffic", async (t) => {
  const { hub, browser, record } = await twoAccounts(t);
  await record("/api/notes/101");
  assert.equal((await browser("DELETE", "pair")).status, 200);
  const { data } = await hub.agent("GET", "status");
  assert.deepEqual(
    [data.paired, data.accounts.length, data.requests],
    [0, 0, 0],
  );
  assert.equal((await browser("PUT", "state", {})).status, 401);
});

test("a batch sent twice is stored once", async (t) => {
  const { hub, browser } = await twoAccounts(t);
  const batch = {
    batch: "same",
    jar: "normal",
    requests: [{ url: "http://localhost/x" }, { url: "chrome://settings" }],
  };
  await browser("POST", "traffic", batch);
  await browser("POST", "traffic", batch);
  const { data } = await hub.agent("GET", "status");
  assert.equal(data.requests, 1);
});
