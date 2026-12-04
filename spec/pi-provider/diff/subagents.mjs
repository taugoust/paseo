// Differential adapter for provider subagents. Replays model traces against the real
// ProviderSubagentStore (provider-subagents/store.ts) over a real in-memory AgentTimeline.
//
//   subEvent   store.apply with the child event, which also goes into the history
//   restart    a new ProviderSubagentStore over the same timeline, as after a daemon restart.
//              The timeline is the durable part
//   replay     store.applyHistory with every child event in the history
//
// After every step the adapter compares the listed children with the model's.
import { flush, sizeKind } from "./fakes.mjs";

export const name = "subagents";
const focusStep = "subStep";
export { focusStep as step };
export const traces = 80;
export const maxSteps = 12;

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

export async function replay(steps) {
  const timeline = new modules.AgentTimeline();
  let store = new modules.ProviderSubagentStore(timeline);
  const history = [];
  const mismatches = [];
  const covered = new Set();
  for (const step of steps.slice(1)) {
    if (!MOVES.has(step.move)) continue;
    covered.add(step.move);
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
    const model = listedInModel(step.state.subs);
    const real = (await store.list(PARENT)).map((child) => child.id).sort();
    if (JSON.stringify(model) !== JSON.stringify(real)) {
      mismatches.push({
        rule: `listed-${sizeKind(model, real)}-after-${step.move}`,
        step: step.index,
        move: step.move,
        detail: { model, real, log: step.state.subs.log },
      });
      break;
    }
  }
  return { mismatches, covered: [...covered] };
}
