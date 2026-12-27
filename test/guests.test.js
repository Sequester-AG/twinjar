import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { isOlder } from "../src/client.js";
import { parseSetCookie } from "../src/hub/cookies.js";
import { prepare } from "../src/hub/sender.js";
import { twoAccounts } from "./helpers.js";

/** A shop that gives visitors a basket cookie and shows what they sent. */
async function shop(t) {
  let visitors = 0;
  const server = http.createServer((request, response) => {
    const cookie = request.headers.cookie || "";
    if (!cookie.includes("basket=")) {
      const basket = `basket-number-${++visitors}-secret`;
      response.setHeader("set-cookie", `basket=${basket}; Path=/; HttpOnly`);
    }
    if (request.url === "/leave") {
      response.setHeader("set-cookie", "basket=; Path=/; Max-Age=0");
    }
    response.end(JSON.stringify({ sent: cookie, method: request.method }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://localhost:${server.address().port}`;
  return { url, visitors: () => visitors };
}

async function setup(t, options) {
  const all = await twoAccounts(t, options);
  const { url, visitors } = await shop(t);
  const send = async (as, more = {}) => {
    const { status, data } = await all.hub.agent("POST", "send", {
      url,
      as,
      ...more,
    });
    const text = data.responseBody?.text;
    return { status, data, ...(text ? JSON.parse(text) : {}) };
  };
  return { ...all, url, visitors, send };
}

test("a guest keeps the cookies the site sets, and only its own", async (t) => {
  const { hub, send, url, visitors } = await setup(t);
  assert.equal((await send("guest")).sent, "");
  assert.match((await send("guest")).sent, /^basket=/);
  assert.equal(visitors(), 1);
  assert.equal((await send("guest 2")).sent, "");
  assert.equal((await send("signed out")).sent, "");
  assert.equal((await send("signed out")).sent, "");
  const status = (await hub.agent("GET", "status")).data;
  assert.deepEqual(status.guests, [
    { name: "guest", cookies: 1 },
    { name: "guest 2", cookies: 1 },
  ]);
  const listed = await hub.agent("POST", "list", { account: "Guest" });
  assert.equal(listed.data.total, 2);
  assert.equal(listed.data.requests[0].account, "guest");

  assert.equal((await send("guest", { url: `${url}/leave` })).status, 200);
  assert.equal((await send("guest")).sent, "");
  await hub.agent("POST", "clear");
  assert.deepEqual((await hub.agent("GET", "status")).data.guests, []);
});

test("what the site gives a guest is hidden like any sign-in", async (t) => {
  const { send } = await setup(t);
  await send("guest");
  const { data } = await send("guest");
  assert.ok(!JSON.stringify(data).includes("basket-number"));
});

test("an agent's cookies: kept by a guest, once for an account", async (t) => {
  const { send, names, ana } = await setup(t);
  const cookies = { role: "dummy-admin-value-1", basket: "mine" };
  assert.match(
    (await send("guest", { cookies })).sent,
    /role=dummy-admin-value-1; basket=mine/,
  );
  assert.match((await send("guest")).sent, /role=dummy-admin-value-1/);
  const without = await send("guest", { cookies: { role: null } });
  assert.equal(without.sent, "basket=mine");
  assert.equal((await send("guest")).sent, "basket=mine");

  const once = await send(names.normal, {
    cookies: { csrf: "changed", extra: "1" },
  });
  assert.match(once.sent, /session=\[hidden[^;]*; csrf=changed; extra=1/);
  const after = await send(names.normal);
  assert.match(after.sent, /session=\[hidden/);
  assert.ok(!/changed|extra/.test(after.sent));
  assert.ok(!JSON.stringify([once, after]).includes(ana.header));

  const signedOut = await send("signed out", { cookies: { a: "b" } });
  assert.equal(signedOut.sent, "a=b");
});

test("a guest stays within the sites and access the person chose", async (t) => {
  const { hub, browser, send, visitors } = await setup(t);
  const post = { method: "POST", cookies: { left: "behind" } };
  const refused = await send("guest", post);
  assert.equal(refused.status, 403);
  assert.match(refused.data.error, /read-only/);
  assert.equal(visitors(), 0);
  assert.deepEqual((await hub.agent("GET", "status")).data.guests, []);
  const elsewhere = await send("guest", { url: "https://other.example/" });
  assert.equal(elsewhere.status, 403);
  await browser("PUT", "state", {
    access: "full",
    jars: [{ jar: "normal", sites: ["localhost"] }],
  });
  assert.equal((await send("guest", post)).method, "POST");
});

test("an account somebody called Guest is that account", async (t) => {
  const { browser, send } = await setup(t);
  const jars = (list) =>
    browser("PUT", "state", {
      access: "read",
      jars: list.map((jar) => ({ jar, sites: ["localhost"], name: "Guest" })),
    });
  await jars(["normal"]);
  assert.match((await send("guest")).sent, /session=\[hidden/);
  await jars([]);
  assert.equal((await send("guest")).status, 404);
});

test("a guest never carries the original account's sign-in", () => {
  const record = {
    url: "https://a.test/",
    requestHeaders: [
      ["Cookie", "sid=ana-session-value; csrf=ana-csrf-value"],
      ["X-Session", "ana-session-value"],
      ["X-CSRF-Token", "ana-csrf-value"],
      ["Authorization", "Bearer ana-token"],
    ],
  };
  const send = (account, input = {}) => prepare({ record, input, account });
  const guest = { cookies: [], tokens: [], guest: true };
  const { headers, notes } = send(guest);
  assert.deepEqual(headers, []);
  assert.match(notes.join(" "), /Sent without X-Session: a guest has none/);
  // Nor does an account that doesn't have that cookie.
  assert.deepEqual(send({ cookies: [], tokens: [] }).headers, []);

  // A guest's own cookie is repeated where the site repeats it.
  const withCsrf = send(guest, { cookies: { csrf: "guest-csrf-value" } });
  assert.deepEqual(withCsrf.headers, [
    ["Cookie", "csrf=guest-csrf-value"],
    ["X-CSRF-Token", "guest-csrf-value"],
  ]);
  // On an account it changes the cookie and nothing else, to test the check.
  const ana = {
    cookies: [{ name: "csrf", value: "ana-csrf-value" }],
    tokens: [],
  };
  const changed = send(ana, { cookies: { csrf: "wrong" } });
  assert.deepEqual(changed.headers, [
    ["Cookie", "csrf=wrong"],
    ["X-CSRF-Token", "ana-csrf-value"],
  ]);
});

test("an agent can't crowd the real sign-ins out of the vault", async (t) => {
  const { hub, send, names, ana } = await setup(t);
  const size = hub.vault.secrets.size;
  const filler = (from) =>
    Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [
        `session${from + i}`,
        `filler-value-${from + i}`,
      ]),
    );
  await send("signed out", { cookies: filler(0) });
  await send("guest", { cookies: filler(100) });
  await send("guest", { headers: { "X-Auth-Token": "filler-value-900" } });
  await send(names.normal, { cookies: filler(200) });
  const added = [...hub.vault.secrets.keys()].filter((s) => /filler/.test(s));
  assert.deepEqual(added, []);
  assert.ok(hub.vault.secrets.size >= size);
  assert.ok(hub.vault.hide(ana.header).includes("[hidden"));
});

test("cookies that would break the request are refused", async (t) => {
  const { send } = await setup(t);
  const error = async (more) => (await send("guest", more)).data.error;
  assert.match(await error({ cookies: { a: "b\r\nX: y" } }), /valid cookie/);
  assert.match(await error({ cookies: { a: "b; c=d" } }), /valid cookie/);
  assert.match(await error({ cookies: { "a b": "c" } }), /valid cookie/);
  assert.match(await error({ cookies: { a: 1 } }), /valid cookie/);
  assert.match(await error({ cookies: { a: "[hidden]" } }), /placeholder/);
  const both = { cookies: { a: "b" }, headers: { cookie: "c=d" } };
  assert.match(await error(both), /not both/);
});

test("Set-Cookie is read like a browser does", () => {
  const now = Date.UTC(2026, 0, 1);
  const read = (header, url = "https://www.shop.example/a/b") =>
    parseSetCookie(header, url, now);
  assert.deepEqual(read("a=b=c"), {
    name: "a",
    value: "b=c",
    domain: "www.shop.example",
    path: "/a",
    secure: false,
    httpOnly: false,
    hostOnly: true,
    expires: 0,
  });
  const wide = read("a=b; Domain=.Shop.example; Path=/; Secure; HttpOnly");
  assert.equal(wide.domain, "shop.example");
  assert.ok(!wide.hostOnly && wide.secure && wide.httpOnly);
  assert.equal(wide.path, "/");
  assert.equal(read("a=b; Domain=other.example"), null);
  assert.equal(read("a=b; Domain=example"), null);
  assert.equal(read("a=b; Domain=co.uk", "https://a.co.uk/"), null);
  assert.equal(read("a=b; Secure", "http://a.test/"), null);
  assert.equal(read("nothing"), null);
  const later = "Expires=Fri, 02 Jan 2026 00:00:00 GMT";
  assert.equal(read(`a=b; ${later}`).expires, now / 1000 + 86400);
  assert.equal(read(`a=b; Max-Age=5; ${later}`).expires, now / 1000 + 5);
  assert.equal(read("a=; Max-Age=0").expires, now / 1000);
});

test("only an older hub is in the way", () => {
  assert.ok(isOlder("0.1.1", "0.2.0"));
  assert.ok(isOlder("0.9.0", "0.10.0"));
  assert.ok(!isOlder("0.2.0", "0.2.0"));
  assert.ok(!isOlder("1.0.0", "0.2.0"));
});
