import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const EXTENSION_DIR = join(ROOT, "extension");
export const VERSION = JSON.parse(
  readFileSync(join(ROOT, "package.json"), "utf8"),
).version;

export const DEFAULT_PORT = 47321;

/** Settings come from the environment, so tests and several setups can coexist. */
export function loadConfig(env = process.env) {
  const port = env.TWINJAR_PORT ? Number(env.TWINJAR_PORT) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("TWINJAR_PORT must be a port number.");
  }
  return {
    home: env.TWINJAR_HOME || join(homedir(), ".twinjar"),
    port,
    sendsPerMinute: Number(env.TWINJAR_SENDS_PER_MINUTE) || 60,
    idleHours: Number(env.TWINJAR_IDLE_HOURS) || 12,
  };
}
