import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, VERSION } from "./config.js";
import { agentProof } from "./hub/registry.js";

const START_TIMEOUT_MS = 8000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isOlder(version, than) {
  const [a, b] = [version, than].map((item) =>
    String(item).split(".").map(Number),
  );
  const at = a.findIndex((part, index) => part !== b[index]);
  return at !== -1 && a[at] < b[at];
}

/** Talks to the hub on behalf of an agent or the command line. */
export class HubClient {
  constructor(config) {
    this.config = config;
    this.base = `http://127.0.0.1:${config.port}`;
  }

  /**
   * The running hub's details, or null when none answers. Throws when what
   * answers can't prove it uses the same home: that could be another user's
   * program waiting for a browser to be paired with it.
   */
  async health() {
    const nonce = randomBytes(24).toString("hex");
    let answer;
    try {
      const response = await fetch(`${this.base}/health?nonce=${nonce}`, {
        signal: AbortSignal.timeout(2000),
      });
      answer = await response.json();
    } catch {
      return null;
    }
    const token = this.#token();
    if (token && answer?.proof === agentProof(token, nonce)) return answer;
    throw new Error(
      `Port ${this.config.port} is used by another program, or by a Twinjar with another TWINJAR_HOME. ` +
        "Stop it, or set TWINJAR_PORT to a free port.",
    );
  }

  #token() {
    try {
      const file = join(this.config.home, "agent-token");
      return readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  }

  /** Start the hub in the background unless it is running already. */
  async ensure() {
    const running = await this.health();
    if (running && isOlder(running.version, VERSION)) {
      // It would ignore what it doesn't know, and an agent would draw the wrong
      // conclusion. Not replaced without asking: it may hold a recording.
      throw new Error(
        `Twinjar ${running.version} is still running, and this is ${VERSION}. ` +
          'Run "npx twinjar stop", then try again. The browser connects again by itself, but recorded requests are forgotten, so ask the person first if they need them.',
      );
    }
    if (running) return running;
    mkdirSync(this.config.home, { recursive: true, mode: 0o700 });
    const log = openSync(join(this.config.home, "hub.log"), "w", 0o600);
    const child = spawn(
      process.execPath,
      [join(ROOT, "bin", "twinjar.js"), "start"],
      { detached: true, stdio: ["ignore", log, log] },
    );
    child.unref();
    for (let waited = 0; waited < START_TIMEOUT_MS; waited += 100) {
      await wait(100);
      const started = await this.health();
      if (started) return started;
    }
    throw new Error(
      `The hub did not start on port ${this.config.port}. ` +
        `See ${join(this.config.home, "hub.log")}, or set TWINJAR_PORT to a free port.`,
    );
  }

  async call(method, path, body) {
    const response = await fetch(`${this.base}/agent/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#token()}`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error || "The hub refused.");
    return answer;
  }
}
