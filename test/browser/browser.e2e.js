/**
 * The whole thing in a real Chrome: pair, share, record, and compare two
 * accounts. Needs Chrome for Testing (see CONTRIBUTING.md); HEADED=1 shows it.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { testDemo, testHub } from "../helpers.js";
import { findChrome, launch, until } from "./chrome.js";

const skip = findChrome() ? false : "Chrome for Testing is not installed";

const click = (page, label) =>
  until(`the button "${label}"`, () =>
    page.run((label) => {
      const button = [...document.querySelectorAll("button")].find((item) =>
        item.textContent.startsWith(label),
      );
      if (!button) throw new Error(`No button "${label}"`);
      button.click();
      return true;
    }, label),
  );

const signIn = async (page, name) => {
  await until("the sign-in page", () =>
    page.run(() => !!document.querySelector("form")),
  );
  await click(page, `Sign in as ${name}`);
  await until(`${name}'s notes`, () =>
    page.run(() => document.body.dataset.ready === "yes"),
  );
};

test("two accounts, from pairing to finding the bug", { skip }, async (t) => {
  const hub = await testHub(t);
  const demo = await testDemo(t);
  const chrome = await launch(t, { sites: ["*://localhost/*"] });
  await chrome.allowIncognito();

  const ana = await chrome.open(demo.base);
  await signIn(ana, "Ana");

  // Pair through the popup, like a person would.
  const popup = await chrome.openPopup(ana.tabId);
  const { data } = await hub.agent("POST", "code");
  await popup.run(
    (code, port) => {
      document.querySelector("[name=port]").value = port;
      document.querySelector(".code").value = code;
      document.querySelector("form").requestSubmit();
    },
    data.code,
    hub.port,
  );
  await until("pairing", async () => hub.registry.browsers.length === 1);
  await until("the main view", () =>
    popup.run(() => !!document.querySelector(".account")),
  );

  await click(popup, "Share localhost");
  await until("recording", () =>
    popup.run(() => !!document.querySelector(".recording")),
  );
  await ana.run(() => location.reload());
  const recorded = async (contains) =>
    (await hub.agent("POST", "list", { contains })).data.requests;
  const [note] = await until("the note to arrive", async () => {
    const found = await recorded("blue pot");
    return found.length && found;
  });
  assert.equal(note.account, "Account A");
  assert.match(note.url, /\/api\/notes\/101$/);

  // What was recorded is what really went over the network.
  const { data: full } = await hub.agent("POST", "get", { id: note.id });
  const names = full.requestHeaders.map(([name]) => name.toLowerCase());
  assert.ok(names.includes("cookie"), "the real Cookie header is recorded");
  assert.ok(names.includes("authorization"));
  assert.equal(full.responseBody.text.includes("blue pot"), true);

  const ben = await chrome.open(demo.base, { incognito: true });
  await signIn(ben, "Ben");
  const second = await chrome.openPopup(ben.tabId, { incognito: true });
  await click(second, "Share localhost");
  await until("the second recording", () =>
    second.run(() => !!document.querySelector(".recording")),
  );
  await ben.run(() => location.reload());
  const status = async () => (await hub.agent("GET", "status")).data;
  await until("both accounts", async () => {
    const { accounts } = await status();
    return (
      accounts.length === 2 &&
      accounts.every(
        (account) => account.cookies === 2 && account.tokens.length,
      )
    );
  });

  const compared = await hub.agent("POST", "compare", { request: note.id });
  assert.equal(compared.status, 200, JSON.stringify(compared.data));
  assert.deepEqual(
    compared.data.rows.map((row) => [row.account, row.status, row.similarity]),
    [
      ["Account A", 200, null],
      ["Account B", 200, 100],
      ["signed out", 401, 0],
    ],
  );
  const [me] = await recorded("ana@example.test");
  const { data: asBen } = await hub.agent("POST", "send", {
    request: me.id,
    as: "Account B",
  });
  assert.match(asBen.responseBody.text, /ben@example\.test/);

  // Signing out in the browser reaches the hub by itself.
  await ben.run(() => cookieStore.delete("csrf"));
  await until("the change", async () => {
    const { accounts } = await status();
    return accounts.some((account) => account.cookies === 1);
  });

  await click(popup, "Stop");
  await until("the end of the recording", async () =>
    (await status()).accounts.every(
      (account) => account.name !== "Account A" || !account.recording,
    ),
  );
});

test("a restarted hub gets everything again", { skip }, async (t) => {
  const hub = await testHub(t);
  const demo = await testDemo(t);
  const chrome = await launch(t, { sites: ["*://localhost/*"] });
  const page = await chrome.open(demo.base);
  await signIn(page, "Ana");
  const popup = await chrome.openPopup(page.tabId);
  const { data } = await hub.agent("POST", "code");
  const send = (message) =>
    popup.run((message) => chrome.runtime.sendMessage(message), message);
  await send({ type: "pair", code: data.code, port: hub.port, browser: "x" });
  await click(popup, "Share localhost");
  const cookies = async (which) => {
    const { data } = await which.agent("GET", "status");
    return data.accounts[0]?.cookies === 2;
  };
  await until("the sign-in", () => cookies(hub));
  const { startHub } = await import("../../src/hub/server.js");
  await hub.stop();
  const again = await startHub({
    home: hub.home,
    port: hub.port,
    sendsPerMinute: 60,
    idleHours: 1,
  });
  t.after(() => again.stop());
  assert.equal(again.accounts.all().length, 0, "it starts empty");
  await until(
    "the sign-in again",
    async () => {
      await send({ type: "check" });
      return again.accounts.all()[0]?.cookies.length === 2;
    },
    25_000,
  );
});

/** Paired, signed in as Ana, and recording. */
async function recording(t, options = {}) {
  const hub = await testHub(t);
  const demo = await testDemo(t);
  const chrome = await launch(t, { sites: ["*://localhost/*"], ...options });
  const page = await chrome.open(demo.base);
  await signIn(page, "Ana");
  const popup = await chrome.openPopup(page.tabId);
  const { data } = await hub.agent("POST", "code");
  const send = (message) =>
    popup.run((message) => chrome.runtime.sendMessage(message), message);
  await send({ type: "pair", code: data.code, port: hub.port, browser: "x" });
  await click(popup, "Share localhost");
  await until("recording", () =>
    popup.run(() => !!document.querySelector(".recording")),
  );
  const find = async (filter) => {
    const { data } = await hub.agent("POST", "list", filter);
    const get = ({ id }) => hub.agent("POST", "get", { id });
    return Promise.all(
      data.requests.map(async (item) => (await get(item)).data),
    );
  };
  return { hub, demo, chrome, page, popup, find };
}

