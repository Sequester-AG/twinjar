import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HubError } from "./errors.js";

// No I, L, O, 0 or 1: they are easy to mix up when typed from a terminal.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const CODE_LIFETIME_MS = 10 * 60_000;
const CODE_ATTEMPTS = 5;
const RESERVED_NAMES = new Set(["signed out", "same", "all"]);

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function sameText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

/** What only a program that can read this home's agent token can answer. */
export function agentProof(token, nonce) {
  return createHmac("sha256", sha256(token)).update(nonce).digest("hex");
}

export function cleanName(name) {
  return String(name || "")
    .replace(/[\p{Cc}\p{Cf}[\]]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
}

/**
 * Who may talk to the hub: paired browsers and the local agent.
 *
 * This is the only thing Twinjar writes to disk. It holds a hash of each
 * browser's token and the names of its accounts, never a cookie or a request.
 */
export class Registry {
  constructor(home, { now = Date.now } = {}) {
    this.now = now;
    this.file = join(home, "browsers.json");
    this.code = null;
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    this.agentToken = readOrCreateToken(join(home, "agent-token"));
    this.browsers = this.#read();
  }

  #read() {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(saved.browsers) ? saved.browsers : [];
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw new Error(
        `Could not read ${this.file}: ${error.message}. Fix or delete it, then pair again.`,
        { cause: error },
      );
    }
  }

  #save() {
    const partial = `${this.file}.${process.pid}`;
    writeFileSync(
      partial,
      `${JSON.stringify({ browsers: this.browsers }, null, 2)}\n`,
      { mode: 0o600 },
    );
    renameSync(partial, this.file);
  }

  isAgent(token) {
    return sameText(token, this.agentToken);
  }

  /** The same kind of proof as prove(), for the command line and agents. */
  proveToAgent(nonce) {
    return agentProof(this.agentToken, nonce);
  }

  /** A new code replaces the one before it. */
  createCode() {
    let text = "";
    for (let i = 0; i < CODE_LENGTH; i++) {
      text += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    }
    this.code = {
      text,
      expiresAt: this.now() + CODE_LIFETIME_MS,
      attempts: CODE_ATTEMPTS,
    };
    return {
      code: `${text.slice(0, 4)}-${text.slice(4)}`,
      expiresAt: this.code.expiresAt,
    };
  }

  /** Trade a code for a token. The token is returned once and stored hashed. */
  pair(code, name) {
    const typed = String(code || "")
      .replace(/[\s-]/g, "")
      .toUpperCase();
    const live = this.code && this.code.expiresAt > this.now();
    if (!live || !sameText(typed, this.code.text)) {
      if (live && --this.code.attempts <= 0) this.code = null;
      throw new HubError(
        400,
        "That code is wrong or has expired. Ask for a new one.",
      );
    }
    this.code = null;
    const token = randomBytes(32).toString("base64url");
    const browser = {
      id: randomUUID(),
      name: cleanName(name) || "Browser",
      key: sha256(token),
      pairedAt: new Date(this.now()).toISOString(),
      accounts: {},
    };
    this.browsers.push(browser);
    this.#save();
    return { token, id: browser.id };
  }

  browserFor(token) {
    if (!token) return null;
    const key = sha256(token);
    return this.browsers.find((browser) => sameText(browser.key, key)) || null;
  }

  /**
   * Proof that this is the hub the browser paired with, given before the
   * browser sends anything. Another program on the same port can't produce it.
   */
  prove(id, nonce) {
    const browser = this.browsers.find((item) => item.id === id);
    if (!browser) return null;
    return createHmac("sha256", browser.key).update(nonce).digest("hex");
  }

  forget(id) {
    this.browsers = this.browsers.filter((browser) => browser.id !== id);
    this.#save();
  }

  /**
   * The name of one account (a browser and one of its cookie jars). Names are
   * unique, because agents refer to accounts by name.
   */
  nameAccount(browser, jar, wanted) {
    const taken = new Set(RESERVED_NAMES);
    for (const other of this.browsers) {
      for (const [otherJar, account] of Object.entries(other.accounts)) {
        if (other.id === browser.id && otherJar === jar) continue;
        taken.add(account.name.toLowerCase());
      }
    }
    const current = browser.accounts[jar];
    const custom = cleanName(wanted);
    let name;
    if (custom) {
      name = custom;
      for (let n = 2; taken.has(name.toLowerCase()); n++) {
        name = `${custom} ${n}`;
      }
    } else if (current?.automatic) {
      name = current.name;
    } else {
      name = nextLetter(taken);
    }
    if (current?.name !== name || current?.automatic !== !custom) {
      browser.accounts[jar] = { name, automatic: !custom };
      this.#save();
    }
    return name;
  }
}

function nextLetter(taken) {
  for (let i = 0; ; i++) {
    const suffix = i < 26 ? String.fromCharCode(65 + i) : String(i + 1);
    const name = `Account ${suffix}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

function readOrCreateToken(file) {
  try {
    // "wx": two hubs starting at the same moment must agree on one token.
    writeFileSync(file, `${randomBytes(32).toString("base64url")}\n`, {
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const token = readFileSync(file, "utf8").trim();
  if (token.length < 32) {
    throw new Error(`${file} is damaged. Delete it and start again.`);
  }
  return token;
}
