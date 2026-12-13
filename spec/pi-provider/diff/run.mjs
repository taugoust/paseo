#!/usr/bin/env node
// Differential testing: replay model traces against the real Pi provider and agent manager, and
// report mismatches. The adapters import the server's TypeScript sources through tsx, so the
// workspace needs `npm ci` and its built dependencies (`npm run build:server-deps`).
//
//   node spec/pi-provider/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                    [--long] [--out DIR] [--traces-dir DIR] [--sandbox]
//
// Each adapter (diff/<name>.mjs) exports:
//   name        string
//   step        the focused model step action its traces come from (default "step")
//   traces, maxSteps  optional budget for its traces
//   scenarios   true to also replay one trace per scenario test (deep, deterministic stories)
//   witnesses   optional list of { invariant, step, traces, seeds }. A witness is an invariant
//               that some run violates, so `quint run --invariant` writes traces that end in its
//               rare state. Each seed gives other traces. They are replayed like random traces
//   sandbox     false if it needs tmux or a Pi binary; --sandbox skips it (the nix build sandbox).
//               Every adapter here uses fakes for Pi, so all of them run in the sandbox
//   setup()     optional, returns a context shared by all its traces
//   replay(steps, context, { known, fields })  returns { mismatches: [{ rule, step, move,
//               detail }], covered: [move], lastStep }. `known` holds the rules listed in
//               expected.json for the adapter, `fields` maps a rule to the fields its entry says
//               it may change in the step it shows up (see below). A trace goes on past a known
//               mismatch: the adapter resyncs or masks what diverged and keeps comparing the rest.
//               An unknown mismatch ends the trace. lastStep is the index of the last step it
//               replayed
//   teardown(context)       optional
//
// A mismatch is a place where the real code does something the model doesn't allow, or
// refuses something the model allows. Every rule must be listed in expected.json with the issue,
// bug (see the README) or design change that explains it. An unlisted or unexplained rule fails
// the run. So does a listed rule that no trace hit any more, which usually means the code was
// fixed and the entry can go. With --long or a seed of your own, a known rule may simply not come
// up, so that is only a warning. An entry marked "optional" is one that only bigger budgets reach;
// it is never stale.
//
// A rule is named after the first field that differs. An entry may also list every field its bug
// changes in that step (`fields`). Another field that differs in the same step is then a rule of
// its own, `<rule>+<field>`, so a second bug cannot hide behind a known one.
//
// --long runs ten times the traces, twice as long, from a fresh random seed. The seed is printed
// first, so a failure can be replayed with --long --seed HEX.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";
import { generate, generateScenarios, generateWitness, steps } from "./trace.mjs";

register();

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEED = "0x5eed";
const LONG_TRACES = 10;
const LONG_STEPS = 2;

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

// Every adapter in this directory.
const ALL = readdirSync(here)
  .filter(
    (file) =>
      file.endsWith(".mjs") &&
      !file.startsWith("_") &&
      !["run.mjs", "trace.mjs", "fakes.mjs"].includes(file),
  )
  .map((file) => file.slice(0, -".mjs".length))
  .sort();
const adapters = option("--adapters", ALL.join(",")).split(",").filter(Boolean);
const long = process.argv.includes("--long");
const traceCount = Number(option("--traces", "40"));
const maxSteps = Number(option("--steps", "40"));
const randomSeed = () => `0x${randomBytes(6).toString("hex")}`;
const seed = option("--seed", long ? randomSeed() : DEFAULT_SEED);
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "pi-provider-traces-")));
const sandbox = process.argv.includes("--sandbox");
// A known rule may not come up with another seed or budget. Then a stale rule is a warning.
const staleIsWarning = long || seed !== DEFAULT_SEED;

console.log(`seed ${seed}${long ? " (long run, replay with --long --seed)" : ""}`);

const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const report = { seed, long, traces: traceCount, steps: maxSteps, adapters: {} };
let failed = false;