test(
  "another extension's frame does not stop a recording",
  { skip },
  async (t) => {
    const frames = join(import.meta.dirname, "frame-extension");
    const { page, popup, find } = await recording(t, { others: [frames] });
    const mode = () =>
      popup.run(() => document.querySelector(".action").textContent);

    // Password managers do this on sign-in forms, and Chrome then ends debugging.
    await page.run(() => document.body.classList.add("add-frame"));
    await until("the fallback", async () => /hiding/.test(await mode()));
    await page.run(() => fetch("/api/notes/102?during").then((r) => r.text()));
    const during = await until("a request without the debugger", async () => {
      const [found] = await find({ contains: "?during" });
      return found;
    });
    assert.equal(during.status, 200);
    assert.equal(during.responseBody, null);
    assert.match(during.note, /without the response body/);
    assert.ok(during.requestHeaders.some(([name]) => /^cookie$/i.test(name)));

    await page.run(() =>
      document.body.classList.replace("add-frame", "no-frame"),
    );
    await until(
      "full recording again",
      async () => !/hiding/.test(await mode()),
    );
    await page.run(() => fetch("/api/notes/102?after").then((r) => r.text()));
    const after = await until("a full request", async () => {
      const [found] = await find({ contains: "?after" });
      return found;
    });
    assert.match(after.responseBody.text, /dentist/);
  },
);

test("forms, redirects and opened tabs are recorded", { skip }, async (t) => {
  const { page, demo, find } = await recording(t);
  await page.run(() => {
    const input = document.querySelector("[name=text]");
    input.value = "caf\u00e9 at noon";
    document.querySelector("#add").requestSubmit();
  });
  const [post] = await until("the new note", async () => {
    const found = await find({ method: "POST", contains: "/api/notes" });
    return found.length && found;
  });
  assert.equal(post.status, 201);
  assert.equal(post.requestBody.text, '{"text":"caf\u00e9 at noon"}');

  // Chrome counts the tab in front as the one that opened another.
  await page.send("Page.bringToFront");
  await page.run((url) => {
    window.open(url);
  }, `${demo.base}/api/notes/101?opened`);
  const [opened] = await until("the opened tab", async () => {
    const found = await find({ contains: "?opened" });
    return found.length && found;
  });
  assert.equal(opened.status, 200);
  assert.equal(opened.type, "document");

  await page.run(() => {
    const form = document.createElement("form");
    form.method = "post";
    form.action = "/login";
    form.innerHTML = '<input name="user" value="ana">';
    document.body.append(form);
    form.submit();
  });
  const [login] = await until("the redirect", async () => {
    const found = await find({ method: "POST", contains: "/login" });
    return found.length && found;
  });
  assert.equal(login.status, 303);
  assert.equal(login.requestBody.text, "user=ana");
  const set = login.responseHeaders.filter(([name]) =>
    /set-cookie/i.test(name),
  );
  assert.deepEqual(
    set.map(([, value]) => value.split(";")[0]),
    ["session=[hidden]", "csrf=[hidden]"],
  );
});

test(
  "the popup says so when the extension doesn't answer",
  { skip },
  async (t) => {
    const chrome = await launch(t);
    const page = await chrome.open("about:blank");
    const popup = await chrome.openPopup(page.tabId);
    const shows = (text) =>
      until(`"${text}" in the popup`, () =>
        popup.run((text) => document.body.innerText.includes(text), text),
      );
    await shows("Not connected");
    await popup.run(() => {
      window.realSend = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = async () => ({ error: "No SW" });
    });
    await shows("Twinjar didn't start properly.");
    await popup.run(() => {
      chrome.runtime.sendMessage = window.realSend;
    });
    await shows("Not connected");
  },
);
