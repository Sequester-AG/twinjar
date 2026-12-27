/**
 * Twinjar's service worker. It owns the settings, wires Chrome's events to the
 * recorders, the sign-ins and the hub, and answers the popup.
 *
 * A "jar" is one of the browser's two cookie jars, "normal" or "incognito".
 * Each is one account.
 */
import { DEFAULT_PORT, Hub, HubError } from "./lib/hub.js";
import { Recorder } from "./lib/recorder.js";
import { Sessions, jarOf } from "./lib/sessions.js";
import { Sync } from "./lib/sync.js";
import { WebRequestFeed } from "./lib/web-request-log.js";
import {
  coveredBy,
  hostnameOf,
  isSiteName,
  permissionsFor,
  siteCovers,
  suggestSite,
} from "./shared/sites.js";

const JARS = ["normal", "incognito"];
const ACCESS_LEVELS = ["off", "read", "full"];
const MAX_TABS = 10;
const MAX_EARLY_EVENTS = 200;
const MAX_SUGGESTIONS = 4;
const CHECK_ALARM = "check-hub";

/** Saved settings. Never a cookie, a token header or a request. */
const settings = {
  link: null,
  access: "read",
  jars: {
    normal: { sites: [], name: "" },
    incognito: { sites: [], name: "" },
  },
};
const sessions = new Sessions(chrome);
const recorders = new Map(); // tab id → { recorder, jar, main }
const tabJars = new Map(); // tab id → jar
const early = new Map(); // tab id → webRequest events of a tab Chrome hasn't announced yet
const feed = new WebRequestFeed(chrome.webRequest, (event, details) => {
  const { tabId } = details;
  const item = recorders.get(tabId);
  if (item) item.recorder.handleWebRequest(event, details);
  else if (tabId >= 0 && !tabJars.has(tabId)) {
    if (!early.has(tabId)) early.set(tabId, []);
    const events = early.get(tabId);
    if (events.length < MAX_EARLY_EVENTS) events.push([event, details]);
  }
});
const live = Object.fromEntries(
  JARS.map((jar) => [
    jar,
    { count: 0, startedAt: 0, notice: "", others: new Map() },
  ]),
);
let sync = null;
let hubProblem = "";
let pendingGrant = null;

const ready = load();

async function load() {
  const saved = await chrome.storage.local.get("settings");
  if (saved.settings) Object.assign(settings, saved.settings);
  await sessions.load();
  for (const tab of await chrome.tabs.query({})) {
    tabJars.set(tab.id, jarOf(tab));
  }
  chrome.alarms.create(CHECK_ALARM, { periodInMinutes: 0.5 });
  connect();
}

const save = () => chrome.storage.local.set({ settings });

// ---------------------------------------------------------------- the hub

function connect() {
  sync?.stop();
  sync = null;
  hubProblem = "";
  if (!settings.link) return;
  const current = new Sync({
    hub: new Hub(settings.link),
    readState,
    readSession: (jar) => sessions.read(jar, settings.jars[jar].sites),
    onResult: (error) => {
      if (sync !== current) return;
      hubProblem = error ? error.kind || "refused" : "";
      if (error && !(error instanceof HubError)) console.error(error);
      if (hubProblem === "unpaired") disconnect();
      showBadge();
    },
  });
  sync = current;
  sync.now();
}

async function readState() {
  const windows = await chrome.windows.getAll();
  const isOpen = (jar) =>
    jar === "normal" || windows.some((window) => window.incognito);
  return {
    access: settings.access,
    jars: JARS.filter(
      (jar) => settings.jars[jar].sites.length && isOpen(jar),
    ).map((jar) => ({
      jar,
      name: settings.jars[jar].name,
      sites: settings.jars[jar].sites,
      recording: hostnameOf(mainRecorder(jar)?.url),
    })),
  };
}

function disconnect() {
  settings.link = null;
  sync?.stop();
  sync = null;
  hubProblem = "";
  for (const jar of JARS) stopRecording(jar);
  save();
}

// ---------------------------------------------------------------- recording

const mainRecorder = (jar) =>
  [...recorders.values()].find((item) => item.jar === jar && item.main);

function createRecorder(tabId, jar, { main, url }) {
  const item = { jar, main, url, recorder: null };
  item.recorder = new Recorder({
    chrome,
    tabId,
    wants: (address) =>
      coveredBy(settings.jars[jar].sites, hostnameOf(address)),
    onRequest: (request) => {
      live[jar].count++;
      sync?.addRequest(jar, request);
    },
    onOther: (hostname) => noteOther(jar, hostname),
    onChange: showBadge,
    onEnd: (reason) => {
      recorders.delete(tabId);
      if (main) {
        live[jar].notice = reason;
        stopRecording(jar);
      }
    },
  });
  recorders.set(tabId, item);
  return item;
}

