// Offline real-service fixture: installed-daemon-smoke + pae subagent/hc-worker.test.mjs.
// Run under cpu-slot/timeout with unwrapped immutable Pi/Paseo and explicit source/package paths.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { watch, createWriteStream } from "node:fs";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [installed, pi, piModules, producer, bridge, tsc, tmuxProxy] = process.argv.slice(2);
assert(
  tmuxProxy,
  "usage: fixture PASEO_INSTALL PI PI_MODULE_ROOT PRODUCER_SOURCE BRIDGE_PACKAGE TSC TMUX_PROXY",
);
const nonce = randomBytes(12).toString("hex");
assert(pi.startsWith("/nix/store/"), "use raw immutable Pi, never the deployed wrapper");
const root = await mkdtemp("/tmp/hc-e2e-");
console.log(`PRIVATE_ROOT=${root}`);
const paseo = join(root, "bin/paseo");
const env = {
  PATH: process.env.PATH,
  HOME: join(root, "home"),
  PASEO_HOME: join(root, "paseo"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: join(root, "runtime"),
  TMPDIR: join(root, "tmp"),
  DBUS_SESSION_BUS_ADDRESS:
    process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=/run/user/${process.getuid()}/bus`,
  SHELL: "/bin/sh",
  TERM: "xterm-256color",
  HC_SESSION: "e2e",
  HC_SOCKET: join(root, "runtime/herdr-core/e2e.sock"),
  HERDR_SOCKET_PATH: join(root, "config/herdr/sessions/e2e/herdr.sock"),
  HERDR_ENV: "1",
  PI_CODING_AGENT_DIR: join(root, "agent"),
  PASEO_TMUX_PANE_PROXY: tmuxProxy,
  PI_PASEO_BRIDGE_FORCE: "1",
  PI_PASEO_BRIDGE_NO_TITLE: "1",
  PASEO_CLI: paseo,
  PI_REAL_BIN: pi,
  PASEO_TERMINAL_TOPOLOGY: "1",
  TMUX_TMPDIR: join(root, "tmp"),
  PASEO_TMUX_SOCKETS: JSON.stringify([join(root, "tmux.sock")]),
  PASEO_TMUX_DEFAULT_SOCKET: join(root, "tmux.sock"),
  PASEO_RELAY_ENABLED: "false",
  PASEO_NODE_ENV: "production",
  PASEO_LOG_FORMAT: "json",
};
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
])
  await mkdir(join(root, name), { mode: 0o700 });
// systemctl uses the manager's private socket, not DBUS_SESSION_BUS_ADDRESS.
// Only the socket is shared; all transient unit names and runtime data are private.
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
await writeFile(
  join(env.PASEO_HOME, "config.json"),
  JSON.stringify({
    version: 1,
    daemon: { listen: env.PASEO_LISTEN, relay: { enabled: false } },
    agents: {
      providers: {
        pi: {
          command: [process.execPath, join(bridge, "shim/pi-paseo-shim.js")],
          env: { PI_REAL_BIN: pi },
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
await writeFile(
  join(env.PI_CODING_AGENT_DIR, "settings.json"),
  JSON.stringify({ packages: [], defaultProvider: "harness-test", defaultModel: "mock" }),
);
await mkdir(join(root, "bin"));
await symlink(pi, join(root, "bin/pi"));
await writeFile(
  paseo,
  `#!/bin/sh\nexec '${process.execPath}' --preserve-symlinks --preserve-symlinks-main '${join(installed, "packages/cli/dist/index.js")}' "$@"\n`,
  { mode: 0o700 },
);
const tmux = execFileSync("which", ["tmux"], { encoding: "utf8" }).trim();
await writeFile(
  join(root, "bin/tmux"),
  `#!/bin/sh\n[ "$1" != -u ] || shift\n[ "$1" = -S ] && [ "$2" = '${root}/tmux.sock' ] || { echo 'fixture refuses non-private tmux' >&2; exit 64; }\nexec '${tmux}' -u "$@"\n`,
  { mode: 0o700 },
);
env.PATH = `${root}/bin:${env.PATH}`;
Object.assign(process.env, env);
for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
const run = (file, args = []) =>
  execFileSync(file, args, { env, encoding: "utf8", timeout: 20000 });
const json = (file, ...args) => JSON.parse(run(file, args));
const processes = [];
async function within(promise, message, milliseconds = 10000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function start(file, args, ready) {
  const child = spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  processes.push(child);
  let output = "";
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${file} readiness timeout: ${output}`)),
      30000,
    );
    const data = (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
      if (ready.test(output)) {
        clearTimeout(timer);
        resolve(child);
      }
    };
    child.stdout.on("data", data);
    child.stderr.on("data", data);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${file} exited ${code}: ${output}`));
    });
  });
  return done;
}
async function changed(directory, check) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      observer.close();
      reject(new Error(`No expected event in ${directory}`));
    }, 30000);
    const observer = watch(directory, { recursive: true }, async () => {
      try {
        const result = await check();
        if (result) {
          clearTimeout(timer);
          observer.close();
          resolve(result);
        }
      } catch (error) {
        clearTimeout(timer);
        observer.close();
        reject(error);
      }
    });
    observer.emit("change");
  });
}
let workers, worker, jobs, job, client, callWorker;
const socket = join(root, "tmux.sock");
const cleanupErrors = [];
let failure;
try {
  run("systemctl", ["--user", "is-system-running"]);
  run("hc", ["server", "start"]);
  await start("herdr", ["--session", "e2e", "server"], /api socket:/);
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
  // The installed smoke's PID lock is published only after the listen succeeds.
  const daemon = spawn(paseo, ["daemon", "run", "--home", env.PASEO_HOME], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  processes.push(daemon);
  const daemonLog = createWriteStream(join(root, "daemon-stdout.log"));
  daemon.stdout.pipe(daemonLog);
  daemon.stderr.pipe(daemonLog);
  await daemonReady;
  console.log(`PASS private Paseo/hc/Herdr ready port=${port}; real user systemd`);
  const native = json("herdr", "workspace", "create", "--label", "private-e2e").result;
  env.HERDR_PANE_ID = native.root_pane.pane_id;
  process.env.HERDR_PANE_ID = env.HERDR_PANE_ID;
  await cp(producer, join(root, "producer"), {
    recursive: true,
    filter: (file) => !/(^|\/)(\.git|node_modules|result)(\/|$)/.test(file),
  });
  // Keep the existing offline provider, but end its job explicitly instead of racing sleep 30.
  const providerFile = join(root, "producer/subagent/tui-worker-test-provider.ts");
  const providerText = await readFile(providerFile, "utf8");
  const oldCommand = JSON.stringify("printf child-job-marker; sleep 30");
  assert.equal(providerText.split(oldCommand).length, 2);
  run("mkfifo", [join(root, "job-release")]);
  await writeFile(
    providerFile,
    providerText
      .replace(
        oldCommand,
        JSON.stringify(`printf child-job-marker; exec cat < '${root}/job-release'`),
      )
      .replace(
        JSON.stringify("Deterministic completed task."),
        'source.includes("PRIVATE_REATTACH_INPUT") ? "ACK_PRIVATE_REATTACH_INPUT" : source.includes("PRIVATE_ATTACH_INPUT") ? "ACK_PRIVATE_ATTACH_INPUT" : "Deterministic completed task."',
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
      "subagent/tui-worker-tmux.ts",
      "subagent/tui-worker-test-provider.ts",
      "subagent/tui-worker-test-empty-jobs.ts",
      "background-job/index.ts",
      "subagent/tui-worker-extension.ts",
    ].map((file) => join(root, "producer", file)),
  ]);
  const load = (file) =>
    import(pathToFileURL(join(root, "producer", file.replace(/\.ts$/, ".js"))));
  const { TuiWorkerTmux } = await load("subagent/tui-worker-tmux.ts");
  const { ownerLockPath, takeOwnerLock } = await load("subagent/owner-lock.ts");
  const { workerRunning, workerUnit } = await load("subagent/worker-scope.ts");
  const { callTuiWorker } = await load("subagent/tui-worker-client.ts");
  callWorker = callTuiWorker;
  const { BackgroundJobManager } = await load("background-job/manager.ts");
  const { JobStore } = await load("background-job/store.ts");
  const { SystemdBackend } = await load("background-job/systemd.ts");
  const { presentationTerminalId, herdrProjectId, herdrWorkspaceId } = await import(
    pathToFileURL(join(installed, "node_modules/@taugoust/pi-terminal/dist/presentation.js"))
  );
  const { terminalTopologyId, HerdrTopologyBackend } = await import(
    pathToFileURL(join(installed, "node_modules/@taugoust/pi-terminal/dist/topology.js"))
  );
  const imports = [
    "subagent/tui-worker-test-provider.js",
    "subagent/tui-worker-test-empty-jobs.js",
    "background-job/index.js",
    "subagent/tui-worker-extension.js",
  ].map((file) => join(root, "producer", file));
  imports.push(join(bridge, "extension/index.ts"));
  const entry = join(root, "entry.ts");
  await writeFile(
    entry,
    imports.map((file, i) => `import e${i} from ${JSON.stringify(file)};`).join("\n") +
      `\nexport default async(pi)=>{${imports.map((_, i) => `await e${i}(pi);`).join("")}}`,
  );
  const ownerSessionId = `private-parent-${nonce}`;
  takeOwnerLock(ownerLockPath(root, ownerSessionId));
  workers = new TuiWorkerTmux();
  worker = await workers.launch({
    ownerSessionId,
    taskId: `private-task-${nonce}`,
    attempt: 1,
    cwd: root,
    parentDisposition: "native",
    launcher: pi,
    launchMode: "none",
    caller: await workers.resolveCaller(),
    model: "harness-test/mock",
    workerExtension: entry,
    directory: join(root, "workers/1"),
    groupId: `subagent-job-${nonce}`,
    childId: `subagent-child-${randomBytes(12).toString("hex")}`,
  });
  await workers.waitReady(worker);
  assert.equal(await workerRunning(worker), true);
  console.log(`PASS real Pi worker ${JSON.stringify(worker.placement)}`);
  env.PI_TUI_WORKER_MANIFEST = join(root, "workers/1/manifest.json");
  process.env.PI_TUI_WORKER_MANIFEST = env.PI_TUI_WORKER_MANIFEST;
  const stateRoot = join(env.PI_CODING_AGENT_DIR, "state/background-jobs-v1");
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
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
  const launched = changed(stateRoot, async () => {
    for (const id of await store.listIds()) {
      const launch = await store.readLaunch(id);
      if (launch?.presentation) return id;
    }
  });
  const prompted = await callTuiWorker(worker, {
    operation: "prompt",
    mode: "follow_up",
    message: "RUN_LOCAL_JOB",
  });
  assert.equal(prompted.ok, true);
  job = await launched;
  const launch = await store.readLaunch(job);
  const presentation = launch.presentation;
  assert.equal(presentation.backend, "hc");
  const herdr = { ...worker.placement.herdr, backend: "herdr", tabId: worker.placement.windowId };
  const nativeTopology = new HerdrTopologyBackend();
  const nativeTerminalId = async (ref) => {
    const location = await nativeTopology.locatePane(ref.socketPath, ref.paneId);
    assert(location, `Missing native pane ${ref.paneId}`);
    assert.equal(location.serverId, ref.socketInode);
    assert.equal(location.sessionId, herdr.workspaceId);
    assert.equal(location.containerId, herdr.tabId);
    return presentationTerminalId(location.presentation);
  };
  const projectId = herdrProjectId(herdr),
    workspaceId = herdrWorkspaceId(herdr),
    jobTerminalId = await nativeTerminalId(presentation.herdr),
    workerTerminal = await nativeTerminalId(herdr);
  console.log(
    `EXPECTED ${JSON.stringify({ projectId, workspaceId, terminalId: jobTerminalId, job })}`,
  );
  const { createLeanHostClient } = await import(
    pathToFileURL(join(installed, "packages/client/dist/node/lean.js"))
  );
  const { readDaemonInstance } = await import(
    pathToFileURL(join(installed, "packages/server/dist/server/server/daemon-files.js"))
  );
  const instance = await readDaemonInstance(env.PASEO_HOME);
  assert(instance.ownerEndpoint.startsWith(root));
  const openClient = async () => {
    const connected = createLeanHostClient(instance.ownerEndpoint, {
      clientId: `hc-e2e-${nonce}`,
      clientType: "cli",
      appVersion: "0.22.0",
      reconnect: { enabled: false },
    });
    await connected.connect();
    return connected;
  };
  client = await openClient();
  const shellPrompt = `PRIVATE_TMUX_READY_${nonce}> `;
  const pane = run("tmux", [
    "-S",
    socket,
    "new-session",
    "-d",
    "-P",
    "-F",
    "#{pane_id}",
    "-s",
    `private-${nonce}`,
    "-e",
    `PS1=${shellPrompt}`,
    // Direct argv avoids a default-shell -c hop that strips PS1.
    "/bin/sh",
    "-i",
  ]).trim();
  const { readSnapshot } = await import(
    pathToFileURL(join(installed, "packages/server/dist/server/server/tmux-topology.js"))
  );
  const tmuxId = terminalTopologyId(
    "trm",
    "tmux",
    socket,
    (await readSnapshot(socket)).serverId,
    pane,
  );
  await changed(env.PASEO_HOME, async () =>
    (await client.listTerminals()).terminals.some((terminal) => terminal.id === tmuxId),
  );
  await attach(
    tmuxId,
    "printf 'RETAINED_%s\\n' 'TMUX_PROXY'\r",
    "RETAINED_TMUX_PROXY",
    undefined,
    shellPrompt.trimEnd(),
  );
  console.log(`PASS retained tmux pane proxy ${tmuxId}`);
  const runtimeDirectory = join(env.HOME, ".pi/paseo-bridge/runtimes");
  const runtimeRecord = async () => {
    for (const name of await readdir(runtimeDirectory)) {
      const record = JSON.parse(await readFile(join(runtimeDirectory, name), "utf8"));
      if (record.sessionFile === worker.sessionFile) return record;
    }
  };
  const bootstrap = await changed(runtimeDirectory, runtimeRecord);
  await writeFile(join(root, "runtime-before-import.json"), JSON.stringify(bootstrap, null, 2));
  assert.equal(
    bootstrap.presentation?.backend,
    "hc",
    "bridge publishes hc presentation before import",
  );
  const runtime = await changed(runtimeDirectory, async () => {
    const record = await runtimeRecord();
    return record?.agentId ? record : undefined;
  });
  assert.equal(runtime.presentation.backend, "hc");
  assert.equal(runtime.projectId, projectId);
  assert.equal(runtime.workspaceId, workspaceId);
  const agent = (await client.fetchAgent(runtime.agentId)).agent;
  assert.equal(agent.workspaceId, workspaceId);
  assert.equal(agent.persistence.nativeHandle, worker.sessionFile);
  assert.equal((await client.findWorkspace(workspaceId)).projectId, projectId);
  const imported = await client.fetchAgentHistory({
    filter: { includeBackground: true },
    page: { limit: 50 },
  });
  assert.equal(
    imported.entries.filter((item) => item.agent.persistence?.nativeHandle === worker.sessionFile)
      .length,
    1,
  );
  const projects = await client.listProjects();
  assert.equal(
    projects.projects.find((project) => project.projectId === projectId).projectId,
    projectId,
  );
  const { HcTerminal } = await import(
    pathToFileURL(join(installed, "node_modules/@taugoust/pi-terminal/dist/hc.js"))
  );
  const hc = await HcTerminal.discover({ socketPath: env.HC_SOCKET });
  const hosted = await hc.list({ includeFinished: true });
  const workerHosts = hosted.filter(
    (terminal) =>
      terminal.labels["pi.worker.nonce"] === worker.placement.ownershipNonce &&
      terminal.labels["pi.worker.group"] === worker.groupId,
  );
  const jobHosts = hosted.filter((terminal) => terminal.labels["pi.job"] === job);
  assert.equal(workerHosts.length, 1);
  assert.equal(jobHosts.length, 1);
  assert.equal(workerHosts[0].address, worker.placement.paneId);
  assert.equal(jobHosts[0].address, presentation.address);
  assert.equal(workerHosts[0].state, "live");
  assert.equal(jobHosts[0].state, "live");
  assert.notEqual(workerTerminal, jobTerminalId);
  let terminals, firstProjection, latestProjection;
  try {
    terminals = await changed(env.PASEO_HOME, async () => {
      const scoped = (await client.listTerminals(undefined, undefined, { workspaceId })).terminals;
      latestProjection = {
        request: { workspaceId },
        terminals: scoped,
        allTerminals: (await client.listTerminals()).terminals,
        launchPresentation: (await store.readLaunch(job)).presentation,
        workerPlacement: worker.placement,
        hc: (await hc.list()).map(({ address, labels }) => ({ address, labels })),
      };
      firstProjection ??= latestProjection;
      return [jobTerminalId, workerTerminal].every((id) =>
        scoped.some((terminal) => terminal.id === id && terminal.workspaceId === workspaceId),
      )
        ? scoped
        : undefined;
    });
  } finally {
    await writeFile(
      join(root, "projection-attach.txt"),
      JSON.stringify({ first: firstProjection, latest: latestProjection }, null, 2),
    );
  }
  for (const id of [jobTerminalId, workerTerminal]) {
    const matches = terminals.filter((terminal) => terminal.id === id);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].workspaceId, workspaceId);
    assert.equal(latestProjection.allTerminals.filter((terminal) => terminal.id === id).length, 1);
  }
  const { harnessReadOnlyDescriptorPath } = await import(
    pathToFileURL(join(bridge, "extension/permission-gate-operator.js"))
  );
  const { callHarnessReadOnly } = await import(
    pathToFileURL(join(bridge, "plugin/server/harness-readonly-transport.ts"))
  );
  const descriptorDirectory = join(env.HOME, ".pi/paseo-bridge");
  const descriptor = await changed(descriptorDirectory, async () => {
    try {
      return JSON.parse(
        await readFile(harnessReadOnlyDescriptorPath(descriptorDirectory, runtime.agentId), "utf8"),
      );
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
  });
  const listing = await callHarnessReadOnly(descriptor, "jobs.list", {
    sessionId: runtime.sessionId,
    limit: 10,
  });
  assert.equal(listing.items.find((item) => item.jobId === job).terminalId, jobTerminalId);
  console.log(
    `PASS imported exact Pi session agent=${runtime.agentId}; linked job=${job} terminal=${jobTerminalId}`,
  );
  async function attach(terminalId, input, expected, hcAddress, readyPrompt = "") {
    let events, dimensions;
    if (hcAddress) {
      events = spawn("hc", ["events", "--terminal", hcAddress, "--json"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      processes.push(events);
      let first, sized;
      const initial = new Promise((resolve) => {
        first = resolve;
      });
      dimensions = new Promise((resolve) => {
        sized = resolve;
      });
      createInterface({ input: events.stdout }).on("line", (line) => {
        const event = JSON.parse(line);
        first();
        const terminal = event.terminals?.[0] ?? event.params?.data;
        if (terminal?.cols === 97 && terminal.rows === 31) sized();
      });
      await within(initial, "hc event subscription did not start");
    }
    let output = "",
      resolveOutput,
      rejectOutput,
      resolveReplay,
      resolveReady;
    const ready = new Promise((resolve) => {
      resolveReady = resolve;
    });
    let inputSent = false;
    let lastCapture = "null";
    const replay = new Promise((resolve) => {
      resolveReplay = resolve;
    });
    const complete = new Promise((resolve, reject) => {
      resolveOutput = resolve;
      rejectOutput = reject;
    });
    const subscription = client.observeTerminal(terminalId, (event) => {
      if (event.type === "replay" && event.replay.type === "end") resolveReplay();
      let data = new Uint8Array();
      if (event.type === "output") data = event.data;
      else if (event.replay.type === "data") data = event.replay.data;
      output += new TextDecoder().decode(data);
      if (output.includes(readyPrompt)) resolveReady();
      if (inputSent && event.type === "output") {
        void client.captureTerminal(terminalId, { stripAnsi: true }).then(
          (capture) => {
            lastCapture = JSON.stringify(capture, null, 2);
            return capture.lines.join("").includes(expected) && resolveOutput();
          },
          (error) => {
            lastCapture = JSON.stringify(error, Object.getOwnPropertyNames(error), 2);
            rejectOutput(error);
          },
        );
      }
    });
    try {
      assert.equal((await subscription.ready).error, null);
      await within(replay, `terminal ${terminalId} did not finish replay`);
      // Replay can finish before the interactive shell starts reading input.
      await within(ready, `terminal ${terminalId} missing prompt ${readyPrompt}`);
      output = "";
      client.sendTerminalInput(terminalId, { type: "resize", rows: 31, cols: 97, intent: "claim" });
      inputSent = true;
      client.sendTerminalInput(terminalId, { type: "input", data: input });
      await within(complete, `attach output missing ${expected}`);
    } finally {
      await writeFile(join(root, `${terminalId}-attach.txt`), output);
      await writeFile(join(root, `${terminalId}-capture-attach.txt`), lastCapture);
    }
    if (dimensions) await within(dimensions, "hc did not observe 97x31 resize");
    await subscription.release();
    events?.kill("SIGTERM");
  }
  await attach(
    workerTerminal,
    "PRIVATE_ATTACH_INPUT\r",
    "ACK_PRIVATE_ATTACH_INPUT",
    worker.placement.paneId,
  );
  assert.match(await readFile(worker.sessionFile, "utf8"), /PRIVATE_ATTACH_INPUT/);
  await client.close();
  assert.equal(await workerRunning(worker), true);
  client = await openClient();
  await attach(
    workerTerminal,
    "PRIVATE_REATTACH_INPUT\r",
    "ACK_PRIVATE_REATTACH_INPUT",
    worker.placement.paneId,
  );
  assert.match(await readFile(worker.sessionFile, "utf8"), /PRIVATE_REATTACH_INPUT/);
  // Closing the native viewer is independent of closing a Paseo observer.
  json("herdr", "pane", "close", worker.placement.herdr.paneId);
  assert.equal(await workerRunning(worker), true);
  assert.equal(
    run("systemctl", ["--user", "show", workerUnit(worker), "-p", "ActiveState", "--value"]).trim(),
    "active",
  );
  assert.equal((await jobs.get(job)).status, "running");
  assert.equal((await client.fetchAgent(runtime.agentId)).agent.workspaceId, workspaceId);
  // Reattach after native viewer close is deferred: https://github.com/taugoust/paseo/issues/144.
  console.log(
    "PASS interactive hc attach input/output/resize/disconnect and viewer-close survival",
  );
  await writeFile(
    join(root, "result.json"),
    JSON.stringify(
      {
        port,
        projectId,
        workspaceId,
        agentId: runtime.agentId,
        job,
        terminalId: jobTerminalId,
        workerTerminal,
        tmuxId,
        systemd: "real",
        source: producer,
        bridge,
        paseo,
        installed,
        pi,
      },
      null,
      2,
    ),
  );
} catch (error) {
  failure = error;
} finally {
  if (client) await client.close().catch((error) => cleanupErrors.push(error));
  if (worker) {
    try {
      assert.equal((await callWorker(worker, { operation: "cancel" })).ok, true);
      await changed(
        join(root, "workers/1"),
        async () => !JSON.parse(await readFile(join(root, "workers/1/state.json"), "utf8")).active,
      );
    } catch (error) {
      cleanupErrors.push(error);
    }
    await workers.reap(worker).catch((error) => cleanupErrors.push(error));
  }
  try {
    run("tmux", ["-S", socket, "kill-server"]);
  } catch (error) {
    if (!error.stderr?.includes("No such file") && !error.stderr?.includes("no server running"))
      cleanupErrors.push(error);
  }
  for (const [file, args] of [
    [paseo, ["daemon", "stop", "--home", env.PASEO_HOME]],
    ["herdr", ["server", "stop"]],
    ["hc", ["server", "stop"]],
  ]) {
    try {
      run(file, args);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  for (const child of processes) child.kill("SIGTERM");
  console.log(`EVIDENCE=${root}`);
}
if (failure) throw new AggregateError([failure, ...cleanupErrors], "Private hc E2E failed");
if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Private fixture cleanup failed");
