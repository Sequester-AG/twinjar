import assert from "node:assert/strict";
import { test } from "node:test";
import { Search, decode } from "../src/hub/search.js";
import { Traffic } from "../src/hub/traffic.js";
import { Vault } from "../src/hub/vault.js";
import { formatList } from "../src/mcp/format.js";
import { twoAccounts } from "./helpers.js";

function recorded(limits, ...requests) {
  const vault = new Vault();
  const traffic = new Traffic();
  const add = (request) => {
    const record = traffic.add({
      url: "https://shop.example/",
      status: 200,
      ...request,
      ...(typeof request.body === "string" && {
        responseBody: { text: request.body },
      }),
    });
    vault.addHeaders(record.requestHeaders);
    vault.addHeaders(record.responseHeaders);
    return record;
  };
  requests.forEach(add);
  const search = new Search(vault, limits);
  const run = (input, filter = {}) => search.run(traffic.find(filter), input);
  const ids = async (input, filter) =>
    (await run(input, filter)).matches.map(({ record }) => record.id);
  return { vault, traffic, add, run, ids };
}

test("each result shows the text around what was found", async () => {
  const { run } = recorded(
    {},
    { body: `${"a ".repeat(100)}"owner":\n  "Ana Lopez"${" b".repeat(100)}` },
    { url: "https://shop.example/ana%20lopez", body: "nothing" },
    { url: "https://shop.example/ana-lopez", body: "nothing" },
  );
  const { matches } = await run({ contains: "ana lopez" });
  assert.deepEqual(
    matches.map(({ record }) => record.id),
    ["r2", "r1"],
  );
  assert.equal(matches[0].excerpts[0].text, "https://shop.example/ana lopez");
  const [{ place, text }] = matches[1].excerpts;
  assert.equal(place, "response body");
  assert.match(text, /^…a.* "owner": "Ana Lopez" b.*…$/);
  assert.ok(text.length < 150);
  // The list has the address already.
  const plain = await run({ contains: "ana-lopez" });
  assert.deepEqual(plain.matches[0].excerpts, []);
});

test("text is found however it is written", async () => {
  const { ids } = recorded(
    {},
    { url: "https://shop.example/?user=ana%40example.test" },
    { body: '{"user":"ana\\u0040example.test"}' },
    { body: "<b>ana&#64;example.test</b>" },
    { body: "ANA@EXAMPLE.TEST" },
    { body: "ben@example.test 100% \\u00zz &#x; &nope;" },
  );
  assert.deepEqual(await ids({ contains: "ana@example.test" }), [
    "r4",
    "r3",
    "r2",
    "r1",
  ]);
  assert.equal(decode('a\\/b \\"c\\" %zz &amp;'), 'a/b "c" %zz &');
});

test("a pattern finds what plain text can't", async () => {
  const { ids } = recorded(
    {},
    { body: '{"invoice":"inv_4711"}' },
    { body: '{"invoice":"inv_new"}' },
    { body: '{"order":"ord_4711"}' },
  );
  assert.deepEqual(await ids({ pattern: "inv_[0-9]+" }), ["r1"]);
  assert.deepEqual(await ids({ pattern: "(?i)INV_\\w+" }), ["r2", "r1"]);
  assert.deepEqual(await ids({ contains: "4711", pattern: "ord" }), ["r3"]);
  // Plain text is never read as a pattern.
  assert.deepEqual(await ids({ contains: "inv_[0-9]+" }), []);
});

test("a search can be kept to one place", async () => {
  const { ids, run } = recorded(
    {},
    { url: "https://shop.example/a?id=77", body: "x" },
    { requestBody: { text: "id=77" }, body: "x" },
    { body: "id=77" },
    {
      requestHeaders: [
        ["Accept", "text/html"],
        ["X-Test", "id=77"],
        ["Host", "shop.example"],
      ],
      body: "x",
    },
    { responseHeaders: [["Location", "/id=77"]], body: "x" },
  );
  const at = (...places) => ids({ contains: "id=77", in: places });
  assert.deepEqual(await ids({ contains: "id=77" }), ["r3", "r2", "r1"]);
  assert.deepEqual(await at("address"), ["r1"]);
  assert.deepEqual(await at("request body"), ["r2"]);
  assert.deepEqual(await at("response body"), ["r3"]);
  assert.deepEqual(await at("headers"), ["r5", "r4"]);
  assert.deepEqual(await at("address", "headers"), ["r5", "r4", "r1"]);
  assert.deepEqual(await ids({ pattern: "^location:", in: ["headers"] }), [
    "r5",
  ]);
  await assert.rejects(run({ contains: "x", in: ["cookies"] }), /Search in:/);
  const line = async (contains) =>
    (await run({ contains, in: ["headers"] })).matches[0].excerpts[0].text;
  assert.match(await line("location"), /^…?Location: \/id=77…?$/);
  assert.match(await line("X-Test"), /^…?X-Test: id=77…?$/);
});

