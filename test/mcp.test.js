import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { join } from "node:path";
import { ROOT } from "../src/config.js";
import { testHub, twoAccounts } from "./helpers.js";

async function connect(t, hub) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(ROOT, "bin", "twinjar.js"), "mcp"],
      env: {
        ...process.env,
        TWINJAR_HOME: hub.home,
        TWINJAR_PORT: String(hub.port),
      },
    }),
  );
  t.after(() => client.close());
  return async (name, input = {}) => {
    const result = await client.callTool({ name, arguments: input });
    return { text: result.content[0].text, isError: !!result.isError };
  };
}

test("an agent is guided from nothing to a paired browser", async (t) => {
  const hub = await testHub(t);
  const call = await connect(t, hub);
  assert.match((await call("status")).text, /No browser is connected/);
  const { text } = await call("connect_browser");
  const code = /Code: (\S+)/.exec(text)[1];
  const paired = await hub.call("POST", "/browser/pair", { body: { code } });
  assert.equal(paired.status, 200);
  assert.match((await call("status")).text, /shares no site yet/);
});

test("an agent can find the bug in the demo", async (t) => {
  const { hub, record, names } = await twoAccounts(t);
  const request = await record("/api/notes/101");
  const call = await connect(t, hub);
  assert.match(
    (await call("list_requests", { contains: "blue pot" })).text,
    /\/api\/notes\/101/,
  );
  const compared = await call("compare_accounts", { request });
  assert.match(
    compared.text,
    new RegExp(`${names.incognito}: 200, .*the same body as ${names.normal}`),
  );
  assert.match(compared.text, /signed out: 401/);
  const refused = await call("send_request", { request, method: "DELETE" });
  assert.ok(refused.isError);
  assert.match(refused.text, /read-only/);
});

test("an agent can be a visitor with cookies of its own", async (t) => {
  const { hub, demo } = await twoAccounts(t);
  const call = await connect(t, hub);
  const input = { url: `${demo.base}/api/me`, as: "guest" };
  const { text, isError } = await call("send_request", {
    ...input,
    cookies: { basket: "dummy", gone: null },
  });
  assert.ok(!isError, text);
  assert.match(text, /Sent as guest/);
  assert.match(text, /Cookie: basket=\[hidden\]/);
  assert.match((await call("status")).text, /guest \(no window\): 1 cookie\n/);
});

test("an agent hears that an older hub is still running", async (t) => {
  const hub = await testHub(t);
  const proxy = http.createServer(async (request, response) => {
    const answer = await fetch(hub.base + request.url).then((r) => r.json());
    response.end(JSON.stringify({ ...answer, version: "0.0.9" }));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const call = await connect(t, { ...hub, port: proxy.address().port });
  const { text, isError } = await call("status");
  assert.ok(isError);
  assert.match(text, /0\.0\.9 is still running.*twinjar stop/);
});