async function startRecording(jar, tabId) {
  if (!settings.link) throw new Error("Connect to Twinjar first.");
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || "";
  if (!Recorder.canRecord(url) || jarOf(tab) !== jar) {
    throw new Error("Open a website in this tab first.");
  }
  if (!coveredBy(settings.jars[jar].sites, hostnameOf(url))) {
    throw new Error("Add this site first.");
  }
  await stopRecording(jar);
  Object.assign(live[jar], {
    count: 0,
    startedAt: Date.now(),
    notice: "",
    others: new Map(),
  });
  const item = createRecorder(tabId, jar, { main: true, url });
  feed.start();
  try {
    await item.recorder.start();
  } catch (error) {
    recorders.delete(tabId);
    if (!recorders.size) feed.stop();
    throw error;
  }
  showBadge();
  sync?.soon();
}

async function stopRecording(jar) {
  const items = [...recorders].filter(([, item]) => item.jar === jar);
  for (const [tabId] of items) recorders.delete(tabId);
  if (!recorders.size) feed.stop();
  await Promise.all(items.map(([, item]) => item.recorder.stop()));
  showBadge();
  sync?.soon();
}

/** A sign-in popup or new tab opened by a recorded tab is recorded too. */
function followOpenedTab(tab) {
  const events = early.get(tab.id) || [];
  early.delete(tab.id);
  const opener = recorders.get(tab.openerTabId);
  if (!opener || opener.jar !== jarOf(tab) || recorders.has(tab.id)) return;
  if (recorders.size >= MAX_TABS) return;
  const item = createRecorder(tab.id, opener.jar, { main: false, url: "" });
  item.recorder.start({ early: events }).catch(() => recorders.delete(tab.id));
}

function noteOther(jar, hostname) {
  const site = suggestSite(hostname);
  const { others } = live[jar];
  others.set(site, (others.get(site) || 0) + 1);
}

function showBadge() {
  for (const [tabId, jar] of tabJars) {
    const on = !!mainRecorder(jar);
    const text = on ? "REC" : hubProblem || live[jar].notice ? "!" : "";
    chrome.action.setBadgeText({ tabId, text }).catch(() => {});
    chrome.action
      .setBadgeBackgroundColor({ tabId, color: on ? "#c4314b" : "#8a6100" })
      .catch(() => {});
  }
}

// ---------------------------------------------------------------- sites

async function addSite(jar, site) {
  if (!isSiteName(site)) throw new Error("That isn't a site Twinjar can use.");
  const granted = await chrome.permissions.contains({
    origins: permissionsFor(site),
  });
  if (!granted) throw new Error("Chrome wasn't allowed to share this site.");
  const own = settings.jars[jar];
  // A wider site takes the place of the ones it covers.
  own.sites = own.sites.filter((known) => !siteCovers(site, known));
  if (!coveredBy(own.sites, site)) own.sites.push(site);
  live[jar].others.delete(site);
  await save();
  sync?.soon();
}

async function removeSite(jar, site) {
  const own = settings.jars[jar];
  own.sites = own.sites.filter((known) => known !== site);
  sessions.prune((name) => settings.jars[name].sites);
  const main = mainRecorder(jar);
  if (main && !coveredBy(own.sites, hostnameOf(main.url))) {
    await stopRecording(jar);
  }
  await save();
  const inUse = JARS.some((name) => settings.jars[name].sites.includes(site));
  if (!inUse) {
    await chrome.permissions
      .remove({ origins: permissionsFor(site) })
      .catch(() => {});
  }
  sync?.soon();
}

/**
 * The popup asks Chrome for a site, and Chrome may close the popup to show the
 * question. So the popup says here what it wants first, and whoever hears the
 * answer first finishes the job.
 */
async function finishGrant() {
  const wanted = pendingGrant;
  if (!wanted) return;
  const origins = permissionsFor(wanted.site);
  if (!(await chrome.permissions.contains({ origins }))) return;
  if (pendingGrant !== wanted) return;
  pendingGrant = null;
  await addSite(wanted.jar, wanted.site);
  if (wanted.record) {
    await startRecording(wanted.jar, wanted.tabId).catch((error) => {
      live[wanted.jar].notice = error.message;
    });
  }
}

// ---------------------------------------------------------------- the popup

