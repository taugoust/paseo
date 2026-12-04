// Differential adapter for provider subagents. Replays model traces against the real
// ProviderSubagentStore (provider-subagents/store.ts) over a real in-memory AgentTimeline.
//
//   subEvent   store.apply with the child event, which also goes into the history
//   restart    a new ProviderSubagentStore over the same timeline, as after a daemon restart.
//              The timeline is the durable part
//   replay     store.applyHistory with every child event in the history
//
// After every step the adapter compares the listed children with the model's.
//
// A known mismatch does not end the trace. The real listing becomes the truth for the children
// that diverged (the drift), until an event settles each of them again: a hide or a remove of
// that child, or a replay of a history that hides or removes it. Every other child is still
// compared with the model, and a drifted child is compared again once an event settled it.
import { flush, sizeKind } from "./fakes.mjs";

export const name = "subagents";
const focusStep = "subStep";
export { focusStep as step };
export const traces = 80;
export const maxSteps = 12;
export const witnesses = [
  { invariant: "w_hiddenAfterRestart", step: "subStep", seeds: 2 },
  { invariant: "w_relistedAfterRemove", step: "subStep", seeds: 3 },
];

const PARENT = "parent-agent";
const MOVES = new Set(["subEvent", "restart", "replay"]);

let modules;

export async function setup() {
  const src = new URL("../../../packages/server/src/server/agent/", import.meta.url).href;
  modules = {
    ...(await import(`${src}provider-subagents/store.ts`)),
    ...(await import(`${src}timeline/index.ts`)),
  };
  return modules;
}

function toEvent(ev) {
  switch (ev.tag) {
    case "SubUpsert":
      return { type: "upsert", id: ev.value, title: ev.value, status: "running" };
    case "SubHide":
      return { type: "hide", id: ev.value };
    default:
      return { type: "remove", id: ev.value };
  }
}

const listedInModel = (subs) => subs.held.filter((c) => !subs.hidden.includes(c)).sort();

// The children whose state an event decides again, whatever the store held before.
function settledBy(move, history) {
  const deciding = (event) => event.type === "hide" || event.type === "remove";
  if (move === "subEvent") return [history.at(-1).event].filter(deciding).map((e) => e.id);
  if (move === "replay")
    return history
      .map((h) => h.event)
      .filter(deciding)
      .map((e) => e.id);
  return [];
}

// What the real listing should be: the model's, with each drifted child as the store has it.
function expectedListing(model, drift) {
  const listed = new Set(model);
  for (const [child, kind] of drift) {
    if (kind === "extra") listed.add(child);
    else listed.delete(child);
  }
  return [...listed].sort();
}

export async function replay(steps, _context, options = {}) {
  const known = options.known ?? new Set();
  const timeline = new modules.AgentTimeline();
  let store = new modules.ProviderSubagentStore(timeline);
  const history = [];
  const mismatches = [];
  const covered = new Set();
  // Child -> "extra" or "missing": how the real listing differs after a known mismatch.
  const drift = new Map();
  let lastStep = 0;
  let comparedAfter = 0;
  let resyncs = 0;
  for (const step of steps.slice(1)) {
    if (!MOVES.has(step.move)) continue;
    covered.add(step.move);
    lastStep = step.index;
    if (step.move === "subEvent") {
      const ev = step.state.subs.log.at(-1);
      const event = toEvent(ev);
      history.push({ provider: "pi", event });
      await store.apply(PARENT, "pi", event);
    } else if (step.move === "restart") {
      store = new modules.ProviderSubagentStore(timeline);
    } else {
      await store.applyHistory(PARENT, history);
    }
    await flush(2);
    if (mismatches.length) comparedAfter++;
    const drifted = drift.size;
    for (const child of settledBy(step.move, history)) drift.delete(child);
    if (drifted && !drift.size) resyncs++;
    const model = listedInModel(step.state.subs);
    const expected = expectedListing(model, drift);
    const real = (await store.list(PARENT)).map((child) => child.id).sort();
    if (JSON.stringify(expected) !== JSON.stringify(real)) {
      const rule = `listed-${sizeKind(expected, real)}-after-${step.move}`;
      mismatches.push({
        rule,
        step: step.index,
        move: step.move,
        detail: { model, expected, real, drift: [...drift], log: step.state.subs.log },
      });
      if (!known.has(rule)) break;
      // Resync: the real listing is the truth for every child that differs now.
      for (const child of real) if (!model.includes(child)) drift.set(child, "extra");
      for (const child of model) if (!real.includes(child)) drift.set(child, "missing");
    }
  }
  return { mismatches, covered: [...covered], lastStep, comparedAfter, resyncs };
}
