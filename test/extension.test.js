import assert from "node:assert/strict";
import { test } from "node:test";
import { DebuggerLog } from "../extension/lib/debugger-log.js";
import { Hub, expectedProof } from "../extension/lib/hub.js";
import { Sync } from "../extension/lib/sync.js";
import {
  coveredBy,
  hostnameOf,
  isSiteName,
  permissionsFor,
  suggestSite,
} from "../extension/shared/sites.js";
import { isCredentialHeader } from "../extension/shared/credentials.js";
import { testHub } from "./helpers.js";

test("a site covers its subdomains and nothing that looks like it", () => {
  const covers = (site, host) => coveredBy([site], host);
  assert.ok(covers("example.com", "example.com"));
  assert.ok(covers("example.com", "a.b.example.com"));
  assert.ok(!covers("example.com", "notexample.com"));
  assert.ok(!covers("example.com", "example.com.evil.test"));
  assert.ok(!covers("localhost", "a.localhost"));
  assert.ok(!covers("0.0.1", "127.0.0.1"));
});

test("the suggested site is the registrable domain", () => {
  const cases = {
    "app.example.com": "example.com",
    "a.b.example.co.uk": "example.co.uk",
    "ana.github.io": "ana.github.io",
    "x.ana.github.io": "ana.github.io",
    "bmw.de": "bmw.de",
    localhost: "localhost",
    "192.168.1.10": "192.168.1.10",
  };
  for (const [host, site] of Object.entries(cases)) {
    assert.equal(suggestSite(host), site);
    assert.ok(isSiteName(site), site);
  }
  for (const bad of ["co.uk", "github.io", "*", "a b", "", "https://x.com"]) {
    assert.ok(!isSiteName(bad), bad);
  }
  assert.deepEqual(permissionsFor("example.com"), ["*://*.example.com/*"]);
  assert.deepEqual(permissionsFor("127.0.0.1"), ["*://127.0.0.1/*"]);
  assert.equal(hostnameOf("chrome://settings"), "");
});

test("credential headers are recognised", () => {
  const yes = ["Cookie", "authorization", "X-CSRF-Token", "x-api-key"];
  const more = ["X-Auth", "X-XSRF-TOKEN", "x-amz-security-token"];
  const no = ["accept", "www-authenticate", "sec-websocket-key", "author"];
  for (const name of [...yes, ...more]) assert.ok(isCredentialHeader(name));
  for (const name of no) assert.ok(!isCredentialHeader(name), name);
});

function debuggerLog(options = {}) {
  const requests = [];
  const others = [];
  const log = new DebuggerLog({
    wants: (url) => coveredBy(["a.test"], hostnameOf(url)),
    readBody: async () => ({ body: "hello", base64Encoded: false }),
    readPostData: async () => ({ postData: "late body" }),
    onRequest: (request) => requests.push(request),
    onOther: (hostname) => others.push(hostname),
    ...options,
  });
  const say = (method, params) => log.handle(`Network.${method}`, params, "");
  return { log, say, requests, others };
}
const request = (url, more = {}) => ({
  requestId: "1",
  type: "Document",
  wallTime: 1000,
  timestamp: 1,
  request: { url, method: "GET", headers: { Accept: "*/*" } },
  ...more,
});
const response = { status: 200, mimeType: "text/plain", headers: {} };
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test("each redirect keeps its own cookies, whatever the order", async () => {
  const { say, requests } = debuggerLog();
  const redirect = { status: 302, headers: { location: "/b" } };
  say("requestWillBeSentExtraInfo", {
    requestId: "1",
    headers: { Cookie: "n=1" },
  });
  say("requestWillBeSent", request("https://a.test/a"));
  say("responseReceivedExtraInfo", {
    requestId: "1",
    headers: { "Set-Cookie": "x=1\ny=2", Location: "/b" },
  });
  say(
    "requestWillBeSent",
    request("https://a.test/b", {
      redirectResponse: redirect,
      redirectHasExtraInfo: true,
    }),
  );
  say("responseReceived", { requestId: "1", response, hasExtraInfo: true });
  say("loadingFinished", { requestId: "1", timestamp: 2 });
  // The second hop's real headers come after the end.
  await settle(50);
  assert.equal(requests.length, 0, "it waits for them");
  say("requestWillBeSentExtraInfo", {
    requestId: "1",
    headers: { Cookie: "n=2" },
  });
  say("responseReceivedExtraInfo", { requestId: "1", headers: { Via: "z" } });
  await settle(80);
  assert.deepEqual(
    requests.map((item) => [item.url, item.status, item.requestHeaders]),
    [
      ["https://a.test/a", 302, [["Cookie", "n=1"]]],
      ["https://a.test/b", 200, [["Cookie", "n=2"]]],
    ],
  );
  assert.deepEqual(requests[0].responseHeaders.slice(0, 2), [
    ["Set-Cookie", "x=1"],
    ["Set-Cookie", "y=2"],
  ]);
  assert.equal(requests[1].responseBody.text, "hello");
});

