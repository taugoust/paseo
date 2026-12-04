#!/usr/bin/env node
// Differential testing: replay model traces against the real Pi provider and agent manager, and
// report mismatches. The adapters import the server's TypeScript sources through tsx, so the
// workspace needs `npm ci` and its built dependencies (`npm run build:server-deps`).
//
//   node spec/pi-provider/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                    [--out DIR] [--traces-dir DIR]
//
// Each adapter (diff/<name>.mjs) exports:
//   name        string
//   step        the focused model step action its traces come from (default "step")
//   traces, maxSteps  optional budget for its traces
//   scenarios   true to also replay one trace per scenario test (deep, deterministic stories)
//   sandbox     false if it needs tmux or a Pi binary; --sandbox skips it (the nix build sandbox).
//               Every adapter here uses fakes for Pi, so all of them run in the sandbox
//   setup()     optional, returns a context shared by all its traces
//   replay(steps, context)  returns { mismatches: [{ rule, step, move, detail }], covered: [move] }
//   teardown(context)       optional
//
// A mismatch is a place where the real code does something the model doesn't allow, or
// refuses something the model allows. Every rule must be listed in expected.json with the issue,
// bug (see the README) or design change that explains it. An unlisted or unexplained rule fails
// the run. So does a listed rule that no trace hit any more, which usually means the code was
// fixed and the entry can go.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "tsx/esm/api";
import { generate, generateScenarios, steps } from "./trace.mjs";

register();

const here = dirname(fileURLToPath(import.meta.url));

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
const traceCount = Number(option("--traces", "40"));
const maxSteps = Number(option("--steps", "40"));
const seed = option("--seed", "0x5eed");
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "pi-provider-traces-")));
const sandbox = process.argv.includes("--sandbox");

// Count a mismatch under its rule, keeping the first example and a few trace files.
function remember(seen, file, mismatch) {
  const entry = seen.get(mismatch.rule) ?? {
    count: 0,
    example: { file, ...mismatch },
    files: [],
  };
  entry.count++;
  if (entry.files.length < 10) entry.files.push(file);
  seen.set(mismatch.rule, entry);
}

const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const report = { seed, traces: traceCount, steps: maxSteps, adapters: {} };
let failed = false;

for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  if (sandbox && adapter.sandbox === false) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux or Pi)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  // An adapter may ask for its own budget. The command line wins when it sets one.
  const traces = process.argv.includes("--traces") ? traceCount : (adapter.traces ?? traceCount);
  const steps_ = process.argv.includes("--steps") ? maxSteps : (adapter.maxSteps ?? maxSteps);
  const files = generate({
    dir: join(tracesRoot, name),
    traces,
    maxSteps: steps_,
    seed,
    step: adapter.step ?? "step",
  });
  if (adapter.scenarios)
    files.push(...generateScenarios({ dir: join(tracesRoot, `${name}-scenarios`) }));
  const context = adapter.setup ? await adapter.setup() : undefined;
  const seen = new Map();
  const covered = new Set();
  let replayed = 0;
  try {
    for (const file of files) {
      const result = await adapter.replay(steps(file), context);
      replayed++;
      for (const move of result.covered ?? []) covered.add(move);
      for (const mismatch of result.mismatches ?? []) remember(seen, file, mismatch);
    }
  } finally {
    if (adapter.teardown) await adapter.teardown(context);
  }
  const known = expected.filter((entry) => entry.adapter === name);
  const unexpected = [...seen.keys()].filter((rule) => !known.some((entry) => entry.rule === rule));
  const stale = known.filter((entry) => !seen.has(entry.rule)).map((entry) => entry.rule);
  report.adapters[name] = {
    replayed,
    covered: [...covered].sort(),
    mismatches: Object.fromEntries(seen),
    unexpected,
    stale,
  };
  console.log(`== ${name}: ${replayed} traces, ${covered.size} moves covered`);
  for (const [rule, entry] of seen) {
    const why = known.find((k) => k.rule === rule);
    const reason = why?.issue ?? why?.bug ?? why?.design;
    const label = why ? `expected (${reason ?? "unexplained"})` : "UNEXPECTED";
    console.log(`  ${label} ${rule}: ${entry.count} traces`);
    if (!why) console.log(`    ${JSON.stringify(entry.example).slice(0, 600)}`);
  }
  for (const rule of stale) console.log(`  STALE expected rule no longer seen: ${rule}`);
  // A listed rule without an issue, a bug or a design note is still unexplained.
  const unexplained = known
    .filter((entry) => seen.has(entry.rule) && !(entry.issue ?? entry.bug ?? entry.design))
    .map((entry) => entry.rule);
  report.adapters[name].unexplained = unexplained;
  if (unexpected.length || stale.length || unexplained.length) failed = true;
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
