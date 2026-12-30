// Differential adapter for turns, Stop, archive and the provider switch. Replays model traces
// against a real AgentManager with the real PiRpcAgentClient, PiRpcAgentSession, PiCliRuntime
// and JsonlRpcProcess. Only the Pi child process is fake (fakes.mjs): it speaks Pi's JSONL RPC
// and holds prompt, clear_queue and abort until the trace answers them. Stop goes through
// cancelAgentRun, a replacing send through replaceAgentRun, archive through archiveAgentCommand
// (lifecycle-command.ts), and the switch through switchAgentProvider to a second, fake provider.
//
// Each move becomes the matching real action:
//   send            manager.streamAgent
//   replace         manager.replaceAgentRun, then its stream
//   cancel          manager.cancelAgentRun
//   archive         archiveAgentCommand
//   switchStart     manager.switchAgentProvider, held inside admitFirstTurn (the reservation)
//   switchFinish    releases it
//   ackTimeout      fires the manager's 15 s wait of that cancel call
//   settleTimeout   fires the manager's 2 s settlement wait of that cancel call
//   stopTimeout     fires JsonlRpcProcess's 5 s timer of the oldest stop request
//   piAccept        answers the turn's prompt (agent_start and turn_start first when started)
//   piAutoStart     agent_start and turn_start without a prompt
//   piEnd           agent_end, normal or with an error
//   piSettle        agent_settled
//   piClear         answers clear_queue
//   piAbort         agent_end aborted if a run is going, agent_settled if the model sends it
//                   first, then the abort answer
//   piRejectStop    answers clear_queue or abort with an error
//   piCrash         the child exits with code 1
//
// After every step the adapter compares the turn, the terminal events, the exit, Pi's
// liveness and retirement, the unanswered requests, the manager's in-flight run, every cancel
// call's answer, the status of the manager's interrupt for the run, the replacement's outcome,
// and the archive and switch outcomes. Moves are read from the state before and after, so
// scenario traces replay too.
//
// A known mismatch (listed in expected.json) does not end the trace. It opens a window: the moves
// still run on the real code, but nothing is compared until both sides agree again on every
// field except the terminal events. Then the window closes, and from there on the trace is
// compared as before, except for what the window touched: the terminal events before it, the
// requests and cancel calls that were open during it, and an archive, switch or replacement
// that ran during it. A move that cannot run on the real side, a missing timer or a request
// the model answers that only existed during the window ends the trace quietly, since the
// difference comes from the known mismatch. An unknown mismatch ends the trace.
//
// PI_DIFF_DEBUG=1 prints the real session's turn, epoch and interruption after every step.
// PI_DIFF_TIMERS=<ms> (fakes.mjs) prints where every real timer of at least that length starts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import {
  FakePiChild,
  ManualTimers,
  TargetClient,
  deferred,
  flush,
  sizeKind,
  track,
  until,
} from "./fakes.mjs";

export const name = "turns";
const focusStep = "turnStep";
export { focusStep as step };
export const traces = 400;
export const maxSteps = 30;
export const scenarios = true;
// Rare states, reached on purpose: each witness run writes traces that end in its state.
export const witnesses = [
  { invariant: "w_deferred", step: "turnStep" },
  { invariant: "w_interruptFailed", step: "turnStep" },
  { invariant: "w_retired", step: "turnStep" },
  { invariant: "w_secondRun", step: "calmStep" },
  { invariant: "w_secondRunAborted", step: "turnStep", samples: 4000 },
  { invariant: "w_secondRunRetired", step: "turnStep", samples: 4000 },
  { invariant: "w_replaceWaited", step: "calmStep" },
  { invariant: "w_replaceRefused", step: "turnStep" },
  { invariant: "w_replaceFailed", step: "turnStep" },
  { invariant: "w_refusedReplaceCompleted", step: "runStep", samples: 4000, seeds: 2 },
];

const MOVES = new Set([
  "send",
  "replace",
  "cancel",
  "archive",
  "ackTimeout",
  "settleTimeout",
  "switchStart",
  "switchFinish",
  "piAccept",
  "piAutoStart",
  "piEnd",
  "piSettle",
  "piClear",
  "piAbort",
  "piRejectStop",
  "stopTimeout",
  "piCrash",
]);

