// Differential adapter for turns, Stop, archive and the provider switch. Replays model traces
// against a real AgentManager with the real PiRpcAgentClient, PiRpcAgentSession, PiCliRuntime
// and JsonlRpcProcess. Only the Pi child process is fake (fakes.mjs): it speaks Pi's JSONL RPC
// and holds prompt, clear_queue and abort until the trace answers them. Stop goes through
// cancelAgentRun, archive through archiveAgentCommand (lifecycle-command.ts), and the switch
// through switchAgentProvider to a second, fake provider.
//
// Each move becomes the matching real action:
//   send            manager.streamAgent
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
// call's answer, and the archive and switch outcomes. Moves are read from the state before and
// after, so scenario traces replay too.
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

const MOVES = new Set([
  "send",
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
    ...(await import(`${src}lifecycle-command.ts`)),
    ...(await import(`${src}providers/pi/agent.ts`)),
    ...(await import(`${src}providers/pi/cli-runtime.ts`)),
  };
  shared = { timers, modules, logger: pino({ level: "silent" }) };
  return shared;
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
    this.gate = deferred();
    this.admitted = false;
    // Model request -> index of the real request of that kind.
    this.requestIndex = new Map();
    this.seen = { prompt: 0, clear_queue: 0, abort: 0 };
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
    this.storage = new modules.AgentStorage(join(this.dir, "agents"), logger);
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
    if (process.env.PI_DIFF_DEBUG) console.log("createAgent", Date.now() - started, "ms");
    this.session.subscribe((event) => {
      if (TERMS[event.type]) this.terms.push({ turnId: event.turnId, term: TERMS[event.type] });
    });
    await flush();
  }

  async stop() {
    this.gate.resolve();
    rmSync(this.dir, { recursive: true, force: true });
  }

  mismatch(rule, step, detail) {
    this.mismatches.push({ rule, step: step.index, move: step.move, detail });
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
    if (id !== null && !this.turnIds.has(id) && model !== "none") this.turnIds.set(id, model);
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
      answer: (rpc, data, error) =>
        this.child.answerRequest(RPC_KIND[rpc.tag], this.requestOf(rpc), data, error),
    };
    await handler.call(this, io);
  }

  async send({ before, after }) {
    const stream = this.manager.streamAgent(this.agentId, `turn ${before.mgr.nextTurn}`);
    (async () => {
      for await (const _event of stream);
    })().catch(() => undefined);
    await flush();
    this.learnTurn(slotKey(after.ses.turn));
  }

  // Fire the manager wait of the cancel call the model timed out.
  fireWait({ entry, before, after, timers }, phase, kind) {
    const waiting = Object.entries(before.mgr.waiters)
      .filter(([, w]) => w.phase === phase && w.result === "ResPending")
      .map(([w]) => Number(w))
      .sort((a, b) => a - b);
    const fired = Object.entries(after.mgr.waiters).find(
      ([w, x]) => waiting.includes(Number(w)) && x.result !== "ResPending",
    );
    const index = waiting.indexOf(Number(fired?.[0]));
    if (!timers.fire(kind, index)) this.mismatch(`${kind}-wait-missing`, entry, { index });
  }

  async switchStart() {
    this.switching = track(
      this.manager.switchAgentProvider(this.agentId, {
        toProvider: "codex",
        prompt: "continue",
        messageId: "switch-1",
        admitFirstTurn: async () => {
          this.admitted = true;
          await this.gate.promise;
        },
      }),
    );
    await until(() => this.admitted || this.switching.state !== "pending");
  }

  async switchFinish() {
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
    answer(dropped("RpcPrompt")[0], { disposition });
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

  stopTimeout({ entry, child, timers, dropped }) {
    if (!timers.fire("stop", 0)) this.mismatch("stop-timer-missing", entry, {});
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
    await until(() => waits.every((tracked) => tracked.state !== "pending"), 2000);
    await flush();
  }

  realSwitch() {
    if (this.switching?.state === "resolved") return "SwDone";
    return this.admitted ? "SwReserved" : "SwFailed";
  }

  compare(step) {
    const after = step.state;
    const out = [];
    const check = (field, model, real) => {
      if (!same(model, real)) out.push({ field, model, real });
    };
    const live = !after.ses.closed;
    if (live) {
      this.learnTurn(slotKey(after.ses.turn));
      check(
        "terminals",
        after.ses.terms.map(([slot, term]) => [slotKey(slot), term]),
        this.realTerms(),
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
      check("requests", after.pi.rpcs.map(rpcKey).sort(), this.realPending());
    }
    check("retired", after.pi.retired, this.child.signals.includes("SIGKILL"));
    const inFlight = after.mgr.active !== "NoSlot" || after.mgr.switching === "SwReserved";
    const realInFlight = this.manager.getAgent(this.agentId)
      ? this.manager.hasInFlightRun(this.agentId)
      : false;
    check("in-flight", inFlight, realInFlight);
    for (const [w, x] of Object.entries(after.mgr.waiters)) {
      const tracked = this.cancels.get(Number(w));
      if (tracked) check(`cancel-${w}`, resultKey(x.result), realResult(tracked));
    }
    check("archive", archKey(after.mgr.arch), realArch(this.archive));
    if (after.mgr.switching !== "SwNone") check("switch", after.mgr.switching, this.realSwitch());
    return out;
  }
}

// The real action for each move. `this` is the Replay.
const MOVE_HANDLERS = {
  send: Replay.prototype.send,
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

// A rule names what differs and how, and the move that showed it. Terminal lists name which
// side has the extra event.
function ruleOf(diff, move) {
  const field = diff.field.startsWith("cancel-") ? "cancel" : diff.field;
  if (field === "terminals" || field === "requests")
    return `${field}-${sizeKind(diff.model, diff.real)}-after-${move}`;
  return `${field}-after-${move}`;
}

export async function replay(steps, context) {
  const run = new Replay(context);
  await run.start();
  try {
    for (const step of steps.slice(1)) {
      if (!MOVES.has(step.move)) continue;
      run.covered.add(step.move);
      try {
        await run.perform(step);
      } catch (error) {
        run.mismatch(`action-failed-${step.move}`, step, {
          error: String(error?.message ?? error),
        });
        break;
      }
      await flush();
      run.pairRequests(step.before, step.state);
      await run.settleExpected(step.state);
      if (run.mismatches.length) break;
      if (process.env.PI_DIFF_DEBUG) run.debug(step);
      const diffs = run.compare(step);
      if (diffs.length) {
        run.mismatch(ruleOf(diffs[0], step.move), step, diffs);
        break;
      }
    }
  } finally {
    await run.stop();
  }
  return { mismatches: run.mismatches, covered: [...run.covered] };
}
