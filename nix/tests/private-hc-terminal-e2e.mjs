// One offline real-service scenario, run against both private terminal backends.
// cpu-slot timeout 180 node fixture INSTALL RAW_PI PI_MODULES PRODUCER BRIDGE TSC TMUX_PROXY
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { watch, createWriteStream } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [installed, pi, piModules, producer, bridge, tsc, tmuxProxy, backend] = process.argv.slice(2);
assert(
  tmuxProxy,
  "usage: fixture INSTALL RAW_PI PI_MODULES PRODUCER BRIDGE TSC TMUX_PROXY [tmux|herdr]",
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
const root = await mkdtemp(`/tmp/terminal-parity-${backend}-`);
console.log(`PRIVATE_ROOT=${root}`);
const paseo = join(root, "bin/paseo"),
  socket = join(root, "tmux.sock");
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
  HC_SESSION: `parity-${nonce}`,
  HC_SOCKET: join(root, "runtime/herdr-core/parity.sock"),
  HERDR_SOCKET_PATH: join(root, "config/herdr/sessions/parity/herdr.sock"),
  PI_CODING_AGENT_DIR: join(root, "agent"),
  PI_TUI_WORKER_STATE_ROOT: join(root, "workers"),
  PI_TUI_WORKER_LAUNCHER: pi,
  PI_TUI_WORKER_LAUNCH_MODE: "none",
  PS1: "PARITY_SHELL_READY> ",
  PASEO_TMUX_PANE_PROXY: tmuxProxy,
  PI_PASEO_BRIDGE_FORCE: "1",
  PASEO_CLI: paseo,
  PI_REAL_BIN: pi,
  PASEO_TMUX_TOPOLOGY: "1",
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
  JSON.stringify({
    packages: [],
    defaultProvider: "harness-test",
    defaultModel: "mock",
    quietStartup: true,
  }),
);
await writeFile(
  paseo,
  `#!/bin/sh\nexec '${process.execPath}' --preserve-symlinks --preserve-symlinks-main '${join(installed, "packages/cli/dist/index.js")}' "$@"\n`,
  { mode: 0o700 },
);
const tmux = execFileSync("which", ["tmux"], { encoding: "utf8" }).trim();
await writeFile(
  join(root, "bin/tmux"),
  `#!/bin/sh\n[ "$1" != -u ] || shift\n[ "$1" = -S ] && [ "$2" = '${socket}' ] || { : > '${root}/forbidden-tmux'; echo 'fixture refuses non-private tmux' >&2; exit 64; }\nexec '${tmux}' -u "$@"\n`,
  { mode: 0o700 },
);
env.PATH = `${root}/bin:${env.PATH}`;
for (const name of [
  "HOME",
  "PASEO_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_TUI_WORKER_STATE_ROOT",
  "HC_SOCKET",
  "HERDR_SOCKET_PATH",
  "PASEO_TMUX_DEFAULT_SOCKET",
])
  assert(env[name].startsWith(`${root}/`), `${name} must be private`);
