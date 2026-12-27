import assert from "node:assert/strict";
import { test } from "node:test";
import { Vault, looksSecret } from "../src/hub/vault.js";
import { twoAccounts } from "./helpers.js";

test("no sign-in value reaches the agent", async (t) => {
  const { hub, ana, ben, record, names } = await twoAccounts(t, {
    access: "full",
  });
  const secrets = [ana, ben].flatMap((user) => [
    ...user.cookies.map((cookie) => cookie.value),
    user.token.replace("Bearer ", ""),
  ]);
  const request = await record("/");
  await record("/api/me");
  const answers = [
    await hub.agent("GET", "status"),
    await hub.agent("POST", "list", {}),
    await hub.agent("POST", "get", { id: request }),
    await hub.agent("POST", "send", { request, as: names.incognito }),
    await hub.agent("POST", "compare", { request }),
  ];
  for (const answer of answers) {
    assert.equal(answer.status, 200);
    const text = JSON.stringify(answer.data);
    for (const secret of secrets) assert.ok(!text.includes(secret));
  }
  assert.match(JSON.stringify(answers[2].data), /session=\[hidden\]/);
});

test("searching can't be used to guess a hidden value", async (t) => {
  const { hub, ana, record } = await twoAccounts(t);
  await record("/");
  const bare = ana.token.replace("Bearer ", "");
  const search = async (contains) =>
    (await hub.agent("POST", "list", { contains })).data.total;
  assert.equal(await search("ana's notes"), 1);
  assert.equal(await search(bare), 0);
  assert.equal(await search(bare.slice(0, 8)), 0);
});

test("ids and emails stay readable, sessions don't", () => {
  const uuid = "3f2b8c1e-1111-4222-8333-444455556666";
  const cases = [
    [{ name: "uid", value: "12345678901" }, false],
    [{ name: "user", value: uuid }, false],
    [{ name: "email", value: "ana@example.test" }, false],
    [{ name: "theme", value: "dark" }, false],
    [{ name: "connect", value: uuid, httpOnly: true }, true],
    [{ name: "session_id", value: "abcdefgh" }, true],
    [{ name: "x", value: "a8f3k2m9s8d7f6g5h4j3k2l1" }, true],
  ];
  for (const [cookie, expected] of cases) {
    assert.equal(looksSecret(cookie), expected, cookie.name);
  }
});

test("tokens in bodies and addresses are hidden by their field", () => {
  const vault = new Vault();
  const hidden = [
    '{"access_token":"abc123","name":"Ana"}',
    '{"refreshToken": "a\\"b"}',
    "user=ana&password=hunter2&x=1",
    "https://a.example/cb?id_token=zzz&state=1",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF123",
  ].map((text) => vault.hide(text));
  assert.deepEqual(hidden, [
    '{"access_token":"[hidden]","name":"Ana"}',
    '{"refreshToken": "[hidden]"}',
    "user=ana&password=[hidden]&x=1",
    "https://a.example/cb?id_token=[hidden]&state=1",
    "[hidden token]",
  ]);
});

test("a value is found in its encoded forms and after it rotates", () => {
  const vault = new Vault();
  vault.addCookie({ name: "sid", value: "a/b+c==d-session", httpOnly: true });
  vault.addCookie({ name: "sid", value: "the-next-session", httpOnly: true });
  const text = vault.hide(
    `1 a/b+c==d-session 2 ${encodeURIComponent("a/b+c==d-session")} 3 the-next-session`,
  );
  assert.equal(
    text,
    "1 [hidden cookie sid] 2 [hidden cookie sid] 3 [hidden cookie sid]",
  );
});

test("passwords are hidden in every kind of form", () => {
  const vault = new Vault();
  const hidden = [
    "user=ana&password=hunter2-hunter2&x=1",
    "user%5Bpassword%5D=hunter2-hunter2&x=1",
    "user[password_confirmation]=hunter2-hunter2",
    "j_password=hunter2-hunter2",
    '{"newPassword":"hunter2-hunter2","x":1}',
    'form-data; name="password"\r\n\r\nhunter2-hunter2\r\n--x',
  ];
  for (const text of hidden) {
    const shown = vault.hide(text);
    assert.ok(!shown.includes("hunter2"), shown);
    assert.ok(shown.includes("[hidden]"), shown);
    assert.equal(vault.secretsIn(text).has("hunter2-hunter2"), true);
  }
  const plain = 'form-data; name="city"\r\n\r\nLisbon\r\n--x&compass=north';
  assert.equal(vault.hide(plain), plain);
});

test("a site can't slip a sign-in out in its status line", async (t) => {
  const { hub, ana, browser } = await twoAccounts(t);
  const [{ value }] = ana.cookies;
  await browser("POST", "traffic", {
    batch: "status",
    jar: "normal",
    requests: [
      {
        url: "http://localhost/x",
        status: 200,
        statusText: value,
        mimeType: value,
        error: value,
      },
    ],
  });
  const { data } = await hub.agent("POST", "list", { contains: "/x" });
  const full = await hub.agent("POST", "get", { id: data.requests[0].id });
  assert.equal(full.status, 200);
  assert.ok(!JSON.stringify([data, full.data]).includes(value));
});