test("filters take several values", () => {
  const { traffic } = recorded(
    {},
    { status: 200, type: "fetch", method: "GET" },
    { status: 401, type: "xhr", method: "POST" },
    { status: 403, type: "script", method: "PUT" },
    { status: 500, type: "document", method: "GET" },
  );
  const ids = (filter) => traffic.find(filter).map((record) => record.id);
  assert.deepEqual(ids({ status: "401, 403" }), ["r3", "r2"]);
  assert.deepEqual(ids({ status: "4xx" }), ["r3", "r2"]);
  assert.deepEqual(ids({ status: "4,500" }), ["r4", "r3", "r2"]);
  assert.deepEqual(ids({ type: "Fetch, XHR" }), ["r2", "r1"]);
  assert.deepEqual(ids({ method: "post put" }), ["r3", "r2"]);
  assert.deepEqual(ids({ method: "", type: undefined }).length, 4);
});

test("no search reveals a sign-in, wherever it is", async () => {
  const secret = "q7Zk-session-value-91x";
  const { ids, run } = recorded(
    {},
    {
      url: `https://shop.example/?go=${encodeURIComponent(`/a?s=${secret}`)}`,
      requestHeaders: [
        ["Cookie", `sid=${secret}`],
        ["Authorization", "Bearer tok-88-abcdefgh"],
      ],
      responseHeaders: [["Set-Cookie", `sid=${secret}; HttpOnly`]],
      requestBody: { text: `s=${secret}` },
      body: `{"a":"${secret}","b":"q7Zk\\u002dsession\\u002dvalue\\u002d91x"}`,
    },
  );
  const everywhere = ["address", "request body", "response body", "headers"];
  for (const guess of [secret, secret.slice(0, 5), "tok-88", "value-91x"]) {
    for (const key of ["contains", "pattern"]) {
      const found = await ids({ [key]: guess, in: everywhere });
      assert.deepEqual(found, [], `${key} ${guess}`);
    }
  }
  assert.deepEqual(await ids({ pattern: "sid=q", in: everywhere }), []);
  // That a header was there is no secret, and useful to look for.
  const { matches } = await run({ contains: "authorization", in: everywhere });
  assert.equal(matches[0].excerpts[0].place, "headers");
  const shown = JSON.stringify(matches[0].excerpts);
  assert.ok(!shown.includes("q7Zk") && !shown.includes("tok-88"), shown);
});

test("a value that turns out to be a sign-in later is hidden from then on", async () => {
  const { vault, ids } = recorded(
    {},
    { body: "code: late-secret-123" },
    { body: "something else" },
  );
  assert.deepEqual(await ids({ contains: "late-secret" }), ["r1"]);
  vault.addCookie({ name: "sid", value: "late-secret-123", httpOnly: true });
  assert.deepEqual(await ids({ contains: "late-secret" }), []);
  assert.deepEqual(await ids({ contains: "code: [hidden cookie" }), ["r1"]);
  assert.deepEqual(await ids({ contains: "something" }), ["r2"]);
});

test("a pattern that would run forever is stopped", async () => {
  const { run, ids } = recorded(
    { patternMs: 200 },
    { body: `${"a".repeat(60)}!` },
  );
  await assert.rejects(run({ pattern: "(a+)+$" }), /takes too long/);
  assert.deepEqual(await ids({ contains: "aaa" }), ["r1"]);
  await assert.rejects(run({ pattern: "a(" }), /can't be used/);
  await assert.rejects(run({ pattern: "a".repeat(2000) }), /at most 1000/);
});

test("a search that runs out of time says how far it came", async () => {
  const body = "needle ".repeat(180_000);
  const { run } = recorded(
    { searchMs: -1 },
    ...Array.from({ length: 6 }, () => ({ body })),
  );
  const { matches, stopped } = await run({ contains: "needle" });
  assert.equal(stopped, "r5");
  assert.equal(matches.length, 2);
  const text = formatList(
    { total: 0, requests: [], stopped },
    { contains: "x" },
  );
  assert.match(text, /Only searched back to r5.*before: "r5"/);
});

test("the list leads the agent to the place in a long body", async (t) => {
  const { hub, browser } = await twoAccounts(t);
  const text = `${"filler ".repeat(3000)}"owner":"ana@example.test"`;
  await browser("POST", "traffic", {
    batch: "long",
    jar: "normal",
    requests: [
      { url: "http://localhost/long", responseBody: { text }, status: 200 },
    ],
  });
  const input = { contains: "ana@example.test" };
  const { data } = await hub.agent("POST", "list", input);
  const shown = formatList(data, input);
  const [, offset] = /in response body \(body_offset: (\d+)\): /.exec(shown);
  assert.match(text.slice(Number(offset), Number(offset) + 200), /ana@example/);
  assert.match(shown, /: ….*filler "owner":"ana@example\.test"/);
  const none = await hub.agent("POST", "list", { contains: "nowhere" });
  assert.match(
    formatList(none.data, { contains: "nowhere" }),
    /Headers were not searched/,
  );
});