assert.equal(env.PASEO_HOST, `127.0.0.1:${port}`);
assert.equal(env.PASEO_TMUX_SOCKETS, JSON.stringify([socket]));
assert.notEqual(env.HC_SESSION, "default");
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
const isolated = (file, args) => [
  "-i",
  ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
  file,
  ...args,
];
const run = (file, args = []) =>
  execFileSync("env", isolated(file, args), {
    env: { PATH: env.PATH },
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
  const child = spawn("env", isolated(file, args), {
    env: { PATH: env.PATH },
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
let client, rootPane, failure, worker, jobs, job, callWorker, workers;
const startedAt = performance.now();
try {
  run("systemctl", ["--user", "is-system-running"]);
  await cp(producer, join(root, "producer"), {
    recursive: true,
    filter: (file) => !/(^|\/)(\.git|node_modules|result)(\/|$)/.test(file),
  });
  const providerFile = join(root, "producer/subagent/tui-worker-test-provider.ts");
  const providerText = await readFile(providerFile, "utf8");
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
        'source.includes("PRIVATE_ATTACH_INPUT") ? "ACK_PRIVATE_ATTACH_INPUT" : "Deterministic completed task."',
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
  const entry = async (name, imports, extra = "") => {
    const file = join(root, `${name}.ts`);
    await writeFile(
      file,
      imports.map((source, i) => `import e${i} from ${JSON.stringify(source)};`).join("\n") +
        `\nimport { writeFile } from 'node:fs/promises';\nexport default async(pi)=>{${imports.map((_, i) => `await e${i}(pi);`).join("")}${extra}}`,
    );
    return file;
  };
  const common = [
    "subagent/tui-worker-test-provider.js",
    "background-job/index.js",
    "subagent/index.js",
  ].map((file) => join(root, "producer", file));
  const workerEntry = await entry("worker", [
    ...common,
    join(root, "producer/subagent/tui-worker-extension.js"),
    join(bridge, "extension/index.ts"),
  ]);
  await mkdir(join(env.PI_CODING_AGENT_DIR, "extensions"));
  await symlink(workerEntry, join(env.PI_CODING_AGENT_DIR, "extensions/index.ts"));
  const rootSession = join(root, "root.jsonl");
  const rootEntry = await entry(
    "root",
    [...common, join(bridge, "extension/index.ts")],
    `pi.on('session_start',()=>pi.setSessionName('Parity root')); pi.on('resources_discover',async()=>writeFile(${JSON.stringify(join(root, "root-ready"))},'ready'));`,
  );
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
  const daemon = spawn("env", isolated(paseo, ["daemon", "run", "--home", env.PASEO_HOME]), {
    env: { PATH: env.PATH },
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
    pi,
    "--session",
    rootSession,
    "--no-extensions",
    "--extension",
    rootEntry,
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
    const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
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
  const { presentationTerminalId } = await load("terminal/presentation.js");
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
  const ids = [rootRuntime.presentation, workerRuntime.presentation, launch].map(
    presentationTerminalId,
  );
  const terminals = await waitTerminals((rows) =>
    ids.every((id) => rows.some((row) => row.id === id)),
  );
  const { HerdrTopologyBackend, TmuxTopologyBackend } = await load("terminal/topology.js");
  const nativeBackend =
    backend === "herdr"
      ? new HerdrTopologyBackend({ hcExecutable: await realpath(run("which", ["hc"]).trim()) })
      : new TmuxTopologyBackend("tmux", { utf8: true, maxBuffer: 16 * 1024 * 1024 });
  const nativeSocket = backend === "herdr" ? env.HERDR_SOCKET_PATH : socket;
  const nativeBefore = await nativeBackend.snapshot(nativeSocket);
  await writeFile(join(root, "native-before.json"), JSON.stringify(nativeBefore, null, 2));
  const nativeIds = [rootRuntime.presentation, workerRuntime.presentation, launch].map((ref) =>
    ref.backend === "hc" ? ref.herdr.paneId : ref.paneId,
  );
  assert.deepEqual(
    nativeBefore.panes
      .filter((pane) => nativeIds.includes(pane.id))
      .map((pane) => pane.id)
      .sort(),
    [...nativeIds].sort(),
  );
  assert.equal(
    (await client.findWorkspace(workerAgent.workspaceId)).projectId,
    rootWorkspace.projectId,
  );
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
  const listing = await callHarnessReadOnly(descriptor, "jobs.list", {
    sessionId: workerRuntime.sessionId,
    limit: 10,
  });
  assert.equal(listing.items.find((item) => item.jobId === job).terminalId, ids[2]);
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
  for (const id of ids.slice(0, 2))
    await attach(id, "PRIVATE_ATTACH_INPUT\r", "ACK_PRIVATE_ATTACH_INPUT");
  // Background jobs retain their normal read-only output follower on both backends.
  await attach(ids[2], "", "child-job-marker");
  for (const agent of [rootAgent, workerAgent]) {
    const timeline = await client.fetchAgentTimeline(agent.id);
    assert.match(JSON.stringify(timeline), /PRIVATE_ATTACH_INPUT/);
    assert.match(JSON.stringify(timeline), /ACK_PRIVATE_ATTACH_INPUT/);
  }
  assert.equal(await workerRunning(worker), true);
  assert.equal((await jobs.get(job)).status, "running");
  await client.setWorkspaceTitle(rootAgent.workspaceId, "Parity renamed");
  assert.equal((await client.findWorkspace(rootAgent.workspaceId)).title, "Parity renamed");
  assert.equal(
    (await nativeBackend.snapshot(nativeSocket)).panes.find((pane) => pane.id === rootPane)
      .containerName,
    "Parity renamed",
  );
  assert.equal((await client.killTerminal(ids[1])).success, true);
  assert.equal(await workerRunning(worker), false);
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
  assert.equal((await jobs.get(job)).status, "cancelled");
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
    elapsedMs: Math.round(performance.now() - startedAt),
    cpu: process.cpuUsage(),
  };
  await writeFile(join(root, "result.json"), JSON.stringify(result, null, 2));
  console.log(`PASS parity ${JSON.stringify(result)}`);
} catch (error) {
  failure = error;
  await writeFile(join(root, "failure.txt"), error.stack ?? String(error));
} finally {
  if (client) await client.close().catch((error) => cleanupErrors.push(error));
  if (job && jobs) await jobs.cancel(job).catch((error) => cleanupErrors.push(error));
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
