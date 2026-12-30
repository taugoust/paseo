// One offline real-service scenario, run against both private terminal backends.
// cpu-slot timeout 180 node fixture INSTALL RAW_PI PI_MODULES PRODUCER BRIDGE TSC TMUX_PROXY FULL_PACKAGES
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { watch, createWriteStream, existsSync, realpathSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";

const [installed, pi, piModules, producer, bridge, tsc, tmuxProxy, launchPackages, backend] =
  process.argv.slice(2);
assert(
  launchPackages,
  "usage: fixture INSTALL RAW_PI PI_MODULES PRODUCER BRIDGE TSC TMUX_PROXY FULL_PACKAGES [tmux|herdr]",
);
if (!backend) {
  for (const target of ["tmux", "herdr"]) {
    const result = spawnSync(process.execPath, [...process.argv.slice(1), target], {
      env: {
        PATH: process.env.PATH,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      },
      stdio: "inherit",
    });
    assert.equal(result.status, 0, `${target} parity scenario failed`);
  }
  process.exit(0);
}
assert(["tmux", "herdr"].includes(backend));
assert(pi.startsWith("/nix/store/") && piModules.startsWith("/nix/store/"));
assert(
  !/PI_UNSAFE_AGENT_DIR|pi-auto|pi-supervised/.test(await readFile(pi, "utf8")),
  "use raw Pi, never a deployed wrapper",
);
const nonce = randomBytes(12).toString("hex");
const root = await realpath(await mkdtemp(`/tmp/terminal-parity-${backend}-`));
console.log(`PRIVATE_ROOT=${root}`);
const paseo = join(root, "bin/paseo"),
  socket = join(root, "tmux.sock");
const privatePi = join(root, "bin/pi-private");
const workerBin = join(await realpath(join(launchPackages, "worker")), "bin");
const privateWorker = await realpath(join(workerBin, "pi-tui-worker"));
const immutableTmux = await realpath(join(workerBin, "tmux"));
const nativeRoutes = {
  hc: join(root, "bin/hc"),
  herdr: join(root, "bin/herdr"),
  tmux: join(root, "bin/tmux"),
};
const rawHerdr = await realpath(join(launchPackages, "herdr/bin/herdr"));
const rawHc = await realpath(join(launchPackages, "hc/bin/hc"));
for (const binary of [privateWorker, immutableTmux, rawHerdr, rawHc])
  assert(binary.startsWith("/nix/store/"), "only immutable declared native tools");
const privateRpc = join(root, "bin/pi-rpc"),
  privateShim = join(root, "bin/pi-paseo-shim");
const fullExtensions = await realpath(join(launchPackages, "extensions"));
const claudeBridge = await realpath(join(launchPackages, "claude-bridge"));
const runtimeBin = join(await realpath(join(launchPackages, "runtime")), "bin");
const env = {
  PATH: runtimeBin,
  HOME: join(root, "home"),
  PASEO_HOME: join(root, "paseo"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: join(root, "runtime"),
  TMPDIR: join(root, "tmp"),
  DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${process.getuid()}/bus`,
  SHELL: "/bin/sh",
  TERM: "xterm-256color",
  HC_SESSION: `parity-${nonce}`,
  HC_SOCKET: join(root, "runtime/herdr-core/parity.sock"),
  HERDR_SOCKET_PATH: join(root, "config/herdr/sessions/parity/herdr.sock"),
  PI_CODING_AGENT_DIR: join(root, "agent"),
  PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
  PI_TUI_WORKER_STATE_ROOT: join(root, "workers"),
  PI_PRIVATE_ROOT: root,
  PI_TUI_WORKER_LAUNCHER: privateWorker,
  PASEO_HC_EXECUTABLE: nativeRoutes.hc,
  PASEO_HERDR_EXECUTABLE: nativeRoutes.herdr,
  PI_TUI_WORKER_LAUNCH_MODE: "none",
  PS1: "PARITY_SHELL_READY> ",
  PASEO_TMUX_PANE_PROXY: tmuxProxy,
  PI_PASEO_BRIDGE_DEFAULT_AUTO_CONNECT: "1",
  PI_PASEO_BRIDGE_IMPORT_SESSIONS: "1",
  PI_PASEO_BRIDGE_GENERATE_TITLES: "1",
  PI_PASEO_BRIDGE_DEBUG: "0",
  PASEO_CLI: paseo,
  PI_REAL_BIN: privateRpc,
  PI_PASEO_ROOT_TUI_KIND: "unsafe",
  PI_PASEO_TUI_BIN: privatePi,
  PI_PASEO_UNSAFE_TUI_BIN: privatePi,
  PI_PASEO_FORK_START_TIMEOUT_MS: "120000",
  PASEO_TERMINAL_TOPOLOGY: "1",
  CODEX_HOME: join(root, "codex"),
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  GH_CONFIG_DIR: join(root, "gh"),
  GLAB_CONFIG_DIR: join(root, "glab"),
  TASKDATA: join(root, "taskwarrior"),
  TASKRC: join(root, "taskrc"),
  TMUX_TMPDIR: join(root, "tmp"),
  PASEO_TMUX_SOCKETS: JSON.stringify([socket]),
  PASEO_TMUX_DEFAULT_SOCKET: socket,
  PASEO_HERDR_SOCKETS: JSON.stringify([join(root, "config/herdr/sessions/parity/herdr.sock")]),
  PASEO_RELAY_ENABLED: "false",
  PASEO_NODE_ENV: "production",
  PASEO_LOG_FORMAT: "json",
};
if (backend === "herdr") env.HERDR_ENV = "1";
for (const name of [
  "home",
  "paseo",
  "config",
  "state",
  "data",
  "cache",
  "runtime",
  "tmp",
  "agent",
  "workers",
  "sessions",
  "codex",
  "claude",
  "gh",
  "glab",
  "taskwarrior",
  "bin",
])
  await mkdir(join(root, name), { mode: 0o700 });
// Share only the real user manager socket. Units and all harness state remain private.
await mkdir(join(env.XDG_RUNTIME_DIR, "systemd"));
await symlink(
  `/run/user/${process.getuid()}/systemd/private`,
  join(env.XDG_RUNTIME_DIR, "systemd/private"),
);
const reserve = net.createServer();
await new Promise((resolve) => reserve.listen(0, "127.0.0.1", resolve));
const port = reserve.address().port;
assert(![6767, 16767].includes(port));
await new Promise((resolve) => reserve.close(resolve));
env.PASEO_LISTEN = `127.0.0.1:${port}`;
env.PASEO_HOST = env.PASEO_LISTEN;
await writeFile(
  join(env.PASEO_HOME, "config.json"),
  JSON.stringify({
    version: 1,
    pluginsEnabled: true,
    plugins: {
      "pi-bridge": {
        source: "directory",
        path: join(bridge, "plugin"),
        enabled: true,
        required: true,
      },
    },
    daemon: { listen: env.PASEO_LISTEN, relay: { enabled: false } },
    agents: {
      providers: {
        pi: {
          command: [privateShim],
          env: { PASEO_HOST: env.PASEO_HOST },
        },
      },
    },
    features: {
      dictation: { enabled: false },
      voiceMode: { enabled: false },
      webUi: { enabled: false },
    },
  }),
);
const providerEntry = join(env.PI_CODING_AGENT_DIR, "extensions/parity-provider.ts");
await writeFile(
  join(env.PI_CODING_AGENT_DIR, "settings.json"),
  JSON.stringify({
    packages: [claudeBridge, bridge],
    // Pi's root extensions/index.ts takes precedence over sibling auto-discovery.
    extensions: [providerEntry],
    defaultProvider: "harness-test",
    defaultModel: "mock",
    defaultThinkingLevel: "off",
    hideThinkingBlock: true,
    showToolTiming: false,
    showHardwareCursor: true,
    theme: "light/dark",
    quietStartup: true,
  }),
);
await writeFile(
  paseo,
  `#!/bin/sh\nexec '${process.execPath}' --preserve-symlinks --preserve-symlinks-main '${join(installed, "packages/cli/dist/index.js")}' "$@"\n`,
  { mode: 0o700 },
);
// Keep argv[0]: Nix coreutils dispatches its env applet by the symlink basename.
const envExecutable = join(runtimeBin, "env");
assert((await realpath(envExecutable)).startsWith("/nix/store/"));
env.PATH = `${root}/bin:${workerBin}:${runtimeBin}`;
const privatePaths = [
  "HOME",
  "PASEO_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_TUI_WORKER_STATE_ROOT",
  "PI_REAL_BIN",
  "PASEO_HC_EXECUTABLE",
  "PASEO_HERDR_EXECUTABLE",
  "PASEO_CLI",
  "PI_PASEO_TUI_BIN",
  "PI_PASEO_UNSAFE_TUI_BIN",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GH_CONFIG_DIR",
  "GLAB_CONFIG_DIR",
  "TASKDATA",
  "TASKRC",
  "HC_SOCKET",
  "HERDR_SOCKET_PATH",
  "PASEO_TMUX_DEFAULT_SOCKET",
];
// This same boundary runs synchronously before every fixture spawn, including cleanup,
// and in the PATH shims used by full-extension native commands.
function assertPrivateBoundary(
  environment,
  privateRoot,
  privatePort,
  privateSocket,
  statePaths,
  immutableWorker,
) {
  assert.equal(environment.PI_PRIVATE_ROOT, privateRoot);
  for (const name of statePaths) {
    assert(
      environment[name] && resolvePath(environment[name]).startsWith(`${privateRoot}/`),
      `${name} must be private`,
    );
    if (existsSync(environment[name]))
      assert(
        realpathSync(environment[name]).startsWith(`${privateRoot}/`),
        `${name} resolves outside private state`,
      );
  }
  assert.equal(environment.HC_SOCKET, join(privateRoot, "runtime/herdr-core/parity.sock"));
  assert.equal(
    environment.HERDR_SOCKET_PATH,
    join(privateRoot, "config/herdr/sessions/parity/herdr.sock"),
  );
  assert(Number.isInteger(privatePort) && privatePort > 0 && ![6767, 16767].includes(privatePort));
  assert.equal(environment.PASEO_HOST, `127.0.0.1:${privatePort}`);
  assert.equal(environment.PASEO_LISTEN, environment.PASEO_HOST);
  assert.equal(environment.PASEO_TMUX_SOCKETS, JSON.stringify([privateSocket]));
  assert.equal(environment.PASEO_TMUX_DEFAULT_SOCKET, privateSocket);
  assert.equal(environment.PASEO_HERDR_SOCKETS, JSON.stringify([environment.HERDR_SOCKET_PATH]));
  assert.notEqual(environment.HC_SESSION, "default");
  assert(immutableWorker.startsWith("/nix/store/"));
  assert.equal(environment.PI_TUI_WORKER_LAUNCHER, immutableWorker);
}
const checkBoundary = () =>
  assertPrivateBoundary(env, root, port, socket, privatePaths, privateWorker);
checkBoundary();
// Match pi-unsafe.sh/pi-unsafe-linux.sh with guardUnsafeWithPermissionGate=false.
// PI_AUTO_GOAL_WORKER_BIN is deliberately omitted: this E2E uses native workers, not AgentSH.
const launchGuard = join(root, "launch-guard.mjs");
await writeFile(
  launchGuard,
  `import assert from 'node:assert/strict'; import { existsSync, readFileSync, realpathSync } from 'node:fs'; import { join, resolve as resolvePath } from 'node:path';
${assertPrivateBoundary.toString()}
const env=process.env; assertPrivateBoundary(env, ${JSON.stringify(root)}, ${port}, ${JSON.stringify(socket)}, ${JSON.stringify(privatePaths)}, ${JSON.stringify(privateWorker)});
assert.equal(env.PASEO_TERMINAL_TOPOLOGY,'1'); assert.equal(env.PI_TUI_WORKER_LAUNCH_MODE,'none');
for(const key of ['AGENTSH_SESSION_ID','AGENTSH_PERMISSION_GATE_SOCKET','PI_AGENTSH_ENABLE','PI_AUTO_GOAL_WORKER_BIN','OPENAI_API_KEY','OPENROUTER_API_KEY','ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','GH_TOKEN','GITHUB_TOKEN']) assert(!env[key], key+' must not be inherited');
for(const path of env.PATH.split(':')) assert(path.startsWith('/nix/store/')||path.startsWith(${JSON.stringify(`${root}/`)}),'non-private executable lookup');
assert.equal(env.DBUS_SESSION_BUS_ADDRESS,${JSON.stringify(env.DBUS_SESSION_BUS_ADDRESS)});
const auth=env.PI_CODING_AGENT_DIR+'/auth.json'; if(existsSync(auth)) { assert(realpathSync(auth).startsWith(${JSON.stringify(`${root}/`)})); assert.deepEqual(JSON.parse(readFileSync(auth,'utf8')),{},'no credentials copied (Pi may create an empty store)'); }
const workflows=JSON.parse(readFileSync(env.PI_CODING_AGENT_DIR+'/defaults/workflows.json','utf8')); assert(workflows.goals.taskData.startsWith(${JSON.stringify(`${root}/`)}));
`,
);
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const unsafeKeys = [
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_TUI_WORKER_STATE_ROOT",
  "PASEO_CLI",
  "PASEO_HOST",
  "PASEO_TERMINAL_TOPOLOGY",
  "PI_PASEO_BRIDGE_DEFAULT_AUTO_CONNECT",
  "PI_PASEO_BRIDGE_IMPORT_SESSIONS",
  "PI_PASEO_BRIDGE_GENERATE_TITLES",
  "PI_PASEO_BRIDGE_DEBUG",
];
const unsafeExports = unsafeKeys.map((key) => `export ${key}=${quote(env[key])}`).join("\n");
// Shell builtins reject wrong endpoints before spawning even the Node guard.
const clientHostForwarding = `[ "\${PASEO_LISTEN-}" = ${quote(env.PASEO_LISTEN)} ] || { echo 'fixture refuses foreign/missing PASEO_LISTEN' >&2; exit 64; }
if [ "\${PASEO_HOST+x}" != x ]; then export PASEO_HOST=${quote(env.PASEO_HOST)}; fi\n`;
const boundaryShell = ["PI_PRIVATE_ROOT", "HC_SOCKET", "HERDR_SOCKET_PATH", "PASEO_HOST"]
  .map(
    (key) =>
      `[ "\${${key}-}" = ${quote(env[key])} ] || { echo ${quote("fixture refuses foreign " + key)} >&2; exit 64; }`,
  )
  .join("\n");
const nativeBoundaryShell = clientHostForwarding + boundaryShell;
// Daemon launch deliberately strips client-only PASEO_HOST. Forward only its captured
// private value, then invoke the same guards; never replace a present wrong host.
const daemonEnvironment = { ...env };
delete daemonEnvironment.PASEO_HOST;
const noListenEnvironment = { ...daemonEnvironment };
delete noListenEnvironment.PASEO_LISTEN;
for (const invalid of [
  { ...env, PASEO_HOST: "127.0.0.1:6767" },
  { ...daemonEnvironment, PASEO_LISTEN: "127.0.0.1:6767" },
  noListenEnvironment,
])
  assert.equal(
    spawnSync(join(runtimeBin, "bash"), ["-c", nativeBoundaryShell], { env: invalid }).status,
    64,
  );
assert.equal(
  spawnSync(join(runtimeBin, "bash"), ["-c", nativeBoundaryShell], { env: daemonEnvironment })
    .status,
  0,
);
for (const [name, raw] of [
  ["herdr", rawHerdr],
  ["hc", rawHc],
  ["tmux", immutableTmux],
])
  await writeFile(
    nativeRoutes[name],
    `#!/bin/sh\nset -eu\n${nativeBoundaryShell}\nNODE_OPTIONS='' ${quote(process.execPath)} ${quote(launchGuard)}\nexec ${quote(raw)} "$@"\n`,
    { mode: 0o700 },
  );
const writeLauncher = async (file, argv, exports = "") =>
  writeFile(
    file,
    `#!/bin/sh\nset -eu\n${boundaryShell}\nNODE_OPTIONS='' ${quote(process.execPath)} ${quote(launchGuard)}\n${unsafeExports}\n${exports}\nexec ${argv.map(quote).join(" ")} "$@"\n`,
    { mode: 0o700 },
  );
await writeLauncher(
  privatePi,
  [pi],
  `export PI_TUI_WORKER_LAUNCHER=${quote(privateWorker)}\nexport PI_TUI_WORKER_LAUNCH_MODE=none`,
);
await writeLauncher(privateRpc, [
  privatePi,
  "--no-extensions",
  "--extension",
  join(fullExtensions, "permission-gate/index.ts"),
  "--extension",
  join(bridge, "extension/index.ts"),
  "--extension",
  claudeBridge,
  "--extension",
  providerEntry,
]);
await writeLauncher(
  privateShim,
  [process.execPath, join(bridge, "shim/pi-paseo-shim.js")],
  `export PI_REAL_BIN=${quote(privateRpc)}\nexport PI_PASEO_ROOT_TUI_KIND=unsafe\nexport PI_PASEO_TUI_BIN=${quote(privatePi)}\nexport PI_PASEO_UNSAFE_TUI_BIN=${quote(privatePi)}\nexport PI_PASEO_FORK_START_TIMEOUT_MS=120000`,
);
await mkdir(join(env.PI_CODING_AGENT_DIR, "defaults"));
for (const [name, settings] of Object.entries({
  workflows: {
    goal: {
      continuationLimits: { automaticTurns: null, noProgressTurns: null },
      experimental: { piAutoCoordinator: false },
    },
    goals: {
      taskData: env.TASKDATA,
      taskBinary: join(runtimeBin, "task"),
      flockBinary: join(runtimeBin, "flock"),
      nodeBinary: process.execPath,
    },
  },
  "cache-hit-monitor": { visibleByDefault: false },
  "slow-mode": { enabledByDefault: false },
  "openai-fast-mode": { enabled: false },
  sandbox: { classifierModel: "cheap" },
  "session-search": { nodeBinary: process.execPath },
}))
  await writeFile(
    join(env.PI_CODING_AGENT_DIR, "defaults", name + ".json"),
    JSON.stringify(settings),
  );
await writeFile(
  join(env.PI_CODING_AGENT_DIR, "model-tiers.json"),
  JSON.stringify({ "harness-test": { cheap: "mock", expensive: "gpt-6.1-sol" } }),
);
await writeFile(env.TASKRC, `data.location=${env.TASKDATA}\nconfirmation=no\n`);
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
const isolated = (file, args) => {
  checkBoundary();
  return [
    "-i",
    ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
    nativeRoutes[file] ?? file,
    ...args,
  ];
};
const spawnIsolated = (file, args, options) =>
  spawn(envExecutable, isolated(file, args), { env: { PATH: runtimeBin }, ...options });
const run = (file, args = []) =>
  execFileSync(envExecutable, isolated(file, args), {
    env: { PATH: runtimeBin },
    encoding: "utf8",
    timeout: 20000,
  });
const json = (file, ...args) => JSON.parse(run(file, args));
const processes = [];
async function within(promise, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 30000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function changed(directory, check) {
  let observer;
  try {
    return await within(
      new Promise((resolve, reject) => {
        let pending = false,
          dirty = false;
        observer = watch(directory, { recursive: true }, async function inspect() {
          dirty = true;
          if (pending) return;
          pending = true;
          try {
            while (dirty) {
              dirty = false;
              const result = await check();
              if (result) {
                resolve(result);
                break;
              }
            }
          } catch (error) {
            reject(error);
          } finally {
            pending = false;
          }
        });
        observer.emit("change");
      }),
      `No expected event in ${directory}`,
    );
  } finally {
    observer?.close();
  }
}
async function start(file, args, ready) {
  const child = spawnIsolated(file, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  processes.push(child);
  let output = "";
  await within(
    new Promise((resolve, reject) => {
      const data = (chunk) => {
        output += chunk;
        if (ready.test(output)) resolve();
      };
      child.stdout.on("data", data);
      child.stderr.on("data", data);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`${file} exited ${code}: ${output}`)));
    }),
    `${file} readiness timeout`,
  );
  return child;
}
const cleanupErrors = [];
let client, rootPane, failure, worker, jobs, job, callWorker, workers, nativeBackend;
let jobReaped = false;
const startedAt = performance.now();
const cpuStartedAt = process.cpuUsage();
try {
  run("systemctl", ["--user", "is-system-running"]);
  await cp(producer, join(root, "producer"), {
    recursive: true,
    filter: (file) => !/(^|\/)(\.git|node_modules|result)(\/|$)/.test(file),
  });
  const providerFile = join(root, "producer/subagent/tui-worker-test-provider.ts");
  const providerText = await readFile(providerFile, "utf8");
  const renameWorkerInput = "PRIVATE_RENAME_WORKER";
  const renamedWorkerTitle = "Parity renamed worker";
  // Canonical native aliases retain the first two display-name words.
  const renamedWorkerAlias = "parity-renamed";
  run("mkfifo", [join(root, "job-release")]);
  await writeFile(
    providerFile,
    providerText
      .replace(
        JSON.stringify("printf child-job-marker; sleep 30"),
        JSON.stringify(`printf child-job-marker; exec cat < '${root}/job-release'`),
      )
      .replace(
        JSON.stringify("Deterministic completed task."),
        `source.includes("PRIVATE_REOPEN_INPUT") ? "ACK_PRIVATE_REOPEN_INPUT" : source.includes(${JSON.stringify(renameWorkerInput)}) ? "ACK_PRIVATE_RENAME_WORKER" : source.includes("PRIVATE_ATTACH_INPUT") ? "ACK_PRIVATE_ATTACH_INPUT" : "Deterministic completed task."`,
      )
      .replace(
        'source.includes("RUN_LOCAL_JOB") &&',
        'process.env.PI_TUI_WORKER_MANIFEST && source.includes("RUN_LOCAL_JOB") &&',
      )
      .replace(
        "      const pauseBeforeOutcome =",
        `      if (source.includes("PARITY_ROOT") && !process.env.PI_TUI_WORKER_MANIFEST && !results.some((r: any) => r.toolName === "subagent")) content = [{ type: "toolCall", id: "parity-worker", name: "subagent", arguments: { task: "RUN_LOCAL_JOB", model: "harness-test/mock:off", background: true, displayName: "Parity worker", worktree: false, acceptance: ["Start the offline job"] } }];\n      const pauseBeforeOutcome =`,
      )
      .replace(
        "      const message = {",
        `      const userIndex = context.messages.findLastIndex((entry: any) => entry.role === "user");
      const userContent = context.messages[userIndex]?.content;
      const userText = typeof userContent === "string" ? userContent : (userContent ?? []).filter((block: any) => block.type === "text").map((block: any) => block.text).join("\\n");
      const jobControl = /^PRIVATE_JOB_(CANCEL|REAP) (job-[a-z0-9]+)$/.exec(userText);
      if (process.env.PI_TUI_WORKER_MANIFEST && jobControl) {
        const action = jobControl[1].toLowerCase();
        const result = context.messages.slice(userIndex + 1).find((entry: any) => entry.role === "toolResult" && entry.toolName === "background_job");
        if (result?.isError) throw new Error("Public job control failed: " + JSON.stringify(result));
        content = result
          ? [{ type: "text", text: "ACK_PRIVATE_JOB_" + jobControl[1] }]
          : [{ type: "toolCall", id: "parity-job-" + action, name: "background_job", arguments: { action, job_id: jobControl[2] } }];
      }
      const message = {`,
      )
      .replace(
        'yield { type: "start", partial: message };',
        `const partial = { ...message, content: [] as any[] };
          yield { type: "start", partial };
          for (const [contentIndex, block] of message.content.entries()) {
            if (block.type === "text") {
              partial.content.push({ type: "text", text: "" });
              yield { type: "text_start", contentIndex, partial };
              partial.content[contentIndex].text = block.text;
              yield { type: "text_delta", contentIndex, delta: block.text, partial };
              yield { type: "text_end", contentIndex, content: block.text, partial };
            } else {
              partial.content.push({ ...block, arguments: {} });
              yield { type: "toolcall_start", contentIndex, partial };
              partial.content[contentIndex] = block;
              yield { type: "toolcall_delta", contentIndex, delta: JSON.stringify(block.arguments), partial };
              yield { type: "toolcall_end", contentIndex, toolCall: block, partial };
            }
          }`,
      )
      .replace(
        'setTimeout(resolve, source.includes("WAIT_FOR_PARENT") ? 8000 : 1000)',
        "setImmediate(resolve)",
      ),
  );
  await mkdir(join(root, "producer/node_modules/@earendil-works"), { recursive: true });
  await symlink(piModules, join(root, "producer/node_modules/@earendil-works/pi-coding-agent"));
  await symlink(
    join(piModules, "node_modules/@earendil-works/pi-ai"),
    join(root, "producer/node_modules/@earendil-works/pi-ai"),
  );
  run(tsc, [
    "--rewriteRelativeImportExtensions",
    "--noCheck",
    "--skipLibCheck",
    "--module",
    "nodenext",
    "--moduleResolution",
    "nodenext",
    "--target",
    "es2022",
    ...[
      "subagent/index.ts",
      "subagent/tui-worker-test-provider.ts",
      "background-job/index.ts",
      "subagent/tui-worker-extension.ts",
      "terminal/topology.ts",
    ].map((file) => join(root, "producer", file)),
  ]);
  await mkdir(join(env.PI_CODING_AGENT_DIR, "extensions"));
  await symlink(
    join(fullExtensions, "index.ts"),
    join(env.PI_CODING_AGENT_DIR, "extensions/index.ts"),
  );
  await symlink(launchPackages, join(env.PI_CODING_AGENT_DIR, "deploy-generation"));
  await mkdir(join(env.PI_CODING_AGENT_DIR, "skills"));
  for (const name of ["github-repo-search", "remindctl"])
    await symlink(
      join(fullExtensions, "skills", name),
      join(env.PI_CODING_AGENT_DIR, "skills", name),
    );
  await symlink(
    join(launchPackages, "forge-skill"),
    join(env.PI_CODING_AGENT_DIR, "skills/forge-pr"),
  );
  await writeFile(
    providerEntry,
    `import provider from ${JSON.stringify(join(root, "producer/subagent/tui-worker-test-provider.js"))};
import { writeFile } from 'node:fs/promises';
export default async (pi) => {
  await provider(pi); let rootTui = false;
  // Public Pi naming API: same session_info_changed route as /name, not backend mutation.
  pi.on('input', (event) => {
    if(process.env.PI_TUI_WORKER_MANIFEST && event.text === ${JSON.stringify(renameWorkerInput)}) pi.setSessionName(${JSON.stringify(renamedWorkerTitle)});
  });
  pi.on('session_start', (_event, ctx) => { rootTui = ctx.hasUI && !process.env.PI_TUI_WORKER_MANIFEST; if(rootTui) pi.setSessionName('Parity root'); });
  pi.on('resources_discover', async () => { if(rootTui) await writeFile(${JSON.stringify(join(root, "root-ready"))},'ready'); });
}`,
  );
  const rootSession = join(root, "root.jsonl");
  const daemonReady = changed(env.PASEO_HOME, async () => {
    try {
      return (
        JSON.parse(await readFile(join(env.PASEO_HOME, "paseo.pid"), "utf8")).listen ===
        env.PASEO_LISTEN
      );
    } catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return false;
      throw error;
    }
  });
  const daemon = spawnIsolated(paseo, ["daemon", "run", "--home", env.PASEO_HOME], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  processes.push(daemon);
  const daemonLog = createWriteStream(join(root, "daemon-stdout.log"));
  daemon.stdout.pipe(daemonLog);
  daemon.stderr.pipe(daemonLog);
  await daemonReady;
  const { createLeanHostClient } = await import(
    pathToFileURL(join(installed, "packages/client/dist/node/lean.js"))
  );
  const { readDaemonInstance } = await import(
    pathToFileURL(join(installed, "packages/server/dist/server/server/daemon-files.js"))
  );
  const instance = await readDaemonInstance(env.PASEO_HOME);
  assert(instance.ownerEndpoint.startsWith(root));
  client = createLeanHostClient(instance.ownerEndpoint, {
    clientId: `parity-${nonce}`,
    clientType: "cli",
    appVersion: "0.22.0",
    reconnect: { enabled: false },
  });
  await client.connect();
  await client.fetchAgents({ filter: { includeBackground: true }, subscribe: {} });
  async function waitAgent(session, title) {
    let unsubscribe;
    try {
      return await within(
        new Promise((resolve, reject) => {
          const inspect = (agent) => {
            if (
              agent.persistence?.nativeHandle === session &&
              (title === undefined || agent.title === title)
            )
              resolve(agent);
          };
          unsubscribe = client.subscribe((event) => {
            if (event.type === "agent_update" && event.payload.kind === "upsert")
              inspect(event.payload.agent);
          });
          imported().then((agents) => agents.forEach(inspect), reject);
        }),
        `No imported ${title} chat for ${session}`,
      );
    } finally {
      unsubscribe?.();
    }
  }
  async function waitWorkspaceName(id, name) {
    let unsubscribe;
    try {
      return await within(
        new Promise((resolve, reject) => {
          const inspect = (workspace) => {
            if (workspace?.id === id && workspace.name === name) resolve(workspace);
          };
          unsubscribe = client.subscribe((event) => {
            if (event.type === "workspace_update" && event.payload.kind === "upsert")
              inspect(event.payload.workspace);
          });
          client.findWorkspace(id).then(inspect, reject);
        }),
        `Workspace ${id} did not show ${name}`,
      );
    } finally {
      unsubscribe?.();
    }
  }
  async function waitTerminals(matches) {
    const subscription = client.observeTerminals({});
    let unsubscribe;
    try {
      return await within(
        new Promise((resolve, reject) => {
          const inspect = (payload) => {
            if (matches(payload.terminals)) resolve(payload.terminals);
          };
          unsubscribe = subscription.subscribe({
            snapshot: inspect,
            update: (message) => inspect(message.payload),
            error: reject,
          });
          void subscription.ready.catch(reject);
        }),
        "Expected terminal collection change",
      );
    } finally {
      unsubscribe?.();
      await subscription.release();
    }
  }
  const rootReady = changed(root, async () => {
    try {
      return await readFile(join(root, "root-ready"), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  });
  const argv = [
    privatePi,
    "--provider",
    "harness-test",
    "--model",
    "mock",
    "--thinking",
    "off",
    "--session",
    rootSession,
    "PRIVATE_ROOT_READY",
  ];
  if (backend === "herdr") {
    run("hc", ["server", "start"]);
    await start("herdr", ["--session", "parity", "server"], /api socket:/);
    const native = json(
      "herdr",
      "workspace",
      "create",
      "--cwd",
      root,
      "--label",
      "Parity project",
      "--env",
      `PS1=${env.PS1}`,
    ).result;
    rootPane = native.root_pane.pane_id;
    run("herdr", [
      "pane",
      "wait-output",
      rootPane,
      "--match",
      env.PS1.trim(),
      "--timeout",
      "10000",
    ]);
    run("herdr", [
      "pane",
      "run",
      rootPane,
      `exec ${argv.map(quote).join(" ")} 2>${quote(join(root, "root.stderr.log"))}`,
    ]);
  } else {
    rootPane = run("tmux", [
      "-S",
      socket,
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-s",
      `parity-${nonce}`,
      "-c",
      root,
      ...argv,
    ]).trim();
  }
  await rootReady;
  if (backend === "herdr")
    await writeFile(
      join(root, "root-process.json"),
      run("herdr", ["pane", "process-info", "--pane", rootPane]),
    );
  console.log(`PASS ${backend} real direct Pi root ready; private port=${port}; real systemd`);
  const imported = async () =>
    (
      await client.fetchAgentHistory({ filter: { includeBackground: true }, page: { limit: 50 } })
    ).entries.map((item) => item.agent);
  const rootAgent = await waitAgent(rootSession);
  const rootWorkspace = await client.findWorkspace(rootAgent.workspaceId);
  assert(rootWorkspace.projectId);
  console.log(
    `PASS ${backend} root chat imported ${rootAgent.id} workspace=${rootAgent.workspaceId}`,
  );
  const sendRoot = (text) => {
    if (backend === "herdr") {
      run("herdr", ["pane", "send-text", rootPane, text]);
      run("herdr", ["pane", "send-keys", rootPane, "Enter"]);
    } else {
      run("tmux", ["-S", socket, "send-keys", "-t", rootPane, "-l", text]);
      run("tmux", ["-S", socket, "send-keys", "-t", rootPane, "Enter"]);
    }
  };
  const launched = changed(env.PI_TUI_WORKER_STATE_ROOT, async () => {
    const directory = join(env.PI_TUI_WORKER_STATE_ROOT, "workers");
    let names;
    try {
      names = await readdir(directory);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      try {
        return JSON.parse(await readFile(join(directory, name, "manifest.json"), "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  });
  sendRoot("PARITY_ROOT");
  worker = await launched;
  const load = (file) => import(pathToFileURL(join(root, "producer", file)));
  const { TuiWorkerTmux } = await load("subagent/tui-worker-tmux.js");
  const { callTuiWorker } = await load("subagent/tui-worker-client.js");
  const { workerRunning, workerUnit } = await load("subagent/worker-scope.js");
  workers = new TuiWorkerTmux();
  callWorker = callTuiWorker;
  await workers.waitReady(worker);
  assert.equal(await workerRunning(worker), true);
  assert.match(workerUnit(worker), /^pi-worker-[a-f0-9]{32}\.scope$/);
  assert.equal(
    run("systemctl", ["--user", "show", workerUnit(worker), "-p", "ActiveState", "--value"]).trim(),
    "active",
  );
  const workerAgent = await waitAgent(worker.sessionFile);
  const stateRoot = join(env.PI_CODING_AGENT_DIR, "state/background-jobs-v1");
  const { JobStore } = await load("background-job/store.js");
  const { BackgroundJobManager } = await load("background-job/manager.js");
  const { SystemdBackend } = await load("background-job/systemd.js");
  const store = new JobStore(stateRoot, join(root, "jobs-runtime"));
  await store.initialize();
  jobs = new BackgroundJobManager(
    store,
    new SystemdBackend(
      store,
      "tmux",
      process.execPath,
      join(root, "producer/background-job/runner.mjs"),
    ),
  );
  job = await changed(stateRoot, async () => (await store.listIds())[0]);
  const runtimeDirectory = join(env.HOME, ".pi/paseo-bridge/runtimes");
  const runtimeFor = async (session) => {
    for (const name of await readdir(runtimeDirectory)) {
      const record = JSON.parse(await readFile(join(runtimeDirectory, name), "utf8"));
      if (record.sessionFile === session) return record;
    }
  };
  const rootRuntime = await runtimeFor(rootSession),
    workerRuntime = await runtimeFor(worker.sessionFile);
  const jobLaunch = await changed(stateRoot, async () => {
    const record = await store.readLaunch(job);
    return record?.presentation && record;
  });
  assert.equal(jobLaunch.unit, `pi-job-${job}.service`);
  const launch = jobLaunch.presentation;
  assert.deepEqual(
    [rootRuntime.presentation.backend, workerRuntime.presentation.backend, launch.backend],
    backend === "herdr" ? ["herdr", "hc", "hc"] : ["tmux", "tmux", "tmux"],
  );
  const { HerdrTopologyBackend, TmuxTopologyBackend, findTopologyPane, topologyPaneId } =
    await import(
      pathToFileURL(join(installed, "node_modules/@taugoust/pi-terminal/dist/topology.js"))
    );
  nativeBackend =
    backend === "herdr"
      ? new HerdrTopologyBackend({ hcExecutable: nativeRoutes.hc })
      : new TmuxTopologyBackend(nativeRoutes.tmux, { utf8: true, maxBuffer: 16 * 1024 * 1024 });
  const nativeSocket = backend === "herdr" ? env.HERDR_SOCKET_PATH : socket;
  const nativeBefore = await nativeBackend.snapshot(nativeSocket);
  await writeFile(join(root, "native-before.json"), JSON.stringify(nativeBefore, null, 2));
  const nativePanes = [rootRuntime.presentation, workerRuntime.presentation, launch].map((ref) => {
    const pane = findTopologyPane(nativeBefore, ref);
    assert(pane, `Recorded source ${JSON.stringify(ref)} has no native presentation`);
    return pane;
  });
  const nativeIds = nativePanes.map((pane) => pane.id);
  const ids = nativePanes.map((pane) => topologyPaneId(nativeBefore, pane));
  const terminals = await waitTerminals((rows) =>
    ids.every((id) => rows.some((row) => row.id === id)),
  );
  assert.deepEqual(
    nativeBefore.panes
      .filter((pane) => nativeIds.includes(pane.id))
      .map((pane) => pane.id)
      .sort(),
    [...nativeIds].sort(),
  );
  const workerWorkspace = await client.findWorkspace(workerAgent.workspaceId);
  const jobWorkspace = await client.findWorkspace(
    terminals.find((row) => row.id === ids[2]).workspaceId,
  );
  assert.equal(workerWorkspace.projectId, rootWorkspace.projectId);
  assert.equal(workerWorkspace.background, true);
  assert.equal(jobWorkspace.background, true);
  console.log(`PASS ${backend} worker and job viewer workspaces remain background`);
  for (const [agent, id, title] of [
    [rootAgent, ids[0], "Parity root"],
    [workerAgent, ids[1], "Parity worker"],
  ]) {
    assert.equal(terminals.find((row) => row.id === id).workspaceId, agent.workspaceId);
    assert.equal(
      (await imported()).filter(
        (row) => row.persistence?.nativeHandle === agent.persistence.nativeHandle,
      ).length,
      1,
    );
    assert.equal((await waitAgent(agent.persistence.nativeHandle, title)).title, title);
  }
  assert.equal(terminals.find((row) => row.id === ids[2]).workspaceId, workerAgent.workspaceId);
  const { harnessReadOnlyDescriptorPath } = await import(
    pathToFileURL(join(bridge, "extension/permission-gate-operator.js"))
  );
  const { callHarnessReadOnly } = await import(
    pathToFileURL(join(bridge, "plugin/server/harness-readonly-transport.ts"))
  );
  const descriptor = JSON.parse(
    await readFile(
      harnessReadOnlyDescriptorPath(join(env.HOME, ".pi/paseo-bridge"), workerAgent.id),
      "utf8",
    ),
  );
  const listPublicJobs = () =>
    callHarnessReadOnly(descriptor, "jobs.list", {
      sessionId: workerRuntime.sessionId,
      limit: 10,
    });
  const phaseFailures = [];
  async function publicPhase(name, perform) {
    checkBoundary();
    try {
      await perform();
      console.log(`PASS ${backend} ${name}`);
    } catch (error) {
      phaseFailures.push(error);
      console.error(`FAIL ${backend} ${name}: ${error.stack ?? error}`);
      await writeFile(join(root, `${name}-failure.txt`), error.stack ?? String(error));
    }
    checkBoundary();
  }
  async function attach(terminalId, input, expected) {
    let output = "",
      replayDone,
      outputDone;
    const replay = new Promise((resolve) => {
      replayDone = resolve;
    });
    const complete = new Promise((resolve) => {
      outputDone = resolve;
    });
    const subscription = client.observeTerminal(terminalId, (event) => {
      if (event.type === "replay" && event.replay.type === "end") replayDone();
      let data = new Uint8Array();
      if (event.type === "output") data = event.data;
      else if (event.replay.type === "data") data = event.replay.data;
      output += new TextDecoder().decode(data);
      if (output.includes(expected)) outputDone();
    });
    try {
      assert.equal((await subscription.ready).error, null);
      await within(replay, `terminal ${terminalId} missing replay`);
      client.sendTerminalInput(terminalId, { type: "resize", rows: 31, cols: 97, intent: "claim" });
      if (input) client.sendTerminalInput(terminalId, { type: "input", data: input });
      await within(complete, `terminal ${terminalId} missing ${expected}`);
      return output;
    } finally {
      await subscription.release();
      await writeFile(join(root, `${terminalId}-attach.txt`), output);
    }
  }
  async function chatInput(agent, id, input, acknowledgement) {
    let completed,
      sawAck = false;
    const chatDone = new Promise((resolve) => {
      completed = resolve;
    });
    const chat = client.subscribeAgentTimeline(agent.id, (message) => {
      sawAck ||= JSON.stringify(message).includes(acknowledgement);
      if (
        message.type === "agent_stream" &&
        message.payload.event.type === "turn_completed" &&
        sawAck
      )
        completed();
    });
    try {
      await chat.ready;
      await attach(id, `${input}\r`, acknowledgement);
      await within(chatDone, `Chat ${agent.id} did not finish its terminal-input turn`);
      const timeline = await client.fetchAgentTimeline(agent.id);
      assert(JSON.stringify(timeline).includes(input));
      assert(JSON.stringify(timeline).includes(acknowledgement));
    } finally {
      await chat.release();
    }
  }
  for (const [agent, id] of [
    [rootAgent, ids[0]],
    [workerAgent, ids[1]],
  ])
    await chatInput(agent, id, "PRIVATE_ATTACH_INPUT", "ACK_PRIVATE_ATTACH_INPUT");
  // Open the exact public job entry, not a separately discovered terminal or rewritten ID.
  await publicPhase("jobs-list-open", async () => {
    const listing = await listPublicJobs();
    const entries = listing.items.filter((item) => item.jobId === job);
    await writeFile(join(root, "jobs-list.json"), JSON.stringify(listing, null, 2));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].terminalId, ids[2]);
    await attach(entries[0].terminalId, "", "child-job-marker");
  });
  assert.equal(await workerRunning(worker), true);
  assert.equal((await jobs.get(job)).status, "running");
  const rootNative = nativeBefore.panes.find((pane) => pane.id === rootPane);
  assert.match(rootNative.title, /Parity root/);
  assert.equal(
    nativeBefore.panes.find((pane) => pane.id === nativeIds[1]).containerName,
    "parity-worker",
  );
  await client.fetchWorkspaces({ filter: { includeBackground: true }, subscribe: {} });
  // Rename the live worker through its Pi input/API, then observe normal alias projection.
  const workerNative = nativeBefore.panes.find((pane) => pane.id === nativeIds[1]);
  const workerAliasChanged = changed(env.PASEO_HOME, async () => {
    const pane = (await nativeBackend.snapshot(nativeSocket)).panes.find(
      (row) => row.id === nativeIds[1],
    );
    return pane?.title === renamedWorkerAlias && pane.containerName === renamedWorkerAlias && pane;
  });
  const workerTitleChanged = waitAgent(workerAgent.persistence.nativeHandle, renamedWorkerTitle);
  const workerWorkspaceChanged = waitWorkspaceName(workerAgent.workspaceId, renamedWorkerTitle);
  const [renamedAgent, renamedWorkspace, renamedPane] = await Promise.all([
    workerTitleChanged,
    workerWorkspaceChanged,
    workerAliasChanged,
    chatInput(workerAgent, ids[1], renameWorkerInput, "ACK_PRIVATE_RENAME_WORKER"),
  ]);
  assert.equal(renamedAgent.id, workerAgent.id);
  assert.equal(renamedWorkspace.id, workerAgent.workspaceId);
  assert.equal(renamedWorkspace.title, renamedWorkerTitle);
  assert.equal(renamedWorkspace.projectId, rootWorkspace.projectId);
  assert.equal(renamedPane.containerId, workerNative.containerId);
  assert.equal(renamedPane.sessionId, workerNative.sessionId);
  assert.equal(await workerRunning(worker), true);
  await writeFile(join(root, "native-worker-renamed.json"), JSON.stringify(renamedPane, null, 2));
  const renameNative = (title) =>
    nativeBackend.setTitle(nativeSocket, { kind: "container", id: rootNative.containerId }, title);
  const nativeName = async () =>
    (await nativeBackend.snapshot(nativeSocket)).panes.find((pane) => pane.id === rootPane)
      .containerName;
  assert.equal(
    (await waitWorkspaceName(rootAgent.workspaceId, "Parity root")).title,
    "Parity root",
  );
  await renameNative("Parity pinned");
  assert.equal(await nativeName(), "Parity pinned");
  assert.equal((await client.findWorkspace(rootAgent.workspaceId)).name, "Parity root");
  await client.setWorkspaceTitle(rootAgent.workspaceId, null);
  await renameNative("Parity renamed");
  assert.equal(
    (await waitWorkspaceName(rootAgent.workspaceId, "Parity renamed")).name,
    "Parity renamed",
  );
  assert.equal(await nativeName(), "Parity renamed");
  // Native viewers are disposable; their underlying source and ownership are not.
  const { workerLockPath } = await load("subagent/worker-scope.js");
  const { HcTerminal } = await load("terminal/hc.js");
  const hc =
    backend === "herdr" ? await HcTerminal.discover({ socketPath: env.HC_SOCKET }) : undefined;
  async function sourceIdentity() {
    checkBoundary();
    const current = await runtimeFor(worker.sessionFile);
    const manifest = JSON.parse(
      await readFile(join(worker.sessionFile, "../manifest.json"), "utf8"),
    );
    const flockHeld = await workerRunning(worker);
    assert.equal(flockHeld, true);
    const unit = workerUnit(worker);
    const active = run("systemctl", [
      "--user",
      "show",
      unit,
      "-p",
      "ActiveState",
      "--value",
    ]).trim();
    assert.equal(active, "active");
    const stat = await readFile(`/proc/${current.pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    assert(!["Z", "X", "x"].includes(fields[0]));
    let source;
    if (hc) {
      const terminal = await hc.get(worker.placement.paneId);
      assert.equal(terminal.state, "live");
      source = {
        socket: worker.placement.socketPath,
        address: terminal.address,
        processId: terminal.processId,
        nonce: terminal.labels["pi.worker.nonce"],
      };
    } else {
      const snapshot = await nativeBackend.snapshot(nativeSocket);
      const pane = snapshot.panes.find((row) => row.id === nativeIds[1]);
      assert(pane && !pane.exited, "Original worker pane disappeared");
      source = {
        socket: snapshot.socket,
        serverId: snapshot.serverId,
        pane: pane.id,
        processId: pane.processId,
      };
    }
    return {
      runtime: Object.fromEntries(
        [
          "pid",
          "processStartToken",
          "sessionId",
          "sessionFile",
          "agentId",
          "taskId",
          "attempt",
          "workerEpoch",
          "runtimeId",
          "childId",
          "parentSessionId",
        ].map((key) => [key, current[key]]),
      ),
      manifest,
      processStart: fields[19],
      unit,
      active,
      flock: workerLockPath(worker),
      flockHeld,
      source,
      workerDirectories: (await readdir(join(env.PI_TUI_WORKER_STATE_ROOT, "workers"))).sort(),
    };
  }
  const beforeViewerClose = await sourceIdentity();
  assert.equal(beforeViewerClose.runtime.pid, workerRuntime.pid);
  assert.equal(beforeViewerClose.runtime.sessionId, workerRuntime.sessionId);
  assert.equal(beforeViewerClose.runtime.workerEpoch, worker.workerEpoch);
  const viewerBefore = (await nativeBackend.snapshot(nativeSocket)).panes.find(
    (pane) => pane.id === nativeIds[1],
  );
  assert(viewerBefore);
  let viewerEvidence;
  if (backend === "herdr") {
    assert.equal(viewerBefore.hosted.socketPath, worker.placement.socketPath);
    assert.equal(viewerBefore.hosted.terminal.address, worker.placement.paneId);
    assert.equal(
      viewerBefore.hosted.terminal.labels["pi.worker.nonce"],
      worker.placement.ownershipNonce,
    );
    assert.deepEqual(viewerBefore.argv, [nativeRoutes.hc, "attach", worker.placement.paneId]);
    run("herdr", ["pane", "close", viewerBefore.id]);
    const after = await nativeBackend.snapshot(nativeSocket);
    assert.equal(
      after.panes.some((pane) => pane.id === viewerBefore.id),
      false,
    );
    assert(after.panes.some((pane) => pane.id === rootPane));
    viewerEvidence = { closed: viewerBefore, after };
  } else {
    // The tmux pane is the workload. Close only our independent native attach client.
    const clients = () =>
      run("tmux", ["-S", socket, "list-clients", "-F", "#{client_pid} #{client_name}"])
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(" "));
    const previousClients = new Set(clients().map(([pid]) => pid));
    const attachment = nativeBackend.attach(nativeSocket, viewerBefore, { proxy: tmuxProxy });
    const nativeViewer = spawnIsolated(
      "script",
      [
        "--quiet",
        "--return",
        "--command",
        `stty rows 31 cols 97; exec ${[attachment.command, ...attachment.args].map(quote).join(" ")}`,
        "/dev/null",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    processes.push(nativeViewer);
    const viewerExit = new Promise((resolve) => nativeViewer.once("exit", resolve));
    let viewerOutput = "";
    await within(
      new Promise((resolve, reject) => {
        const inspect = (chunk) => {
          viewerOutput += chunk;
          if (viewerOutput.includes("ACK_PRIVATE_RENAME_WORKER")) resolve();
        };
        nativeViewer.stdout.on("data", inspect);
        nativeViewer.stderr.on("data", inspect);
        nativeViewer.once("error", reject);
        nativeViewer.once("exit", (code) =>
          reject(new Error(`Native viewer exited ${code}: ${viewerOutput}`)),
        );
      }),
      "Independent tmux viewer did not render the worker",
    );
    const attached = clients().filter(([pid]) => !previousClients.has(pid));
    assert.equal(attached.length, 1);
    const [pid, clientName] = attached[0];
    assert((await readFile(`/proc/${pid}/cmdline`, "utf8")).includes(socket));
    let ancestor = Number(pid);
    while (ancestor > 1 && ancestor !== nativeViewer.pid) {
      const status = await readFile(`/proc/${ancestor}/status`, "utf8");
      ancestor = Number(/^PPid:\s+(\d+)$/m.exec(status)[1]);
    }
    assert.equal(
      ancestor,
      nativeViewer.pid,
      "Refuse to detach a client not spawned by this fixture",
    );
    run("tmux", ["-S", socket, "detach-client", "-t", clientName]);
    assert.equal(await within(viewerExit, "Owned tmux viewer did not detach"), 0);
    assert.equal(
      clients().some(([candidate]) => candidate === pid),
      false,
    );
    viewerEvidence = { attachment, pid, clientName, output: viewerOutput };
  }
  // Two fresh daemon persists: the second ends a reconcile that began after the close.
  const topologyFile = join(env.PASEO_HOME, "tmux-topology.json");
  const persists = new Set();
  await changed(env.PASEO_HOME, async () => {
    persists.add((await stat(topologyFile, { bigint: true })).mtimeNs);
    return persists.size > 2;
  });
  const afterViewerClose = await sourceIdentity();
  assert.deepEqual(afterViewerClose, beforeViewerClose);
  await writeFile(
    join(root, "native-viewer-close.json"),
    JSON.stringify({ beforeViewerClose, viewerEvidence, afterViewerClose }, null, 2),
  );
  console.log(`PASS ${backend} external owned viewer close preserves live original worker`);
  await publicPhase("worker-public-reopen", async () => {
    const listed = await waitTerminals((rows) => rows.some((row) => row.id === ids[1]));
    assert.equal(listed.find((row) => row.id === ids[1]).workspaceId, workerAgent.workspaceId);
    await chatInput(workerAgent, ids[1], "PRIVATE_REOPEN_INPUT", "ACK_PRIVATE_REOPEN_INPUT");
  });
  const afterPublicReopen = await sourceIdentity();
  assert.deepEqual(afterPublicReopen, beforeViewerClose);
  await writeFile(
    join(root, "worker-reopen.json"),
    JSON.stringify({ beforeViewerClose, afterPublicReopen }, null, 2),
  );
  if (phaseFailures.length)
    throw new AggregateError(phaseFailures, "New public parity phases failed");
  // Ordinary running jobs must veto archive without cancellation or loss of the worker.
  const refusedClose = await client.killTerminal(ids[1]);
  const workerAliveAfterRefusal = await workerRunning(worker);
  const jobAfterRefusal = (await listPublicJobs()).items.find((item) => item.jobId === job);
  await writeFile(
    join(root, "worker-close-running-job.json"),
    JSON.stringify({ response: refusedClose, workerAliveAfterRefusal, jobAfterRefusal }, null, 2),
  );
  assert.equal(refusedClose.success, false);
  assert.match(refusedClose.error, /active\/starting or adopted background jobs/i);
  assert(refusedClose.error.includes(job));
  assert.equal(workerAliveAfterRefusal, true);
  assert.equal(jobAfterRefusal.status, "running");
  await waitTerminals((rows) => ids.every((id) => rows.some((row) => row.id === id)));
  // Public Pi tool calls perform the explicit cancel/reap. Each chatInput waits for
  // the real turn_completed event and saved ACK before the next operation.
  await chatInput(workerAgent, ids[1], `PRIVATE_JOB_CANCEL ${job}`, "ACK_PRIVATE_JOB_CANCEL");
  const cancelledJob = (await listPublicJobs()).items.find((item) => item.jobId === job);
  assert.equal(cancelledJob.status, "cancelled");
  await chatInput(workerAgent, ids[1], `PRIVATE_JOB_REAP ${job}`, "ACK_PRIVATE_JOB_REAP");
  assert.equal(
    (await listPublicJobs()).items.some((item) => item.jobId === job),
    false,
  );
  jobReaped = true;
  assert.equal(await workerRunning(worker), true);
  const closedWorker = await client.killTerminal(ids[1]);
  await writeFile(
    join(root, "worker-close-after-job-reap.json"),
    JSON.stringify(closedWorker, null, 2),
  );
  assert.equal(closedWorker.success, true);
  assert.equal(await workerRunning(worker), false);
  const archivedWorker = (await client.fetchAgent(workerAgent.id)).agent;
  assert.equal(archivedWorker.status, "closed");
  assert.equal(typeof archivedWorker.archivedAt, "string");
  await waitTerminals((rows) => !rows.some((row) => [ids[1], ids[2]].includes(row.id)));
  const afterWorkerClose = await nativeBackend.snapshot(nativeSocket);
  assert.equal(
    afterWorkerClose.panes.some((pane) => nativeIds.slice(1).includes(pane.id)),
    false,
  );
  assert.equal(
    afterWorkerClose.panes.some((pane) => pane.id === rootPane),
    true,
  );
  await writeFile(
    join(root, "native-after-worker-close.json"),
    JSON.stringify(afterWorkerClose, null, 2),
  );
  worker = undefined;
  await client.archiveAgent(rootAgent.id);
  await waitTerminals((rows) => ids.every((id) => !rows.some((row) => row.id === id)));
  let nativeAfter;
  try {
    nativeAfter = (await nativeBackend.snapshot(nativeSocket)).panes;
  } catch (error) {
    if (!nativeBackend.isMissingServerError(error, nativeSocket)) throw error;
    nativeAfter = [];
  }
  assert.deepEqual(
    nativeAfter.filter((pane) => nativeIds.includes(pane.id)),
    [],
  );
  assert.match(await readFile(rootSession, "utf8"), /ACK_PRIVATE_ATTACH_INPUT/);
  assert.match(
    await readFile(workerAgent.persistence.nativeHandle, "utf8"),
    /ACK_PRIVATE_ATTACH_INPUT/,
  );
  assert.match(
    await readFile(workerAgent.persistence.nativeHandle, "utf8"),
    /ACK_PRIVATE_RENAME_WORKER/,
  );
  assert.match(
    await readFile(workerAgent.persistence.nativeHandle, "utf8"),
    /ACK_PRIVATE_REOPEN_INPUT/,
  );
  assert.match(
    await readFile(workerAgent.persistence.nativeHandle, "utf8"),
    /ACK_PRIVATE_JOB_CANCEL/,
  );
  assert.match(
    await readFile(workerAgent.persistence.nativeHandle, "utf8"),
    /ACK_PRIVATE_JOB_REAP/,
  );
  await client.close();
  client = undefined;
  console.log(
    `PASS ${backend} terminal-tab close and root archive save both chats and remove all three terminals`,
  );
  const result = {
    backend,
    port,
    installed,
    producer,
    bridge,
    pi,
    rootAgent: rootAgent.id,
    workerAgent: workerAgent.id,
    job,
    terminals: ids,
    backgroundWorkspaces: [workerWorkspace, jobWorkspace].map(({ id, background }) => ({
      id,
      background,
    })),
    elapsedMs: Math.round(performance.now() - startedAt),
    cpu: process.cpuUsage(cpuStartedAt),
  };
  await writeFile(join(root, "result.json"), JSON.stringify(result, null, 2));
  console.log(`PASS parity ${JSON.stringify(result)}`);
} catch (error) {
  failure = error;
  await writeFile(join(root, "failure.txt"), error.stack ?? String(error));
} finally {
  if (client) await client.close().catch((error) => cleanupErrors.push(error));
  if (job && jobs && !jobReaped) await jobs.cancel(job).catch((error) => cleanupErrors.push(error));
  if (worker && workers) {
    await callWorker(worker, { operation: "cancel" }).catch((error) => cleanupErrors.push(error));
    await workers.reap(worker).catch((error) => cleanupErrors.push(error));
  }
  for (const [file, args] of [
    [paseo, ["daemon", "stop", "--home", env.PASEO_HOME]],
    ...(backend === "herdr"
      ? [
          ["herdr", ["server", "stop"]],
          ["hc", ["server", "stop"]],
        ]
      : [["tmux", ["-S", socket, "kill-server"]]]),
  ]) {
    try {
      run(file, args);
    } catch (error) {
      if (file !== "tmux" || !nativeBackend?.isMissingServerError(error, socket))
        cleanupErrors.push(error);
    }
  }
  for (const child of processes) child.kill("SIGTERM");
  assert.equal(
    (await readdir(root)).includes("forbidden-tmux"),
    false,
    "A default or foreign tmux call was refused",
  );
  console.log(`EVIDENCE=${root}`);
}
if (failure)
  throw new AggregateError([failure, ...cleanupErrors], "Private terminal parity E2E failed");
if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Private fixture cleanup failed");
