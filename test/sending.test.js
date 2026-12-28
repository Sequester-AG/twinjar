import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { prepare } from "../src/hub/sender.js";
import { similarity } from "../src/hub/compare.js";
import { twoAccounts } from "./helpers.js";

test("comparing finds the note anyone can read", async (t) => {
  const { hub, record, names } = await twoAccounts(t);
  const request = await record("/api/notes/101");
  const { data } = await hub.agent("POST", "compare", { request });
  const rows = data.rows.map(({ account, status, similarity }) => ({
    account,
    status,
    similarity,
  }));
  assert.deepEqual(rows, [
    { account: names.normal, status: 200, similarity: null },
    { account: names.incognito, status: 200, similarity: 100 },
    { account: "signed out", status: 401, similarity: 0 },
  ]);
});

test("each account gets its own token", async (t) => {
  const { hub, record, names } = await twoAccounts(t);
  const request = await record("/api/me");
  const send = async (as) =>
    (await hub.agent("POST", "send", { request, as })).data;
  assert.match((await send(names.normal)).responseBody.text, /Ana/);
  assert.match((await send(names.incognito)).responseBody.text, /Ben/);
});

test("a CSRF header follows the account's own cookie", async (t) => {
  const { hub, record, ana, names } = await twoAccounts(t, { access: "full" });
  const request = await record("/api/notes", {
    method: "POST",
    headers: { "x-csrf-token": ana.csrf, "content-type": "application/json" },
    body: '{"text":"hello"}',
  });
  const { data } = await hub.agent("POST", "send", {
    request,
    as: names.incognito,
  });
  assert.equal(data.status, 201);
  assert.match(data.note, /csrf/);
});

test("read-only refuses changes, off refuses everything", async (t) => {
  const { hub, browser, record, names } = await twoAccounts(t);
  const request = await record("/api/notes/101");
  const send = (more) =>
    hub.agent("POST", "send", { request, as: names.normal, ...more });
  for (const method of ["POST", "DELETE", "put"]) {
    assert.equal((await send({ method })).status, 403, method);
  }
  await browser("PUT", "state", {
    access: "off",
    jars: [{ jar: "normal", sites: ["localhost"] }],
  });
  assert.equal((await send({})).status, 403);
});

test("sites the person didn't choose are refused, for every account", async (t) => {
  const { hub, names } = await twoAccounts(t);
  for (const as of [names.normal, "signed out"]) {
    const url = "http://127.0.0.1:1/";
    const { status } = await hub.agent("POST", "send", { url, as });
    assert.equal(status, 403, as);
  }
});

test("the hub doesn't send requests to itself", async (t) => {
  const { hub, names } = await twoAccounts(t);
  const { status, data } = await hub.agent("POST", "send", {
    url: `http://localhost:${hub.port}/agent/status`,
    as: names.normal,
  });
  assert.equal(status, 403);
  assert.match(data.error, /itself/);
});

