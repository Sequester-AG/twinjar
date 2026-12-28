import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { ROOT } from "../src/config.js";
import { testHub, twoAccounts } from "./helpers.js";

/** Speaks the protocol by hand, as an agent built without our library would. */
async function plainAgent(t, hub, protocolVersion = "2024-11-05") {
  const child = spawn(
    process.execPath,
    [join(ROOT, "bin", "twinjar.js"), "mcp"],
    {
      env: {
        ...process.env,
        TWINJAR_HOME: hub.home,
        TWINJAR_PORT: String(hub.port),
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  t.after(() => child.kill());
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  const write = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let last = 0;
  const ask = async (method, params) => {
    const id = ++last;
    const answer = new Promise((resolve) => waiting.set(id, resolve));
    write({ id, method, params });
    const { result, error } = await answer;
    if (error) throw new Error(error.message);
    return result;
  };
  const hello = await ask("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "some-agent", version: "1" },
  });
  write({ method: "notifications/initialized" });
  const call = async (name, input) => {
    const result = await ask("tools/call", { name, arguments: input });
    return { text: result.content[0].text, isError: !!result.isError };
  };
  return { hello, ask, call };
}

const keysIn = (value) =>
  value && typeof value === "object"
    ? Object.entries(value).flatMap(([key, item]) => [key, ...keysIn(item)])
    : [];

test("agents on every version of the protocol can connect", async (t) => {
  const hub = await testHub(t);
  const versions = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
  await Promise.all(
    versions.map(async (version) => {
      const { hello, ask, call } = await plainAgent(t, hub, version);
      assert.equal(hello.protocolVersion, version);
      assert.equal((await ask("tools/list")).tools.length, 6);
      assert.match((await call("status")).text, /No browser is connected/);
    }),
  );
});

test("the tools are described in words every model accepts", async (t) => {
  const hub = await testHub(t);
  const { ask } = await plainAgent(t, hub);
  const { tools } = await ask("tools/list");
  for (const { name, description, inputSchema } of tools) {
    assert.ok(description, name);
    assert.equal(inputSchema.type, "object", name);
    const keys = keysIn(inputSchema);
    for (const key of [
      "$schema",
      "additionalProperties",
      "propertyNames",
      "anyOf",
      "oneOf",
      "exclusiveMinimum",
    ]) {
      assert.ok(!keys.includes(key), `${name} uses ${key}`);
    }
    for (const [field, { type }] of Object.entries(inputSchema.properties)) {
      assert.equal(typeof type, "string", `${name}.${field}`);
    }
  }
  const send = tools.find((tool) => tool.name === "send_request");
  assert.match(send.inputSchema.properties.cookies.description, /"basket"/);
});

test("a model that fills in every field gets the same answer", async (t) => {
  const { hub, record, names } = await twoAccounts(t);
  const request = await record("/api/notes/101");
  const { call } = await plainAgent(t, hub);
  const empty = { method: null, site: "", type: " ", before: null };
  const list = await call("list_requests", {
    ...empty,
    account: "",
    status: 200,
    contains: "blue pot",
    limit: "20",
  });
  assert.ok(!list.isError, list.text);
  assert.match(list.text, /\/api\/notes\/101/);

  const got = await call("get_request", {
    id: request,
    body_offset: null,
    body_limit: "100",
  });
  assert.ok(!got.isError, got.text);

  const sent = await call("send_request", {
    request,
    as: names.incognito,
    method: "",
    url: "",
    headers: '{"X-Test": "one"}',
    cookies: {},
    body: null,
  });
  assert.ok(!sent.isError, sent.text);
  assert.match(sent.text, new RegExp(`Sent as ${names.incognito}`));
  assert.match(sent.text, /X-Test: one/);
});

test("a blank name never compares an account with itself", async (t) => {
  const { hub, record, names } = await twoAccounts(t);
  const request = await record("/api/notes/101");
  const { call } = await plainAgent(t, hub);
  for (const as of ["", null, [], [""], "[]"]) {
    const { text } = await call("compare_accounts", { request, as });
    assert.match(text, new RegExp(`${names.incognito}: 200`));
    assert.match(text, /signed out: 401/);
    assert.equal(text.match(/^r\d+ {2}/gm).length, 3, JSON.stringify(as));
  }
  for (const as of ["signed out", '["signed out"]', ["signed out", ""]]) {
    const { text } = await call("compare_accounts", { request, as });
    assert.match(text, /signed out: 401/);
    assert.equal(text.match(/^r\d+ {2}/gm).length, 2, JSON.stringify(as));
  }
});

test("null and empty text keep their meaning inside cookies", async (t) => {
  const { hub, demo } = await twoAccounts(t);
  const { call } = await plainAgent(t, hub);
  const { text, isError } = await call("send_request", {
    url: `${demo.base}/api/me`,
    as: "guest",
    cookies: '{"basket": "dummy", "empty": "", "gone": null}',
  });
  assert.ok(!isError, text);
  assert.match(text, /Cookie: basket=\[hidden\]; empty=/);
  assert.doesNotMatch(text, /gone/);
});

test("a body is sent as text, however it arrives", async (t) => {
  const { hub, demo } = await twoAccounts(t, { access: "full" });
  const { call } = await plainAgent(t, hub);
  const input = { url: `${demo.base}/api/notes`, as: "guest", method: "POST" };
  for (const body of [{ a: 1 }, '{"a":1}']) {
    const { text, isError } = await call("send_request", { ...input, body });
    assert.ok(!isError, text);
    assert.match(text, /\{"a":1\}/);
  }
});

test("a value that can't be right is still refused", async (t) => {
  const hub = await testHub(t);
  const { call } = await plainAgent(t, hub);
  for (const [name, input] of [
    ["get_request", {}],
    ["get_request", { id: "" }],
    ["get_request", { id: "12; rm" }],
    ["list_requests", { limit: "many" }],
    ["list_requests", { limit: 5000 }],
    ["send_request", { url: "http://localhost/", headers: "Accept: a" }],
  ]) {
    const { text, isError } = await call(name, input);
    assert.ok(isError, `${name} ${JSON.stringify(input)}: ${text}`);
  }
});

test("a search works in the words a model would use", async (t) => {
  const { hub, record } = await twoAccounts(t);
  await record("/api/notes/101");
  const { call } = await plainAgent(t, hub);
  for (const [input, expected] of [
    [{ contains: "blue pot", in: "response body" }, /in response body: .*pot/],
    [{ pattern: "blue\\s+pot", in: '["response body"]' }, /notes\/101/],
    [{ contains: "blue pot", in: ["request body"] }, /No requests match\.$/],
    [{ contains: "blue pot", in: [], status: "2xx, 304" }, /notes\/101/],
    [{ contains: "authorization" }, /use in: \["headers"\]/],
    [{ contains: "authorization", in: "headers" }, /Authorization: \[hidden/i],
  ]) {
    const { text, isError } = await call("list_requests", input);
    assert.ok(!isError, text);
    assert.match(text, expected);
  }
  for (const input of [
    { contains: "x", in: "cookies" },
    { pattern: "(" },
    { status: "bad" },
  ]) {
    assert.ok((await call("list_requests", input)).isError);
  }
});
