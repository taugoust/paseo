// Model traces for differential testing.
//
// `generate` asks Quint for random traces with model-based-testing metadata, `generateWitness`
// for traces that end in a rare state, and `generateScenarios` for one trace per scenario.
// `steps` turns one ITF trace into plain steps: the move name, the values the model picked for
// it, and the model state after the move. Adapters replay those steps against the real code.
// Every generator returns a promise, so the Quint runs of an adapter can go at once.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const modelDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Decode the ITF subset the Pi provider model uses.
//   integers  -> number
//   tuples    -> arrays
//   sets      -> arrays
//   maps      -> arrays of [key, value]
//   variants  -> the tag for a unit variant ("Root"), else { tag, value }
export function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== "object") return value;
  if (Object.hasOwn(value, "#bigint")) {
    const number = Number(value["#bigint"]);
    assert.ok(Number.isSafeInteger(number), "ITF integer exceeds JavaScript precision");
    return number;
  }
  if (Object.hasOwn(value, "#tup")) return value["#tup"].map(decode);
  if (Object.hasOwn(value, "#set")) return value["#set"].map(decode);
  if (Object.hasOwn(value, "#map")) return value["#map"].map(([k, v]) => [decode(k), decode(v)]);
  if (Object.hasOwn(value, "tag") && Object.hasOwn(value, "value")) {
    const inner = decode(value.value);
    const unit = Array.isArray(inner) && inner.length === 0;
    return unit ? value.tag : { tag: value.tag, value: inner };
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "#meta")
      .map(([key, item]) => [key, decode(item)]),
  );
}

// The model state with its maps turned into objects keyed by number.
export function plainState(s) {
  const object = (entries) => Object.fromEntries(entries.map(([k, v]) => [String(k), v]));
  return {
    ...s,
    pi: { ...s.pi, endKind: object(s.pi.endKind) },
    ses: { ...s.ses, intrs: object(s.ses.intrs) },
    mgr: { ...s.mgr, waiters: object(s.mgr.waiters) },
  };
}

// Picks are Option values. Keep only the ones this move used.
function picks(raw) {
  const result = {};
  for (const [name, option] of Object.entries(raw ?? {})) {
    if (option === "None") continue;
    if (option && option.tag === "Some") result[name] = option.value;
  }
  return result;
}

export function steps(file) {
  const trace = decode(JSON.parse(readFileSync(file, "utf8")));
  assert.ok(trace.vars.includes("s") && trace.vars.includes("last"), "Not a Pi provider trace");
  return trace.states.map((state, index) => ({
    index,
    move: state.last,
    picks: picks(state["mbt::nondetPicks"]),
    state: plainState(state.s),
    before: index > 0 ? plainState(trace.states[index - 1].s) : undefined,
  }));
}

// Runs quint in the model directory. Resolves with its exit status and output.
function quint(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("quint", args, { cwd: modelDir });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function itfFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort()
    .map((name) => join(dir, name));
}

// One trace per scenario test. Scenario moves take no nondeterministic picks, so an adapter must
// read what changed from the states before and after each step.
export async function generateScenarios({ dir }) {
  mkdirSync(dir, { recursive: true });
  // quint test has no --backend flag before Quint 0.32, which the flake's nixpkgs pins.
  const result = await quint([
    "test",
    "scenarios.qnt",
    "--out-itf",
    join(dir, "{test}_{seq}.itf.json"),
  ]);
  const files = itfFiles(dir);
  if (files.length === 0)
    throw new Error(`quint produced no scenario traces:\n${result.stdout}\n${result.stderr}`);
  return files;
}

// Traces that reach a witness: an invariant that some run must violate. Quint stops each run at
// the violation and writes the violating runs, so every trace ends in the witness's rare state.
// Returns no files when no run reached it.
export async function generateWitness({
  dir,
  invariant,
  step = "step",
  traces = 2,
  maxSteps = 40,
  samples = 2000,
  seed = "0x5eed",
}) {
  mkdirSync(dir, { recursive: true });
  const result = await quint([
    "run",
    "provider.qnt",
    "--mbt",
    "--step",
    step,
    "--invariant",
    invariant,
    "--max-samples",
    String(samples),
    "--n-traces",
    String(traces),
    "--max-steps",
    String(maxSteps),
    "--seed",
    seed,
    "--backend",
    "rust",
    "--out-itf",
    join(dir, "witness{seq}.itf.json"),
  ]);
  // Exit status 1 with a violation means the witness was reached. Anything else wrote plain
  // random runs, or nothing.
  const reached = result.status === 1 && /violation/i.test(`${result.stdout}${result.stderr}`);
  if (!reached) return [];
  return itfFiles(dir);
}

// Random traces from the model. `step` selects a focused step action, for example `turnStep`.
export async function generate({
  dir,
  traces = 50,
  maxSteps = 40,
  seed = "0x5eed",
  step = "step",
}) {
  mkdirSync(dir, { recursive: true });
  const result = await quint([
    "run",
    "provider.qnt",
    "--mbt",
    "--step",
    step,
    "--max-samples",
    String(traces),
    "--n-traces",
    String(traces),
    "--max-steps",
    String(maxSteps),
    "--seed",
    seed,
    "--backend",
    "rust",
    "--out-itf",
    join(dir, "trace{seq}.itf.json"),
  ]);
  const files = itfFiles(dir);
  if (files.length === 0)
    throw new Error(`quint produced no traces:\n${result.stdout}\n${result.stderr}`);
  return files;
}
