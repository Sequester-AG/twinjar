const DELAY_MS = 600;
const BATCH_REQUESTS = 100;
const BATCH_CHARS = 8_000_000;
const MAX_QUEUED = 2000;
const MAX_QUEUED_CHARS = 50_000_000;

/**
 * Keeps the hub up to date. State and sessions are sent whole whenever they
 * change, traffic in batches. When the hub is away everything waits, and when it
 * comes back empty (it keeps nothing on disk) everything is sent again.
 */
export class Sync {
  /**
   * readState() → { access, jars: [{ jar, sites, … }] }
   * readSession(jar) → { cookies, tokens }
   */
  constructor({ hub, readState, readSession, onResult }) {
    this.hub = hub;
    this.readState = readState;
    this.readSession = readSession;
    this.onResult = onResult;
    this.queue = [];
    this.queuedChars = 0;
    this.batch = null;
    this.dropped = 0;
    this.stateSent = "";
    this.sessionSent = {};
    this.boot = "";
    this.timer = null;
    this.running = null;
    this.again = false;
    this.stopped = false;
  }

  addRequest(jar, request) {
    const text = JSON.stringify(request);
    this.queue.push({ jar, text });
    this.queuedChars += text.length;
    while (
      this.queue.length > MAX_QUEUED ||
      this.queuedChars > MAX_QUEUED_CHARS
    ) {
      this.queuedChars -= this.queue.shift().text.length;
      this.dropped++;
    }
    this.soon();
  }

  soon() {
    if (this.stopped) return;
    this.timer ||= setTimeout(() => {
      this.timer = null;
      this.now();
    }, DELAY_MS);
  }

  /** One pass at a time; a change during a pass starts another one after it. */
  now() {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.#pass()
      .then(
        () => this.onResult(null),
        (error) => this.onResult(error),
      )
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.soon();
        }
      });
    return this.running;
  }

  async #pass() {
    if (this.stopped) return;
    const boot = await this.hub.verify();
    if (boot !== this.boot) {
      this.boot = boot;
      this.stateSent = "";
      this.sessionSent = {};
    }
    const state = await this.readState();
    const stateText = JSON.stringify(state);
    if (stateText !== this.stateSent) {
      const { names } = await this.hub.call("PUT", "/browser/state", state);
      this.names = names;
      this.stateSent = stateText;
      // Sites may have come or gone, and the hub dropped what they covered.
      this.sessionSent = {};
    }
    for (const { jar } of state.jars) {
      const session = await this.readSession(jar);
      const text = JSON.stringify(session);
      if (text === this.sessionSent[jar]) continue;
      await this.hub.call("PUT", "/browser/session", { jar, ...session });
      this.sessionSent[jar] = text;
    }
    while (this.waiting) await this.#sendBatch();
    if (this.hub.boot && this.hub.boot !== this.boot) this.again = true;
  }

  /** A batch keeps its id and contents until the hub has it, so a retry after a
   * lost answer is recognised and stored once. */
  async #sendBatch() {
    this.batch ||= this.#takeBatch();
    const { id, jar, items } = this.batch;
    await this.hub.call("POST", "/browser/traffic", {
      batch: id,
      jar,
      requests: items.map((text) => JSON.parse(text)),
    });
    this.batch = null;
  }

  #takeBatch() {
    const [{ jar }] = this.queue;
    const items = [];
    let chars = 0;
    while (this.queue[0]?.jar === jar && items.length < BATCH_REQUESTS) {
      const { text } = this.queue[0];
      if (items.length && chars + text.length > BATCH_CHARS) break;
      this.queue.shift();
      items.push(text);
      chars += text.length;
    }
    this.queuedChars -= chars;
    return { id: crypto.randomUUID(), jar, items };
  }

  get waiting() {
    return this.queue.length + (this.batch?.items.length || 0);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.queue = [];
    this.batch = null;
  }
}