const RPC_KIND = { RpcPrompt: "prompt", RpcClear: "clear_queue", RpcAbort: "abort" };
const TERMS = {
  turn_completed: "TermCompleted",
  turn_canceled: "TermCanceled",
  turn_failed: "TermFailed",
};

function slotKey(slot) {
  if (slot === "NoSlot") return "none";
  return slot.tag === "TurnSlot" ? `T${slot.value}` : `A${slot.value}`;
}
const rpcKey = (rpc) => `${RPC_KIND[rpc.tag]}:${rpc.value}`;
const phaseTag = (phase) => (typeof phase === "string" ? phase : phase.tag);
const phaseRun = (phase) => (typeof phase === "string" ? 0 : phase.value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function resultKey(result) {
  if (typeof result === "string") return result;
  return `ResRefused(${result.value})`;
}

function realResult(tracked) {
  if (!tracked) return "ResNone";
  if (tracked.state === "pending") return "ResPending";
  if (tracked.state === "rejected")
    return `threw: ${String(tracked.error?.message ?? tracked.error)}`;
  const value = tracked.value;
  switch (value.status) {
    case "settled":
      return "ResSettled";
    case "not_running":
      return "ResNotRunning";
    case "in_progress":
      return "ResInProgress";
    case "refused":
      return /switching providers/.test(String(value.error?.message ?? value.error))
        ? "ResRefused(ReasonSwitching)"
        : "ResRefused(ReasonInterruptFailed)";
    default:
      return `unknown:${value.status}`;
  }
}

// A move that cannot follow the model because of an earlier known mismatch.
class Desync extends Error {}

function realReplace(replacement) {
  if (!replacement) return "RepNone";
  const { tracked } = replacement;
  if (tracked.state === "pending") return "RepWaiting";
  if (tracked.state === "rejected")
    return tracked.error?.name === "AgentRunCancellationError"
      ? "RepRefused"
      : `threw: ${String(tracked.error?.message ?? tracked.error)}`;
  return replacement.stream === "failed" ? "RepFailed" : "RepDone";
}

// The manager's interrupt of the current run: none, pending, acknowledged or failed.
function interruptKey(after) {
  if (after.mgr.intr === 0) return "none";
  const stage = after.ses.intrs[String(after.mgr.intr)]?.stage ?? "INone";
  return (
    { IClearing: "pending", IAborting: "pending", IAcked: "acknowledged", IFailed: "failed" }[
      stage
    ] ?? "none"
  );
}

function archKey(arch) {
  return typeof arch === "string" ? arch : "ArchCancelling";
}

function realArch(tracked) {
  if (!tracked) return "ArchNone";
  if (tracked.state === "pending") return "ArchCancelling";
  return tracked.state === "resolved" ? "ArchDone" : "ArchRefused";
}

const assistant = (extra) => ({ role: "assistant", content: [], ...extra });

let shared;

// One context for every adapter that replays through this file (turns and archive).
export async function setup() {
  if (shared) return shared;
  // Never touch the developer's Paseo home.
  process.env.PASEO_HOME = mkdtempSync(join(tmpdir(), "pi-provider-diff-home-"));
  const timers = new ManualTimers();
  timers.install();
  const src = new URL("../../../packages/server/src/server/agent/", import.meta.url).href;
  const modules = {
    ...(await import(`${src}agent-manager.ts`)),
    ...(await import(`${src}agent-storage.ts`)),
    ...(await import(
      new URL("../../../packages/server/src/server/database/index.ts", import.meta.url),
    )),
    ...(await import(`${src}lifecycle-command.ts`)),
    ...(await import(`${src}providers/pi/agent.ts`)),
    ...(await import(`${src}providers/pi/cli-runtime.ts`)),
  };
  shared = { timers, modules, logger: pino({ level: "silent" }) };
  return shared;
}

// The prompt Pi answered. When the answer also ends an archive, Pi stops in the same step and
// every request goes away, so take the prompt whose turn ended then.
function acceptedPrompt(before, after, prompts) {
  if (prompts.length <= 1) return prompts[0];
  const ended = new Set(
    after.ses.terms.slice(before.ses.terms.length).map(([slot]) => slotKey(slot)),
  );
  return prompts.find((rpc) => ended.has(`T${rpc.value}`)) ?? prompts[0];
}

class Replay {
  constructor(context) {
    this.context = context;
    this.mismatches = [];
    this.covered = new Set();
    this.children = [];
    this.turnIds = new Map();
    this.terms = [];
    this.cancels = new Map();
    this.archive = null;
    this.switching = null;
    this.replacement = null;
    this.gate = deferred();
    this.admitted = false;
    this.holdSwitchClose = false;
    // Model request -> index of the real request of that kind.
    this.requestIndex = new Map();
    this.seen = { prompt: 0, clear_queue: 0, abort: 0 };
    // After a known mismatch: whether the window is open, and what it touched.
    this.window = false;
    this.windows = 0;
    this.resyncs = 0;
    this.comparedAfter = 0;
    this.desynced = false;
    this.termOffsets = { model: 0, real: 0 };
    this.excluded = {
      model: new Set(),
      real: new Set(),
      cancels: new Set(),
      archive: false,
      switch: false,
      replace: false,
    };
  }

  get child() {
    return this.children.at(-1);
  }

  async start() {
    const { modules, logger, timers } = this.context;
    const started = Date.now();
    timers.reset();
    this.dir = mkdtempSync(join(tmpdir(), "pi-provider-diff-"));
    const runtime = new modules.PiCliRuntime({
      logger,
      command: ["pi"],
      spawnProcess: () => {
        const child = new FakePiChild();
        this.children.push(child);
        return child;
      },
    });
    this.database = modules.openDaemonDatabase({
      path: join(this.dir, "paseo.db"),
      modules: [modules.agentStorageSchema],
      logger,
    });
    this.storage = new modules.AgentStorage(join(this.dir, "agents"), logger, {
      database: this.database,
    });
    await this.storage.initialize();
    this.manager = new modules.AgentManager({
      clients: {
        // The availability check runs `<command> --version`. Node answers it at once, and no
        // real Pi binary is needed.
        pi: new modules.PiRpcAgentClient({
          logger,
          runtime,
          runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
        }),
        codex: new TargetClient("codex"),
      },
      registry: this.storage,
      logger,
    });
    const agent = await this.manager.createAgent({ provider: "pi", cwd: this.dir }, undefined, {
      workspaceId: undefined,
    });
    this.agentId = agent.id;
    this.session = this.manager.getAgent(agent.id).session;
    const closeSession = this.session.close.bind(this.session);
    this.session.close = async (...args) => {
      if (this.holdSwitchClose) {
        this.admitted = true;
        await this.gate.promise;
      }
      return closeSession(...args);
    };
    if (process.env.PI_DIFF_DEBUG) console.log("createAgent", Date.now() - started, "ms");
    this.session.subscribe((event) => {
      if (TERMS[event.type]) this.terms.push({ turnId: event.turnId, term: TERMS[event.type] });
    });
    await flush();
  }

  async stop() {
    this.gate.resolve();
    this.database.close();
    try {
      rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      console.warn(`could not remove ${this.dir}: ${error.code}`);
    }
  }

  mismatch(rule, step, detail) {
    this.mismatches.push({ rule, step: step.index, move: step.move, detail });
  }

  // A move found the real side unable to follow. After a known mismatch that is a consequence of
  // it, otherwise a mismatch of its own.
  trouble(rule, step, detail) {
    if (this.windows > 0) throw new Desync(rule);
    this.mismatch(rule, step, detail);
  }

  // ------------------------------------------------------------ Mapping
  realSlot() {
    if (this.session.closed) return "none";
    const id = this.session.activeTurnId ?? this.session.autonomousTurnId ?? null;
    if (id === null) return "none";
    return this.turnIds.get(id) ?? `unknown:${id}`;
  }

  learnTurn(model) {
    const id = this.session.activeTurnId ?? this.session.autonomousTurnId ?? null;
    // A model turn belongs to one real turn. A window can leave the two sides on different ones.
    const taken = [...this.turnIds.values()].includes(model);
    if (id !== null && !this.turnIds.has(id) && model !== "none" && !taken)
      this.turnIds.set(id, model);
  }

  realTerms() {
    return this.terms.map(({ turnId, term }) => [
      this.turnIds.get(turnId) ?? `unknown:${turnId}`,
      term,
    ]);
  }

  // Pair the requests the model sent in this step with the ones the real code sent.
  pairRequests(before, after) {
    const old = new Set(before.pi.rpcs.map(rpcKey));
    for (const rpc of after.pi.rpcs) {
      const key = rpcKey(rpc);
      if (old.has(key) || this.requestIndex.has(key)) continue;
      const kind = RPC_KIND[rpc.tag];
      this.requestIndex.set(key, this.seen[kind]);
      this.seen[kind] += 1;
    }
  }

  requestOf(rpc) {
    return this.requestIndex.get(rpcKey(rpc));
  }

  realPending() {
    const reverse = new Map(
      [...this.requestIndex].map(([key, index]) => [`${key.split(":")[0]}:${index}`, key]),
    );
    if (!this.child || this.child.exited) return [];
    return this.child
      .pending()
      .filter((entry) => !this.excluded.real.has(entry))
      .map((entry) => {
        const [kind, number] = entry.split(":");
        return reverse.get(`${kind}:${Number(number) - 1}`) ?? `${kind}:real${number}`;
      })
      .sort();
  }

  // ------------------------------------------------------------ Moves
  async perform(entry) {
    const handler = MOVE_HANDLERS[entry.move];
    if (!handler) throw new Error(`Unknown move ${entry.move}`);
    const { before, state: after } = entry;
    // An archive that completes in the same step closes the session and drops every request,
    // so pick the answered one by its kind.
    const gone = before.pi.rpcs.filter((rpc) => !after.pi.rpcs.some((x) => same(x, rpc)));
    const io = {
      entry,
      before,
      after,
      child: this.child,
      timers: this.context.timers,
      dropped: (...tags) => gone.filter((rpc) => tags.includes(rpc.tag)),
      answer: (rpc, data, error) => {
        // A request open during a window may have no real counterpart, or another one.
        if (this.excluded.model.has(rpcKey(rpc)) && !this.window) throw new Desync(rpcKey(rpc));
        this.child.answerRequest(RPC_KIND[rpc.tag], this.requestOf(rpc), data, error);
      },
    };
    await handler.call(this, io);
  }

  async send({ before, after }) {
    const stream = this.manager.streamAgent(this.agentId, `turn ${before.mgr.nextTurn}`);
    (async () => {
      for await (const event of stream) void event;
    })().catch(() => undefined);
    await flush();
    this.learnTurn(slotKey(after.ses.turn));
  }

  async replace({ before }) {
    const replacement = { stream: "none", tracked: null };
    this.replacement = replacement;
    const started = this.manager
      .replaceAgentRun(this.agentId, `replace ${before.mgr.nextTurn}`)
      .then((iterator) => {
        replacement.stream = "running";
        (async () => {
          for await (const event of iterator) void event;
        })().then(
          () => {
            replacement.stream = "done";
            return undefined;
          },
          (error) => {
            replacement.stream = "failed";
            replacement.error = error;
          },
        );
        return iterator;
      });
    replacement.tracked = track(started);
    await flush();
  }

  // Fire the manager wait of the cancel call the model timed out.
  fireWait({ entry, before, after, timers }, phase, kind) {
    // Cancel calls open during a window may hold real timers the model has no waiter for.
    const open = (w) =>
      before.mgr.waiters[String(w)]?.result === "ResPending" ||
      this.cancels.get(w)?.state === "pending";
    if ([...this.excluded.cancels].some(open)) throw new Desync(`${kind}-wait`);
    const waiting = Object.entries(before.mgr.waiters)
      .filter(([, w]) => w.phase === phase && w.result === "ResPending")
      .map(([w]) => Number(w))
      .sort((a, b) => a - b);
    const fired = Object.entries(after.mgr.waiters).find(
      ([w, x]) => waiting.includes(Number(w)) && x.result !== "ResPending",
    );
    const index = waiting.indexOf(Number(fired?.[0]));
    if (!timers.fire(kind, index)) this.trouble(`${kind}-wait-missing`, entry, { index });
  }

  async switchStart() {
    this.holdSwitchClose = true;
    this.switching = track(
      this.manager.switchAgentProvider(this.agentId, {
        toProvider: "codex",
        prompt: "continue",
        messageId: "switch-1",
      }),
    );
    await until(() => this.admitted || this.switching.state !== "pending");
  }

  async switchFinish() {
    this.holdSwitchClose = false;
    this.gate.resolve();
    await until(() => this.switching.state !== "pending");
  }

  accept({ before, after, child, dropped, answer }) {
    const started =
      phaseTag(before.pi.phase) === "PiIdle" && phaseTag(after.pi.phase) === "PiRunning";
    const queued = after.pi.queued.length > before.pi.queued.length;
    if (started) {
      child.send({ type: "agent_start" });
      child.send({ type: "turn_start" });
    }
    let disposition = "handled";
    if (started) disposition = "started";
    else if (queued) disposition = "queued";
    answer(acceptedPrompt(before, after, dropped("RpcPrompt")), { disposition });
  }

  end({ before, after, child }) {
    const kind = after.pi.endKind[String(phaseRun(before.pi.phase))];
    const message =
      kind === "EndError"
        ? assistant({ stopReason: "error", errorMessage: "model failed" })
        : assistant({ content: [{ type: "text", text: "done" }], stopReason: "stop" });
    child.send({ type: "agent_end", messages: [message], willRetry: false });
  }

  abort({ before, after, child, dropped, answer }) {
    if (phaseTag(before.pi.phase) === "PiRunning")
      child.send({
        type: "agent_end",
        messages: [assistant({ stopReason: "aborted" })],
        willRetry: false,
      });
    if (phaseTag(before.pi.phase) !== "PiIdle" && phaseTag(after.pi.phase) === "PiIdle")
      child.send({ type: "agent_settled" });
    answer(dropped("RpcAbort")[0], {});
  }

  stopTimeout({ entry, before, child, timers, dropped }) {
    // A stop request open during a window may still hold a real timer, so the oldest one may
    // belong to another request.
    const stale =
      before.pi.rpcs.some((rpc) => this.excluded.model.has(rpcKey(rpc))) ||
      child.pending().some((pending) => this.excluded.real.has(pending));
    if (stale) throw new Desync("stop-timer");
    if (!timers.fire("stop", 0)) this.trouble("stop-timer-missing", entry, {});
    // A request that timed out is no longer awaited. Pi never answers it.
    for (const rpc of dropped("RpcClear", "RpcAbort"))
      child.abandon(RPC_KIND[rpc.tag], this.requestOf(rpc));
  }

  debug(step) {
    const s = this.session;
    console.log(
      step.index,
      step.move,
      JSON.stringify({
        active: s.activeTurnId && this.turnIds.get(s.activeTurnId),
        auto: s.autonomousTurnId && this.turnIds.get(s.autonomousTurnId),
        started: s.activeTurnStarted,
        epoch: s.runAdmissionEpoch,
        interrupting: s.interruptingTurn,
        pending: this.child.pending(),
        terms: this.realTerms(),
      }),
    );
  }

  // ------------------------------------------------------------ Comparison
  async settleExpected(after) {
    const waits = [];
    for (const [w, x] of Object.entries(after.mgr.waiters)) {
      const tracked = this.cancels.get(Number(w));
      if (tracked && x.result !== "ResPending" && x.result !== "ResNone") waits.push(tracked);
    }
    if (this.archive && archKey(after.mgr.arch) !== "ArchCancelling") waits.push(this.archive);
    if (this.replacement && after.mgr.replacing !== "RepWaiting")
      waits.push(this.replacement.tracked);
    // In a window the real side may never get there, and nothing is compared anyway.
    await until(
      () => waits.every((tracked) => tracked.state !== "pending"),
      this.window ? 0 : 2000,
    );
    await flush();
  }

  // The status of the interrupt the manager keeps for the tracked run (runInterrupts).
  realInterrupt() {
    const run = this.manager.runs.getRun(this.agentId);
    if (!run) return "none";
    return this.manager.runInterrupts.get(run.settledPromise)?.status ?? "none";
  }

  realSwitch() {
    if (this.switching?.state === "resolved") return "SwDone";
    return this.admitted ? "SwReserved" : "SwFailed";
  }

  // Every field that differs. `withTerms` false leaves out the terminal events, to find out
  // whether a window can close.
  compare(step, withTerms = true) {
    const after = step.state;
    const out = [];
    const check = (field, model, real) => {
      if (!same(model, real)) out.push({ field, model, real });
    };
    const live = !after.ses.closed;
    if (live) {
      this.learnTurn(slotKey(after.ses.turn));
      if (withTerms)
        check(
          "terminals",
          after.ses.terms
            .slice(this.termOffsets.model)
            .map(([slot, term]) => [slotKey(slot), term]),
          this.realTerms().slice(this.termOffsets.real),
        );
      check("turn", slotKey(after.ses.turn), this.realSlot());
      check(
        "exit",
        after.ses.exit,
        { null: "ExitNone", unexpected: "ExitUnexpected", stopped: "ExitStopped" }[
          String(this.session.runtimeExit)
        ],
      );
      check("pi-alive", after.pi.alive, !this.child.exited);
      check(
        "requests",
        after.pi.rpcs
          .map(rpcKey)
          .filter((key) => !this.excluded.model.has(key))
          .sort(),
        this.realPending(),
      );
    }
    check("retired", after.pi.retired, this.child.signals.includes("SIGKILL"));
    const inFlight = after.mgr.active !== "NoSlot" || after.mgr.switching === "SwReserved";
    const realInFlight =
      (this.manager.getAgent(this.agentId)
        ? this.manager.hasInFlightRun(this.agentId)
        : false) || this.switching?.state === "pending";
    check("in-flight", inFlight, realInFlight);
    if (this.manager.getAgent(this.agentId) && after.mgr.active !== "NoSlot")
      check("interrupt", interruptKey(after), this.realInterrupt());
    for (const [w, x] of Object.entries(after.mgr.waiters)) {
      const tracked = this.cancels.get(Number(w));
      if (tracked && !this.excluded.cancels.has(Number(w)))
        check(`cancel-${w}`, resultKey(x.result), realResult(tracked));
    }
    if (!this.excluded.archive) check("archive", archKey(after.mgr.arch), realArch(this.archive));
    if (after.mgr.switching !== "SwNone" && !this.excluded.switch)
      check("switch", after.mgr.switching, this.realSwitch());
    if (!this.excluded.replace)
      check("replace", after.mgr.replacing, realReplace(this.replacement));
    return out;
  }

  // ------------------------------------------------------------ Windows
  // Remember what is open on either side while a window is open.
  noteWindow(state) {
    for (const rpc of state.pi.rpcs) this.excluded.model.add(rpcKey(rpc));
    if (this.child && !this.child.exited)
      for (const entry of this.child.pending()) this.excluded.real.add(entry);
    for (const [w, x] of Object.entries(state.mgr.waiters))
      if (x.result === "ResPending" || this.cancels.get(Number(w))?.state === "pending")
        this.excluded.cancels.add(Number(w));
    if (archKey(state.mgr.arch) !== "ArchNone" || this.archive) this.excluded.archive = true;
    if (state.mgr.switching !== "SwNone" || this.switching) this.excluded.switch = true;
    if (state.mgr.replacing !== "RepNone" || this.replacement) this.excluded.replace = true;
  }

  openWindow(step) {
    this.window = true;
    this.windows++;
    this.noteWindow(step.before);
    this.noteWindow(step.state);
  }

  // Close the window once both sides agree on everything but the terminal events. Later
  // requests pair up from the requests both sides send next.
  tryClose(step) {
    this.noteWindow(step.state);
    if (this.compare(step, false).length) return;
    this.window = false;
    this.resyncs++;
    this.termOffsets = { model: step.state.ses.terms.length, real: this.terms.length };
    for (const kind of Object.keys(this.seen)) this.seen[kind] = this.child.requests[kind].length;
  }
}

// The real action for each move. `this` is the Replay.
const MOVE_HANDLERS = {
  send: Replay.prototype.send,
  replace: Replay.prototype.replace,
  cancel({ before }) {
    this.cancels.set(before.mgr.nextCancel, track(this.manager.cancelAgentRun(this.agentId)));
  },
  archive() {
    const { modules, logger } = this.context;
    const dependencies = { agentManager: this.manager, agentStorage: this.storage, logger };
    this.archive = track(modules.archiveAgentCommand(dependencies, this.agentId));
  },
  ackTimeout(io) {
    this.fireWait(io, "WAck", "ack");
  },
  settleTimeout(io) {
    this.fireWait(io, "WSettle", "settle");
  },
  switchStart: Replay.prototype.switchStart,
  switchFinish: Replay.prototype.switchFinish,
  piAccept: Replay.prototype.accept,
  piAutoStart({ child }) {
    child.send({ type: "agent_start" });
    child.send({ type: "turn_start" });
  },
  piEnd: Replay.prototype.end,
  piSettle({ child }) {
    child.send({ type: "agent_settled" });
  },
  piClear({ dropped, answer }) {
    answer(dropped("RpcClear")[0], {});
  },
  piAbort: Replay.prototype.abort,
  piRejectStop({ dropped, answer }) {
    answer(dropped("RpcClear", "RpcAbort")[0], undefined, "Pi refused the request");
  },
  stopTimeout: Replay.prototype.stopTimeout,
  piCrash({ child }) {
    child.crash();
  },
};

// A cancel call's answer in a rule name: settled, pending, refused, ...
function answerName(result) {
  if (result.startsWith("threw")) return "threw";
  const answer = result
    .replace(/^Res/, "")
    .replace("Refused(ReasonInterruptFailed)", "Refused")
    .replace("Refused(ReasonSwitching)", "RefusedSwitching");
  return answer.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
}

// A rule names what differs and how, and the move that showed it. Terminal and request lists
// name which side has more entries, a cancel call the answer the model expects and the real one.
function ruleOf(diff, move) {
  if (diff.field.startsWith("cancel-"))
    return `cancel-${answerName(diff.model)}-not-${answerName(diff.real)}-after-${move}`;
  if (diff.field === "terminals" || diff.field === "requests")
    return `${diff.field}-${sizeKind(diff.model, diff.real)}-after-${move}`;
  return `${diff.field}-after-${move}`;
}

// The fields a known rule's entry allows in its step. Any other field that differs is a rule
// of its own.
function unexplained(rule, diffs, fields) {
  const allowed = fields?.get(rule);
  if (!allowed) return [];
  const kinds = new Set(diffs.map((diff) => diff.field.replace(/-\d+$/, "")));
  return [...kinds].filter((field) => !allowed.has(field)).map((field) => `${rule}+${field}`);
}

export async function replay(steps, context, options = {}) {
  const known = options.known ?? new Set();
  const run = new Replay(context);
  await run.start();
  let lastStep = 0;
  try {
    for (const step of steps.slice(1)) {
      if (!MOVES.has(step.move)) continue;
      run.covered.add(step.move);
      lastStep = step.index;
      if (run.window) run.noteWindow(step.before);
      try {
        await run.perform(step);
      } catch (error) {
        if (error instanceof Desync || run.windows > 0) {
          run.desynced = true;
          break;
        }
        run.mismatch(`action-failed-${step.move}`, step, {
          error: String(error?.message ?? error),
        });
        break;
      }
      await flush();
      run.pairRequests(step.before, step.state);
      await run.settleExpected(step.state);
      if (run.mismatches.length > run.windows) break;
      if (process.env.PI_DIFF_DEBUG) run.debug(step);
      if (run.window) {
        run.tryClose(step);
        continue;
      }
      if (run.windows > 0) run.comparedAfter++;
      const diffs = run.compare(step);
      if (diffs.length) {
        const rule = ruleOf(diffs[0], step.move);
        run.mismatch(rule, step, diffs);
        if (!known.has(rule)) break;
        const extra = unexplained(rule, diffs, options.fields);
        for (const other of extra) run.mismatch(other, step, diffs);
        if (extra.length) break;
        run.openWindow(step);
      }
    }
  } finally {
    await run.stop();
  }
  return {
    mismatches: run.mismatches,
    covered: [...run.covered],
    lastStep,
    resyncs: run.resyncs,
    comparedAfter: run.comparedAfter,
    desynced: run.desynced,
  };
}