test("sites that were not chosen are only named, and only if signed in", async () => {
  let reads = 0;
  const { say, requests, others } = debuggerLog({
    readBody: async () => reads++,
  });
  for (const [id, url, headers] of [
    ["1", "https://api.b.test/x", { Authorization: "Bearer 1" }],
    ["2", "https://cdn.c.test/y", { Accept: "*/*" }],
  ]) {
    const item = request(url);
    say("requestWillBeSent", { ...item, requestId: id });
    say("requestWillBeSentExtraInfo", { requestId: id, headers });
    say("responseReceived", { requestId: id, response });
    say("loadingFinished", { requestId: id, timestamp: 2 });
  }
  await settle(20);
  assert.deepEqual(requests, []);
  assert.deepEqual(others, ["api.b.test"]);
  assert.equal(reads, 0, "their bodies are never read");
});

test("a large upload's body is fetched, a pending answer is kept on stop", async () => {
  const { log, say, requests } = debuggerLog();
  const item = request("https://a.test/up");
  item.request = { ...item.request, method: "POST", hasPostData: true };
  say("requestWillBeSent", item);
  say("requestWillBeSentExtraInfo", { requestId: "1", headers: {} });
  say("responseReceived", { requestId: "1", response });
  await log.close();
  assert.equal(requests[0].requestBody.text, "late body");
  assert.match(requests[0].note, /Still loading/);
});

test("the extension only trusts the hub it paired with", async (t) => {
  const hub = await testHub(t);
  const { data } = await hub.agent("POST", "code");
  const link = await Hub.pair(hub.port, data.code, "Chrome");
  assert.ok(await new Hub(link).verify());

  const calls = [];
  const impostor = new Hub(link, {
    fetch: async (url) => {
      calls.push(url);
      return Response.json({ boot: "x", proof: "made up" });
    },
  });
  await assert.rejects(
    impostor.call("PUT", "/browser/session", { cookies: ["secret"] }),
    { kind: "stranger" },
  );
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes(link.token), "the token was not sent");
  assert.equal((await expectedProof("a", "b")).length, 64);
});

test("a batch whose answer got lost is sent again as the same batch", async () => {
  const sent = [];
  let fail = true;
  const sync = new Sync({
    hub: {
      verify: async () => "boot",
      call: async (method, path, body) => {
        if (path !== "/browser/traffic") return { names: {} };
        sent.push([body.batch, body.requests.length]);
        if (fail) throw new Error("lost");
        return {};
      },
    },
    readState: async () => ({ access: "read", jars: [] }),
    readSession: async () => ({}),
    onResult: () => {},
  });
  sync.addRequest("normal", { n: 1 });
  await sync.now();
  fail = false;
  sync.addRequest("normal", { n: 2 });
  await sync.now();
  sync.stop();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], sent[1]);
  assert.notEqual(sent[1][0], sent[2][0]);
});
