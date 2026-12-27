import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemo } from "../demo/server.js";
import { startHub } from "../src/hub/server.js";

/** A hub on a free port with its own empty home, closed when the test ends. */
export async function testHub(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), "twinjar-test-"));
  const config = { home, port: 0, sendsPerMinute: 60, idleHours: 1 };
  const hub = await startHub({ ...config, ...options });
  t.after(async () => {
    await hub.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${hub.port}`;
  const agentToken = readFileSync(join(home, "agent-token"), "utf8").trim();

  async function call(method, path, { token, body, headers } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  const agent = (method, path, body) =>
    call(method, `/agent/${path}`, { token: agentToken, body });

  /** Pair a browser and return a function that calls the hub as it. */
  async function pair(name = "Chrome") {
    const { data: code } = await agent("POST", "code");
    const { data } = await call("POST", "/browser/pair", {
      body: { code: code.code, name },
    });
    const as = (method, path, body) =>
      call(method, `/browser/${path}`, { token: data.token, body });
    return Object.assign(as, data);
  }
  return { ...hub, home, base, call, agent, pair, agentToken };
}

export async function testDemo(t) {
  const server = createDemo();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://localhost:${server.address().port}`;

  /** Sign in like a browser and return what the extension would report. */
  async function signIn(user) {
    const login = await fetch(`${base}/login`, {
      method: "POST",
      body: new URLSearchParams({ user }),
      redirect: "manual",
    });
    const cookies = login.headers.getSetCookie().map((line) => {
      const [, name, value] = /^([^=]+)=([^;]+)/.exec(line);
      return {
        name,
        value,
        domain: "localhost",
        path: "/",
        hostOnly: true,
        httpOnly: /httponly/i.test(line),
      };
    });
    const header = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const html = await (
      await fetch(base, { headers: { cookie: header } })
    ).text();
    const token = `Bearer ${/"Bearer " \+ "([^"]+)"/.exec(html)[1]}`;
    return {
      cookies,
      header,
      token,
      tokens: [{ host: "localhost", name: "authorization", value: token }],
      csrf: cookies.find((c) => c.name === "csrf").value,
    };
  }
  return { base, signIn };
}

/** A hub with Ana in normal windows and Ben in incognito, and Ana's traffic. */
export async function twoAccounts(t, { access = "read", ...options } = {}) {
  const hub = await testHub(t, options);
  const demo = await testDemo(t);
  const browser = await hub.pair();
  const [ana, ben] = [await demo.signIn("ana"), await demo.signIn("ben")];
  const jars = ["normal", "incognito"].map((jar) => ({
    jar,
    sites: ["localhost"],
  }));
  const { data: state } = await browser("PUT", "state", { access, jars });
  for (const [jar, user] of [
    ["normal", ana],
    ["incognito", ben],
  ]) {
    await browser("PUT", "session", {
      jar,
      cookies: user.cookies,
      tokens: user.tokens,
    });
  }
  const record = async (path, extra = {}) => {
    const headers = {
      cookie: ana.header,
      authorization: ana.token,
      accept: "application/json",
      ...extra.headers,
    };
    const method = extra.method || "GET";
    const response = await fetch(demo.base + path, {
      method,
      headers,
      body: extra.body,
    });
    const text = await response.text();
    await browser("POST", "traffic", {
      batch: String(Math.random()),
      jar: "normal",
      requests: [
        {
          url: demo.base + path,
          method,
          type: "fetch",
          status: response.status,
          requestHeaders: Object.entries(headers),
          requestBody: extra.body && { text: extra.body },
          responseHeaders: [...response.headers],
          responseBody: { text, size: text.length },
          mimeType: response.headers.get("content-type"),
        },
      ],
    });
    const { data } = await hub.agent("POST", "list", { limit: 1 });
    return data.requests[0].id;
  };
  return { hub, demo, browser, ana, ben, record, names: state.names };
}