// Count one mismatch under its rule. A rule counts once per trace.
function recordMismatch(seen, inTrace, knownRules, mismatch, file, lastStep) {
  const entry = seen.get(mismatch.rule) ?? {
    traces: 0,
    stepsAfter: 0,
    example: { file, ...mismatch },
    files: [],
    fields: [],
  };
  // Every field that differed in the step, for the entry's `fields`.
  for (const diff of Array.isArray(mismatch.detail) ? mismatch.detail : []) {
    const field = diff.field?.replace(/-\d+$/, "");
    if (field && !entry.fields.includes(field)) entry.fields.push(field);
  }
  if (!inTrace.has(mismatch.rule)) {
    entry.traces++;
    if (entry.files.length < 10) entry.files.push(file);
    // Steps replayed after this rule's first mismatch in the trace.
    if (knownRules.has(mismatch.rule) && lastStep !== undefined)
      entry.stepsAfter += Math.max(0, lastStep - mismatch.step);
  }
  inTrace.add(mismatch.rule);
  seen.set(mismatch.rule, entry);
}

// The budget of one adapter. The command line wins when it sets one.
function budget(adapter) {
  const traces = process.argv.includes("--traces")
    ? traceCount
    : (adapter.traces ?? traceCount) * (long ? LONG_TRACES : 1);
  const stepLimit = process.argv.includes("--steps")
    ? maxSteps
    : (adapter.maxSteps ?? maxSteps) * (long ? LONG_STEPS : 1);
  return { traces, steps: stepLimit };
}

// Another seed for the n-th run of a witness, derived from the run's seed.
function nthSeed(n) {
  return `0x${(BigInt(seed) + BigInt(n) * 7919n).toString(16)}`;
}

// Random traces, then scenario and witness traces, each file tagged with its kind. All Quint
// runs of an adapter start at once.
async function traceFiles(name, adapter) {
  const { traces, steps: steps_ } = budget(adapter);
  const tagged = (kind) => (files) => files.map((file) => ({ file, kind }));
  const random = generate({
    dir: join(tracesRoot, name),
    traces,
    maxSteps: steps_,
    seed,
    step: adapter.step ?? "step",
  }).then(tagged("random"));
  const scenarios = adapter.scenarios
    ? generateScenarios({ dir: join(tracesRoot, `${name}-scenarios`) }).then(tagged("scenario"))
    : Promise.resolve([]);
  const witnessRuns = (adapter.witnesses ?? []).flatMap((witness) =>
    Array.from({ length: (witness.seeds ?? 1) * (long ? LONG_TRACES : 1) }, (_, n) => ({
      witness,
      n,
    })),
  );
  const witnesses = witnessRuns.map(({ witness, n }) =>
    generateWitness({
      dir: join(tracesRoot, `${name}-${witness.invariant}-${n}`),
      invariant: witness.invariant,
      step: witness.step ?? adapter.step ?? "step",
      traces: witness.traces ?? 2,
      maxSteps: witness.maxSteps ?? steps_,
      samples: witness.samples,
      seed: nthSeed(n),
    }).then(tagged(witness.invariant)),
  );
  const [plain, stories, ...found] = await Promise.all([random, scenarios, ...witnesses]);
  const reached = new Set(
    witnessRuns.filter((_, index) => found[index].length > 0).map((run) => run.witness.invariant),
  );
  const unreached = (adapter.witnesses ?? [])
    .map((witness) => witness.invariant)
    .filter((invariant) => !reached.has(invariant));
  return { files: [plain, stories, ...found].flat(), unreached };
}

// Every adapter's traces are generated at once, while the first adapters replay.
const modules = new Map();
const generated = new Map();
for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  modules.set(name, adapter);
  if (!(sandbox && adapter.sandbox === false)) {
    const files = traceFiles(name, adapter);
    files.catch(() => undefined);
    generated.set(name, files);
  }
}

