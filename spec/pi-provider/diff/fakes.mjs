// Test doubles for the differential adapters: a fake Pi child process that speaks Pi's JSONL
// RPC, manual timers for the waits the model names, and a minimal second provider for a
// provider switch. Everything else is the real code.
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { PassThrough, Writable } from "node:stream";

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

// ---------------------------------------------------------------- Manual timers
// The model makes three waits explicit:
//   stop    JsonlRpcProcess's 5 s timeout of a stop request (clear_queue, abort)
//   ack     the manager's 15 s wait for an interrupt answer or settlement
//   settle  the manager's 2 s wait for settlement after the interrupt answered
// Those timers never fire on their own. The adapter fires them when the model says so. Every
// other timer is real.
export class ManualTimers {
  constructor() {
    this.timers = [];
    this.nextId = 1;
  }

  classify(ms, stack) {
    if (stack.includes("jsonl-rpc-process") && ms === 5000) return "stop";
    if (stack.includes("waitWithTimeout")) {
      if (ms === 2000) return "settle";
      if (ms === 15000) return "ack";
    }
    return null;
  }

  install() {
    const timers = this;
    globalThis.setTimeout = function setTimeout(callback, ms, ...args) {
      const kind = timers.classify(ms, new Error().stack ?? "");
      if (!kind) {
        if (process.env.PI_DIFF_TIMERS && ms >= Number(process.env.PI_DIFF_TIMERS))
          console.log("timer", ms, (new Error().stack ?? "").split("\n").slice(2, 7).join(" | "));
        return realSetTimeout(callback, ms, ...args);
      }
      const timer = {
        id: timers.nextId++,
        kind,
        callback,
        args,
        active: true,
        ref() {
          return timer;
        },
        unref() {
          return timer;
        },
        hasRef() {
          return true;
        },
        refresh() {
          return timer;
        },
        [Symbol.toPrimitive]() {
          return timer.id;
        },
      };
      timers.timers.push(timer);
      return timer;
    };
    globalThis.clearTimeout = function clearTimeout(timer) {
      if (timer && typeof timer === "object" && timers.timers.includes(timer)) {
        timer.active = false;
        return;
      }
      realClearTimeout(timer);
    };
  }

  reset() {
    for (const timer of this.timers) timer.active = false;
    this.timers = [];
  }

  active(kind) {
    return this.timers.filter((timer) => timer.active && timer.kind === kind);
  }

  // Fire the index-th active timer of a kind, oldest first.
  fire(kind, index = 0) {
    const timer = this.active(kind)[index];
    if (!timer) return false;
    timer.active = false;
    timer.callback(...timer.args);
    return true;
  }
}

// "extra" when the real side has more entries, "missing" when fewer, else "different".
export function sizeKind(model, real) {
  if (real.length > model.length) return "extra";
  if (real.length < model.length) return "missing";
  return "different";
}

// Let promise chains, stream callbacks and setImmediate work run.
export async function flush(rounds = 40) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => realSetTimeout(resolve, 2));
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

// Wait, in real time, until a condition holds.
export async function until(condition, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  return true;
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// A promise whose state can be read synchronously.
export function track(promise) {
  const tracked = { state: "pending", value: undefined, error: undefined };
  promise.then(
    (value) => {
      tracked.state = "resolved";
      tracked.value = value;
      return undefined;
    },
    (error) => {
      tracked.state = "rejected";
      tracked.error = error;
      return undefined;
    },
  );
  return tracked;
}

// ---------------------------------------------------------------- Fake Pi
// The Pi child process behind JsonlRpcProcess. Requests the model controls (prompt,
// clear_queue, abort) wait for the adapter to answer them. Everything else is answered at once.
export class FakePiChild extends EventEmitter {
  constructor() {
    super();
    this.pid = undefined;
    this.exitCode = null;
    this.signalCode = null;
    this.signals = [];
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.requests = { prompt: [], clear_queue: [], abort: [] };
    this.streaming = false;
    let buffer = "";
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        buffer += chunk.toString();
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim()) this.receive(JSON.parse(line));
          newline = buffer.indexOf("\n");
        }
        callback();
      },
    });
  }

  get exited() {
    return this.exitCode !== null || this.signalCode !== null;
  }

  receive(command) {
    const held = this.requests[command.type];
    if (held) {
      held.push({ id: command.id, command, answered: false });
      return;
    }
    this.respond(command.id, command.type, this.answer(command));
  }

  answer(command) {
    switch (command.type) {
      case "get_state":
        return {
          model: null,
          thinkingLevel: "medium",
          isStreaming: this.streaming,
          isCompacting: false,
          autoCompactionEnabled: true,
          sessionFile: "/tmp/pi-provider-diff-session.jsonl",
          sessionId: "pi-diff-session",
          messageCount: 0,
          pendingMessageCount: 0,
        };
      case "get_commands":
        return { commands: [] };
      case "get_available_models":
        return { models: [] };
      case "get_session_stats":
        return {};
      default:
        return {};
    }
  }

  respond(id, command, data, error) {
    if (this.exited) return;
    this.send(
      error
        ? { type: "response", id, command, success: false, error }
        : { type: "response", id, command, success: true, data },
    );
  }

  send(frame) {
    if (this.exited) return;
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  // The index-th request of a kind (0-based), in the order Paseo sent them.
  request(kind, index) {
    return this.requests[kind][index];
  }

  answerRequest(kind, index, data, error) {
    const request = this.request(kind, index);
    if (!request || request.answered) throw new Error(`No open ${kind} request #${index + 1}`);
    request.answered = true;
    this.respond(request.id, kind, data, error);
  }

  // Paseo stopped waiting for the request (it timed out). Pi never answers it.
  abandon(kind, index) {
    const request = this.request(kind, index);
    if (request) request.answered = true;
  }

  pending() {
    const open = [];
    for (const kind of Object.keys(this.requests))
      this.requests[kind].forEach((request, index) => {
        if (!request.answered) open.push(`${kind}:${index + 1}`);
      });
    return open.sort();
  }

  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    if (!this.exited) {
      this.signalCode = signal;
      setImmediate(() => this.emit("exit", null, signal));
    }
    return true;
  }

  crash() {
    if (this.exited) return;
    this.exitCode = 1;
    this.emit("exit", 1, null);
  }
}

// ---------------------------------------------------------------- Switch target
// A provider with nothing to run, so a switch can land on it.
const TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
};

class TargetSession {
  constructor(config, provider) {
    this.config = config;
    this.provider = provider;
    this.capabilities = TEST_CAPABILITIES;
    this.id = randomUUID();
    this.subscribers = new Set();
  }
  async run() {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }
  async startTurn() {
    return { turnId: randomUUID() };
  }
  subscribe(callback) {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }
  async *streamHistory() {}
  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
  }
  async getAvailableModes() {
    return [];
  }
  async getCurrentMode() {
    return null;
  }
  async setMode() {}
  getPendingPermissions() {
    return [];
  }
  async respondToPermission() {}
  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }
  async interrupt() {}
  async close() {}
}

export class TargetClient {
  constructor(provider = "codex") {
    this.provider = provider;
    this.capabilities = TEST_CAPABILITIES;
  }
  async isAvailable() {
    return true;
  }
  async createSession(config) {
    return new TargetSession(config, this.provider);
  }
  async fetchCatalog() {
    return {
      models: [{ provider: this.provider, id: "m", label: "M", isDefault: true }],
      modes: [],
    };
  }
  async resumeSession(_handle, config) {
    return new TargetSession(config ?? {}, this.provider);
  }
}