test("redirects are returned, not followed", async (t) => {
  const { hub, names } = await twoAccounts(t);
  let visits = 0;
  const server = http.createServer((request, response) => {
    visits++;
    response.writeHead(302, { location: "http://elsewhere.example/" });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { data } = await hub.agent("POST", "send", {
    url: `http://localhost:${server.address().port}/`,
    as: names.normal,
  });
  assert.equal(data.status, 302);
  assert.equal(visits, 1);
});

test("there is a limit per minute", async (t) => {
  const { hub, demo } = await twoAccounts(t, { sendsPerMinute: 2 });
  const send = () =>
    hub.agent("POST", "send", { url: `${demo.base}/`, as: "signed out" });
  assert.deepEqual(
    [(await send()).status, (await send()).status, (await send()).status],
    [200, 200, 429],
  );
});

const base = {
  url: "https://app.example.com/a?csrf=ana-csrf-value",
  method: "POST",
  requestHeaders: [
    ["Host", "app.example.com"],
    ["If-None-Match", "x"],
    ["Cookie", "sid=ana-session-value; csrf=ana-csrf-value"],
    ["X-CSRF-Token", "ana-csrf-value"],
    ["Authorization", "Bearer ana-token"],
    ["Accept", "*/*"],
  ],
  requestBody: { text: "csrf=ana-csrf-value&id=7" },
};
const ben = {
  cookies: [
    { name: "sid", value: "ben-session-value" },
    { name: "csrf", value: "ben-csrf-value" },
  ],
  tokens: [{ name: "authorization", value: "Bearer ben-token" }],
};

test("nothing of the original account is left in the request", () => {
  const sent = prepare({ record: base, input: {}, account: ben });
  const all = JSON.stringify([sent.url, sent.headers, String(sent.body)]);
  assert.ok(!all.includes("ana-"), all);
  assert.ok(all.includes("Bearer ben-token"));
  assert.ok(!/If-None-Match|"Host"/.test(all));
  assert.equal(String(sent.body), "csrf=ben-csrf-value&id=7");
});

test("an empty body in place of the recorded one is pointed out", () => {
  const send = (input) => prepare({ record: base, input, account: ben });
  assert.match(send({ body: "" }).notes.join(), /empty body instead/);
  assert.doesNotMatch(send({}).notes.join(), /empty body/);
  assert.doesNotMatch(send({ body: "a=1" }).notes.join(), /empty body/);
});

test("signed out sends no credential headers", () => {
  const sent = prepare({ record: base, input: {}, account: null });
  assert.deepEqual(sent.headers, [["Accept", "*/*"]]);
});

test("a missing token is said, not faked", () => {
  const account = { ...ben, tokens: [] };
  const sent = prepare({ record: base, input: {}, account });
  assert.ok(!sent.headers.some(([name]) => name === "Authorization"));
  assert.match(sent.notes.join(" "), /Sent without Authorization/);
});

test("hidden placeholders and header injection are refused", () => {
  const run = (input) => () => prepare({ record: base, input, account: ben });
  assert.throws(run({ headers: { Cookie: "sid=[hidden]" } }), /placeholder/);
  assert.throws(run({ headers: { "X-A": "b\r\nX-C: d" } }), /valid header/);
  assert.throws(run({ headers: { Host: "other.example" } }), /sets Host/);
  assert.throws(run({ url: "file:///etc/passwd" }), /http/);
});

test("a sign-in left in the address is pointed out", async (t) => {
  const { hub, record, ana, names } = await twoAccounts(t);
  const bare = ana.token.replace("Bearer ", "");
  const request = await record(`/api/notes/101?access_token=${bare}`);
  const { data } = await hub.agent("POST", "send", {
    request,
    as: names.incognito,
  });
  assert.match(data.note, /may be for the original account/);
  assert.ok(!JSON.stringify(data).includes(bare));
});

test("similar bodies are never called the same", () => {
  const json = (value) => ({ text: JSON.stringify(value) });
  const list = Array.from({ length: 400 }, (_, id) => ({ [`k${id}`]: id }));
  assert.equal(similarity(json(list), json(list)), 100);
  assert.equal(similarity(json(list), json([...list, { x: 1 }])), 99);
  assert.equal(similarity(json({ a: 1 }), json({ b: 2 })), 0);
});

test("a token recorded over https is not sent over http", () => {
  const token = { host: "a.test", name: "authorization", value: "Bearer abc" };
  const account = { cookies: [], tokens: [token] };
  const names = (record, url) => {
    const input = url ? { url } : {};
    const { headers } = prepare({ record, input, account });
    return headers.map(([name]) => name.toLowerCase());
  };
  const record = (url) => ({
    url,
    requestHeaders: [["Authorization", "Bearer x"]],
  });
  const has = (...args) => names(...args).includes("authorization");
  assert.ok(has(record("https://a.test/")));
  assert.ok(!has(record("https://a.test/"), "http://a.test/"));
  assert.ok(!has(undefined, "HTTP://a.test/"));
  assert.ok(has(record("http://a.test/")), "the site itself does this");
  assert.ok(has(undefined, "http://localhost:3000/"));
});