for (const name of adapters) {
  const adapter = modules.get(name);
  if (sandbox && adapter.sandbox === false) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux or Pi)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  const started = Date.now();
  const known = expected.filter((entry) => entry.adapter === name);
  const knownRules = new Set(known.map((entry) => entry.rule));
  const fields = new Map(
    known.filter((entry) => entry.fields).map((entry) => [entry.rule, new Set(entry.fields)]),
  );
  const { files, unreached } = await generated.get(name);
  const context = adapter.setup ? await adapter.setup() : undefined;
  // rule -> { traces, stepsAfter, example, files }
  const seen = new Map();
  const covered = new Set();
  const kinds = {};
  // After known mismatches: traces that resynced, steps compared after one, traces cut short.
  const afterKnown = { resynced: 0, comparedAfter: 0, endedEarly: 0 };
  let replayed = 0;
  try {
    for (const { file, kind } of files) {
      const result = await adapter.replay(steps(file), context, { known: knownRules, fields });
      replayed++;
      kinds[kind] = (kinds[kind] ?? 0) + 1;
      for (const move of result.covered ?? []) covered.add(move);
      if (result.resyncs) afterKnown.resynced++;
      afterKnown.comparedAfter += result.comparedAfter ?? 0;
      if (result.desynced) afterKnown.endedEarly++;
      const inTrace = new Set();
      for (const mismatch of result.mismatches ?? [])
        recordMismatch(seen, inTrace, knownRules, mismatch, file, result.lastStep);
    }
  } finally {
    if (adapter.teardown) await adapter.teardown(context);
  }
  const unexpected = [...seen.keys()].filter((rule) => !knownRules.has(rule));
  // An optional entry is a state the default traces rarely reach. It need not come up.
  const stale = known
    .filter((entry) => !seen.has(entry.rule) && !entry.optional)
    .map((entry) => entry.rule);
  // A listed rule without an issue, a bug or a design note is still unexplained.
  const unexplained = known
    .filter((entry) => seen.has(entry.rule) && !(entry.issue ?? entry.bug ?? entry.design))
    .map((entry) => entry.rule);
  const seconds = Math.round((Date.now() - started) / 1000);
  report.adapters[name] = {
    seconds,
    replayed,
    kinds,
    covered: [...covered].sort(),
    mismatches: Object.fromEntries(seen),
    unexpected,
    stale,
    unexplained,
    unreachedWitnesses: unreached,
    afterKnown,
  };
  const breakdown = Object.entries(kinds)
    .map(([kind, count]) => `${count} ${kind}`)
    .join(", ");
  console.log(
    `== ${name}: ${replayed} traces (${breakdown}), ${covered.size} moves covered, ${seconds}s`,
  );
  for (const [rule, entry] of seen) {
    const why = known.find((k) => k.rule === rule);
    const reason = why?.issue ?? why?.bug ?? why?.design;
    const label = why ? `expected (${reason ?? "unexplained"})` : "UNEXPECTED";
    const after = why ? `, ${entry.stepsAfter} steps replayed after it` : "";
    console.log(`  ${label} ${rule}: ${entry.traces} traces${after}`);
    if (!why) console.log(`    ${JSON.stringify(entry.example).slice(0, 600)}`);
  }
  if (seen.size)
    console.log(
      `  after known mismatches: ${afterKnown.resynced} traces resynced, ` +
        `${afterKnown.comparedAfter} steps compared, ${afterKnown.endedEarly} traces ended early`,
    );
  for (const witness of unreached) console.log(`  WARNING witness ${witness} was not reached`);
  for (const rule of stale)
    console.log(
      `  ${staleIsWarning ? "WARNING stale" : "STALE"} expected rule no longer seen: ${rule}`,
    );
  if (unexpected.length || unexplained.length || (stale.length && !staleIsWarning)) failed = true;
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