async function view({ tabId, jar }) {
  const own = settings.jars[jar];
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const hostname = hostnameOf(tab?.url);
  const main = mainRecorder(jar);
  const perSite = await Promise.all(
    own.sites.map(async (site) => {
      const { cookies, tokens } = await sessions.read(jar, [site]);
      return { site, cookies: cookies.length, tokens: tokens.length };
    }),
  );
  return {
    paired: !!settings.link,
    port: settings.link?.port || DEFAULT_PORT,
    problem: hubProblem,
    access: settings.access,
    jar,
    name: sync?.names?.[jar] || own.name || "",
    hostname,
    suggestion: suggestSite(hostname),
    added: coveredBy(own.sites, hostname),
    sites: perSite,
    others: [...live[jar].others]
      .filter(([site]) => !coveredBy(own.sites, site) && isSiteName(site))
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_SUGGESTIONS)
      .map(([site]) => site),
    recording: main && {
      hostname: hostnameOf(main.url),
      thisTab: recorders.has(tabId),
      partial: main.recorder.mode === "partial",
      count: live[jar].count,
    },
    notice: live[jar].notice,
    incognitoAllowed: await chrome.extension.isAllowedIncognitoAccess(),
  };
}

const actions = {
  view,
  pair: async ({ code, port, browser }) => {
    settings.link = await Hub.pair(port || DEFAULT_PORT, code, browser);
    await save();
    connect();
  },
  disconnect: async () => {
    const hub = settings.link && new Hub(settings.link);
    disconnect();
    await hub?.call("DELETE", "/browser/pair").catch(() => {});
  },
  wantSite: async ({ jar, site, tabId, record }) => {
    pendingGrant = { jar, site, tabId, record };
  },
  siteGranted: finishGrant,
  removeSite: ({ jar, site }) => removeSite(jar, site),
  record: ({ jar, tabId }) => startRecording(jar, tabId),
  stop: ({ jar }) => stopRecording(jar),
  rename: async ({ jar, name }) => {
    settings.jars[jar].name = String(name).trim().slice(0, 40);
    await save();
    await sync?.now();
  },
  access: async ({ access }) => {
    if (!ACCESS_LEVELS.includes(access)) return;
    settings.access = access;
    await save();
    await sync?.now();
  },
  dismiss: async ({ jar }) => {
    live[jar].notice = "";
    showBadge();
  },
  check: async () => {
    await sync?.now();
  },
};

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only Twinjar's own pages may give orders.
  if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (!Object.hasOwn(actions, message?.type)) return false;
  ready
    .then(() => actions[message.type](message))
    .then(
      (value) => reply({ value }),
      (error) => reply({ error: error.message }),
    );
  return true;
});

// ---------------------------------------------------------------- Chrome's events

chrome.permissions.onAdded.addListener(() => ready.then(finishGrant));

chrome.permissions.onRemoved.addListener(async () => {
  await ready;
  for (const jar of JARS) {
    for (const site of [...settings.jars[jar].sites]) {
      const origins = permissionsFor(site);
      if (await chrome.permissions.contains({ origins })) continue;
      await removeSite(jar, site);
    }
  }
});

chrome.cookies.onChanged.addListener(({ cookie }) => {
  ready.then(() => {
    const domain = cookie.domain.replace(/^\./, "");
    if (JARS.some((jar) => coveredBy(settings.jars[jar].sites, domain))) {
      sync?.soon();
    }
  });
});

chrome.webRequest.onSendHeaders.addListener(
  async ({ tabId, url, requestHeaders }) => {
    await ready;
    const jar = tabJars.get(tabId);
    if (!jar || !coveredBy(settings.jars[jar].sites, hostnameOf(url))) return;
    if (sessions.note(jar, url, requestHeaders)) sync?.soon();
  },
  { urls: ["*://*/*"] },
  ["requestHeaders", "extraHeaders"],
);

chrome.debugger.onEvent.addListener((source, method, params) => {
  const item = recorders.get(source.tabId);
  item?.recorder.handleEvent(source.sessionId, method, params);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  recorders.get(source.tabId)?.recorder.handleDetach(reason);
});

chrome.tabs.onCreated.addListener((tab) => {
  tabJars.set(tab.id, jarOf(tab));
  followOpenedTab(tab);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabJars.delete(tabId);
  early.delete(tabId);
  recorders.get(tabId)?.recorder.end("");
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading") showBadge();
});

chrome.windows.onRemoved.addListener(() => ready.then(() => sync?.soon()));
chrome.windows.onCreated.addListener(() => ready.then(() => sync?.soon()));

chrome.alarms.onAlarm.addListener(() => ready.then(() => sync?.now()));
