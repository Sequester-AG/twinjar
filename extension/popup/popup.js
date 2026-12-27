import { permissionsFor } from "../shared/sites.js";

const app = document.getElementById("app");
const status = document.getElementById("status");
const REFRESH_MS = 1000;
const ANSWER_MS = 3000;

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const jar = tab.incognito ? "incognito" : "normal";

let shown = "";
let paired = null;
let error = "";

/** el("p.quiet", { title: "…" }, "text", child) */
function el(kind, props = {}, ...children) {
  const [tag, ...classes] = kind.split(".");
  const node = document.createElement(tag);
  node.className = classes.join(" ");
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (name in node) node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.filter((child) => child || child === 0));
  return node;
}

async function ask(type, details = {}) {
  const answer = await chrome.runtime.sendMessage({ type, jar, ...details });
  if (answer?.error) throw new Error(answer.error);
  return answer?.value;
}

/** Do something, then show the result or what went wrong. */
async function act(type, details) {
  error = "";
  try {
    await ask(type, details);
  } catch (problem) {
    error = problem.message;
  }
  await refresh(true);
}

function addSite(site, { record = false } = {}) {
  // Chrome only shows its question right after a click, so nothing may be
  // awaited before it. The worker finishes the job if the popup closes.
  ask("wantSite", { site, tabId: tab.id, record });
  chrome.permissions.request({ origins: permissionsFor(site) }).then(
    (granted) => granted && act("siteGranted"),
    (problem) => {
      error = problem.message;
      refresh(true);
    },
  );
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const PROBLEMS = {
  offline: ["Twinjar isn't running.", "Run ", "npx twinjar start"],
  stranger: ["Another program uses this port.", "See ", "npx twinjar status"],
  refused: ["Twinjar refused the update.", "See ", "npx twinjar status"],
};

function pairing({ port }) {
  const code = el("input.code", {
    name: "code",
    placeholder: "ABCD-2345",
    autocomplete: "off",
    spellcheck: false,
    maxLength: 11,
    required: true,
    "aria-label": "Code",
  });
  const portField = el("input", {
    name: "port",
    type: "number",
    min: 1,
    max: 65535,
    value: port,
  });
  const submit = async (event) => {
    event.preventDefault();
    const brands = navigator.userAgentData?.brands || [];
    const brand = brands.find(({ brand }) => !/not|chromium/i.test(brand));
    await act("pair", {
      code: code.value,
      port: Number(portField.value),
      browser: brand?.brand.replace("Google ", "") || "Chromium",
    });
  };
  return [
    el("p", {}, "Ask your agent to connect Twinjar, or run"),
    el("p", {}, el("code", {}, "npx twinjar pair")),
    el(
      "form",
      { onsubmit: submit },
      code,
      el("button.main", { type: "submit" }, "Connect"),
      error && el("p.error", { role: "alert" }, error),
      el("label.port.quiet.small", {}, "Port", portField),
    ),
  ];
}

function currentSite(view) {
  const { recording, hostname, suggestion, added } = view;
  if (recording) {
    const where = recording.thisTab ? "" : ` on ${recording.hostname}`;
    return [
      el(
        "div.recording",
        {},
        el("span.dot"),
        el("span", {}, `${count(recording.count, "request")}${where}`),
        el("button", { onclick: () => act("stop") }, "Stop"),
      ),
      recording.partial
        ? el("p.quiet.small", {}, "Another extension is hiding the responses.")
        : !recording.count &&
          el(
            "p.quiet.small",
            {},
            "Reload the page to record it from the start.",
          ),
    ];
  }
  if (!hostname) {
    return [el("p.quiet", {}, "Open a website in this tab to begin.")];
  }
  if (added) {
    return [
      el(
        "button.main",
        { onclick: () => act("record", { tabId: tab.id }) },
        "Record this tab",
      ),
    ];
  }
  return [
    el(
      "button.main",
      {
        onclick: () => addSite(suggestion, { record: true }),
        title: suggestion,
      },
      `Share ${suggestion}`,
    ),
    el("p.quiet.small", {}, "Shares its traffic and this sign-in."),
  ];
}

const ACCESS = [
  ["off", "Nothing", "Agents can only look at recorded traffic."],
  ["read", "Reads", "Agents can send GET, HEAD and OPTIONS."],
  ["full", "Anything", "Agents can also change and delete data."],
];

function accessChoice({ access }) {
  return el(
    "section",
    {},
    el("h2", { id: "access" }, "Agents may send"),
    el(
      "div.choices",
      { role: "radiogroup", "aria-labelledby": "access" },
      ...ACCESS.map(([value, label]) =>
        el(
          "label",
          {},
          el("input", {
            type: "radio",
            name: "access",
            checked: value === access,
            onchange: () => act("access", { access: value }),
          }),
          label,
        ),
      ),
    ),
    el("p.quiet.small", {}, ACCESS.find(([value]) => value === access)[2]),
  );
}

function siteList({ sites, others }) {
  const row = ({ site, cookies, tokens }) =>
    el(
      "li",
      {},
      el("span.site", { title: site }, site),
      el(
        "span.quiet.small",
        {},
        cookies || tokens
          ? [
              cookies && count(cookies, "cookie"),
              tokens && count(tokens, "token"),
            ]
              .filter(Boolean)
              .join(", ")
          : "no sign-in yet",
      ),
      el(
        "button.plain",
        {
          onclick: () => act("removeSite", { site }),
          "aria-label": `Stop sharing ${site}`,
          title: "Stop sharing",
        },
        "✕",
      ),
    );
  const suggestion = (site) =>
    el(
      "li",
      {},
      el("span.site.quiet", { title: site }, site),
      el("button.plain", { onclick: () => addSite(site) }, "Share"),
    );
  return [
    sites.length > 0 &&
      el(
        "section",
        {},
        el("h2", {}, "Shared with your agent"),
        el("ul", {}, ...sites.map(row)),
      ),
    others.length > 0 &&
      el(
        "section",
        {},
        el("h2", {}, "This site also signs in to"),
        el("ul", {}, ...others.map(suggestion)),
      ),
  ];
}

function secondAccount({ incognitoAllowed, sites }) {
  if (jar === "incognito" || !sites.length) return el("span");
  if (incognitoAllowed) {
    return el("span.quiet.small", {}, "Second account: sign in incognito.");
  }
  return el(
    "button.plain.small",
    {
      onclick: () =>
        chrome.tabs.create({
          url: `chrome://extensions/?id=${chrome.runtime.id}`,
        }),
    },
    "Add a second account",
  );
}

function connected(view) {
  const problem = PROBLEMS[view.problem];
  return [
    el(
      "div.account",
      {},
      el("input", {
        value: view.name,
        placeholder: jar === "incognito" ? "Second account" : "This account",
        maxLength: 40,
        "aria-label": "Account name",
        onchange: (event) => act("rename", { name: event.target.value }),
        onkeydown: (event) => event.key === "Enter" && event.target.blur(),
      }),
      el(
        "span.quiet.small",
        {},
        jar === "incognito" ? "Incognito windows" : "Normal windows",
      ),
    ),
    problem &&
      el(
        "div.notice",
        { role: "alert" },
        el(
          "p",
          {},
          problem[0],
          el("br"),
          problem[1],
          el("code", {}, problem[2]),
        ),
      ),
    view.notice &&
      el(
        "div.notice",
        {},
        el("p", {}, view.notice),
        el("button.plain", { onclick: () => act("dismiss") }, "OK"),
      ),
    el(
      "div.action",
      {},
      ...currentSite(view),
      error && el("p.error", { role: "alert" }, error),
    ),
    ...siteList(view),
    accessChoice(view),
    el(
      "footer",
      {},
      secondAccount(view),
      el(
        "button.plain.small",
        { onclick: () => act("disconnect") },
        "Disconnect",
      ),
    ),
  ];
}

/**
 * Rarely, Chrome starts the extension in a state where it refuses all its calls
 * for half a minute. Say so, instead of showing an empty popup.
 */
function showBroken() {
  if (shown === "broken") return;
  shown = "broken";
  status.textContent = "";
  app.replaceChildren(
    el(
      "div.notice",
      { role: "alert" },
      el("p", {}, "Twinjar didn't start properly."),
      el("button.plain", { onclick: () => chrome.runtime.reload() }, "Restart"),
    ),
  );
}

async function refresh(force = false) {
  let view;
  try {
    const late = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("No answer")), ANSWER_MS),
    );
    view = await Promise.race([ask("view", { tabId: tab.id }), late]);
  } catch {
    showBroken();
    return;
  }
  const key = JSON.stringify([view, error]);
  if (key === shown && !force) return;
  // Don't redraw under somebody's fingers, unless it is another screen now.
  const typing = document.activeElement?.matches("input:not([type=radio])");
  if (typing && !force && view.paired === paired) return;
  shown = key;
  paired = view.paired;
  status.textContent = !view.paired
    ? "Not connected"
    : view.problem
      ? "Waiting"
      : "Connected";
  const parts = view.paired ? connected(view) : pairing(view);
  app.replaceChildren(...parts.filter(Boolean));
  if (!view.paired) app.querySelector(".code").focus();
}

document.body.dataset.jar = jar;
await refresh();
ask("check").catch(() => {});
setInterval(() => refresh().catch(() => {}), REFRESH_MS);
