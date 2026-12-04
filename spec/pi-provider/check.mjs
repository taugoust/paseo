#!/usr/bin/env node
// Checks the Pi provider reference model. Needs `quint` on PATH
// (nix shell nixpkgs#quint nixpkgs#nodejs_22).
//
//   node spec/pi-provider/check.mjs [--samples N] [--steps N] [--seed HEX] [--out DIR]
//                                   [--apalache DEPTH]
//
// 1. Typechecks every module.
// 2. Runs the scenario tests.
// 3. Simulates random runs against the safety invariants and the recovery check, and runs
//    a bounded Apalache check of every path to a small depth (--apalache, default 1).
// 4. Expects each witness invariant to be violated, which proves its state is reachable.
// 5. Breaks one guard at a time (mutations.json) and expects the named check to fail.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const samples = option("--samples", "2000");
const steps = option("--steps", "30");
const seed = option("--seed", "0x5eed");
const outDir = option("--out", undefined);
// Depth of the exhaustive Apalache check. 0 skips it.
const apalacheDepth = option("--apalache", "1");

// The safety invariants, one at a time, so a failure names the rule.
const SAFETY = [
  "stoppedOnce",
  "noForeignTerminal",
  "cancelNeedsStop",
  "retireOnlyOwned",
  "ownerOwnsActive",
  "runsAgree",
  "exitSettles",
  "deadHasNoRpcs",
  "noLateRun",
  "archiveAfterStop",
  "switchCancelRefused",
  "replaceInterrupts",
  "hiddenStaysHidden",
  "storeMatchesLog",
];

// The step for each safety run, and its share of the samples. The full step is slow, so most
// samples go to the focused steps.
const SAFETY_STEPS = [
  ["runStep", 1],
  ["turnStep", 1],
  ["subStep", 0.25],
  ["step", 0.1],
];

// Witnesses that random runs reach, each with the focused step for its area. Deeper states are
// reached by the scenario tests.
const WITNESSES = [
  ["w_completed", "runStep"],
  ["w_canceledByAbort", "calmStep"],
  ["w_retired", "runStep"],
  ["w_crashed", "runStep"],
  ["w_autoRun", "runStep"],
  ["w_queued", "runStep"],
  ["w_handled", "runStep"],
  ["w_deferred", "runStep"],
  ["w_interruptFailed", "runStep"],
  ["w_settled", "runStep"],
  ["w_inProgress", "runStep"],
  ["w_refusedFailed", "runStep"],
  ["w_switchRefused", "runStep"],
  ["w_archived", "runStep"],
  ["w_archiveRefused", "runStep"],
  ["w_secondRun", "calmStep"],
  ["w_secondRunAborted", "calmStep"],
  ["w_secondRunRetired", "turnStep"],
  ["w_replaceWaited", "calmStep"],
  ["w_replaceRefused", "turnStep"],
  ["w_replaceFailed", "turnStep"],
  ["w_refusedReplaceCompleted", "runStep"],
  ["w_hiddenAfterRestart", "subStep"],
  ["w_relistedAfterRemove", "subStep"],
];

function quint(args, cwd = here) {
  const result = spawnSync("quint", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function simulate(invariant, cwd = here, sampleCount = samples, step = "step") {
  const result = quint(
    [
      "run",
      "provider.qnt",
      "--step",
      step,
      "--invariant",
      invariant,
      "--max-steps",
      steps,
      "--max-samples",
      sampleCount,
      "--seed",
      seed,
      "--backend",
      "rust",
    ],
    cwd,
  );
  if (result.output.includes("[ok] No violation")) return "holds";
  if (result.output.includes("[violation]")) return "violated";
  throw new Error(`quint run ${invariant} failed:\n${result.output.slice(-4000)}`);
}

const report = { samples: Number(samples), steps: Number(steps), seed, checks: [] };
let failed = false;

function record(kind, name, expected, actual) {
  const ok = expected === actual;
  report.checks.push({ kind, name, expected, actual, ok });
  console.log(`${ok ? "ok  " : "FAIL"} ${kind} ${name}: ${actual}`);
  if (!ok) failed = true;
}

for (const file of readdirSync(here)
  .filter((name) => name.endsWith(".qnt"))
  .sort()) {
  const result = quint(["typecheck", file]);
  record("typecheck", file, "ok", result.status === 0 ? "ok" : result.output.trim());
}

// quint test has no --backend flag before Quint 0.32, which the flake's nixpkgs pins.
const tests = quint(["test", "scenarios.qnt"]);
const passing = tests.output.match(/(\d+) passing/);
record("test", "scenarios.qnt", "ok", tests.status === 0 ? "ok" : tests.output.slice(-4000));
report.scenarios = passing ? Number(passing[1]) : 0;

// One run per step checks every safety rule. Only a violation is worth naming rule by rule.
for (const [step, share] of SAFETY_STEPS) {
  const count = String(Math.ceil(samples * share));
  const safety = simulate("safety", here, count, step);
  record("safety", `safety (${step})`, "holds", safety);
  if (safety !== "holds")
    for (const invariant of SAFETY) {
      const verdict = simulate(invariant, here, count, step);
      record("safety-detail", `${invariant} (${step})`, "holds", verdict);
    }
}
record(
  "recovery",
  "recoverable",
  "holds",
  simulate("recoverable", here, String(Math.ceil(samples / 4)), "runStep"),
);

// Apalache checks every path up to the depth, not a random sample.
if (apalacheDepth !== "0") {
  const result = quint([
    "verify",
    "provider.qnt",
    "--invariant",
    "safety",
    "--max-steps",
    apalacheDepth,
    "--verbosity",
    "1",
  ]);
  const verdict = result.output.includes("[ok] No violation")
    ? "holds"
    : result.output.slice(-2000);
  record("apalache", `safety to depth ${apalacheDepth}`, "holds", verdict);
}
for (const [witness, step] of WITNESSES)
  record("witness", witness, "violated", simulate(witness, here, samples, step));

const mutations = JSON.parse(readFileSync(join(here, "mutations.json"), "utf8"));
for (const mutation of mutations) {
  const copy = mkdtempSync(join(tmpdir(), "pi-provider-mutation-"));
  try {
    cpSync(here, copy, { recursive: true });
    const path = join(copy, mutation.file);
    const source = readFileSync(path, "utf8");
    // find and replace are arrays of lines.
    const find = mutation.find.join("\n");
    const replace = mutation.replace.join("\n");
    if (source.split(find).length !== 2)
      throw new Error(`Mutation "${mutation.name}" must match exactly once in ${mutation.file}`);
    writeFileSync(path, source.replace(find, replace));
    let caught;
    if (mutation.test) {
      const result = quint(["test", "scenarios.qnt", "--match", mutation.test], copy);
      if (result.status !== 0 && !/\d+ (failed|failing)/.test(result.output))
        throw new Error(`quint test failed to run:\n${result.output.slice(-2000)}`);
      caught = result.status === 0 ? "missed" : "caught";
    } else {
      const step = mutation.step ?? "step";
      caught =
        simulate(mutation.invariant, copy, samples, step) === "violated" ? "caught" : "missed";
    }
    record("mutation", mutation.name, "caught", caught);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
const bad = report.checks.filter((check) => !check.ok).length;
console.log(`${report.checks.length - bad}/${report.checks.length} checks passed`);
process.exit(failed ? 1 : 0);
