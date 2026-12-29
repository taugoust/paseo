import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { createHash } from "node:crypto";

// Use the shipped registry schema, not a permissive test-only copy. No tmux command
// is executed: every topology process boundary is injected below.
const install = process.env.PASEO_INSTALL;
if (!install) throw new Error("Set PASEO_INSTALL to installed lib/paseo directory");
const { TmuxTopologyBackend, HerdrTopologyBackend, terminalTopologyId } = await import(
  pathToFileURL(path.join(install, "node_modules/@taugoust/pi-terminal/dist/topology.js")).href
);
// Resolve the source's relative and terminal imports to the installed build.
const source = (
  await fs.readFile(
    process.env.PASEO_TOPOLOGY_SOURCE ?? new URL("./tmux-topology.ts", import.meta.url),
    "utf8",
  )
)
  .replace(/"@taugoust\/pi-terminal\/([a-z-]+)"/g, (_, name) =>
    JSON.stringify(
      pathToFileURL(path.join(install, `node_modules/@taugoust/pi-terminal/dist/${name}.js`)).href,
    ),
  )
  .replace(
    /from "(\.\.?\/[^"]+\.js)"/g,
    (_, file) =>
      `from ${JSON.stringify(pathToFileURL(path.join(path.join(install, "packages/server/dist/server/server"), file)).href)}`,
  );
const code = stripTypeScriptTypes(source, { mode: "transform" });
const {
  TmuxTopology,
  projectSnapshot,
  readSnapshot,
  startTmuxTopology,
  topologyBackends,
  readPiProcessIdentity,
  claimAgentArchive,
} = await import(
  process.env.PASEO_TOPOLOGY_COMPILED === "1"
    ? pathToFileURL(path.join(install, "packages/server/dist/server/server/tmux-topology.js")).href
    : `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
);

function snapshot() {
  return {
    socket: "/fake/socket",
    serverId: "100:123:456",
    sessions: [
      { id: "$10", name: "same directory", cwd: "/same", infrastructure: false },
      { id: "$2", name: "another session", cwd: "/same", infrastructure: false },
      { id: "$0", name: "staging", cwd: "/same", infrastructure: true },
    ],
    panes: [
      {
        sessionId: "$10",
        windowId: "@1",
        windowName: "window one",
        id: "%1",
        cwd: "/same",
        command: "bash",
        infrastructure: false,
        agent: false,
      },
      {
        sessionId: "$2",
        windowId: "@2",
        windowName: "window two",
        id: "%2",
        cwd: "/same",
        command: "pi",
        infrastructure: false,
        agent: true,
      },
      {
        sessionId: "$0",
        windowId: "@0",
        windowName: "staged",
        id: "%0",
        cwd: "/same",
        command: "pi",
        infrastructure: false,
        agent: true,
      },
    ],
  };
}
const topologyId = (kind, ...parts) => terminalTopologyId(kind, "tmux", ...parts);
// Injected pane rows stand in for real tmux observations.
function observed(rows) {
  rows.backend ??= "tmux";
  for (const pane of rows.panes)
    pane.observation ??= {
      id: pane.id,
      sessionId: pane.sessionId,
      containerId: pane.windowId,
      containerName: pane.windowName,
      cwd: pane.cwd,
      currentCommand: pane.command,
      title: pane.id,
      processId: "",
      exited: pane.dead,
      tags: {},
    };
  return rows;
}
async function fixture(t) {
  const home = await fs.mkdtemp(path.join(tmpdir(), "paseo-topology-test-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  function registry() {
    const records = new Map();
    const writes = [];
    return {
      records,
      writes,
      get: async (id) => records.get(id) ?? null,
      list: async () => [...records.values()],
      update: async (id, fn) => {
        const record = fn(records.get(id) ?? null);
        records.set(id, record);
        writes.push(record);
        return record;
      },
      upsert: async (record) => {
        records.set(
          record.projectId && !record.workspaceId ? record.projectId : record.workspaceId,
          record,
        );
        writes.push(record);
      },
      archive: async (id, now) => {
        const record = records.get(id);
        records.set(id, { ...record, archivedAt: now });
      },
    };
  }
  const projects = registry(),
    workspaces = registry(),
    terminals = new Map(),
    creates = [],
    detaches = [],
    calls = [];
  const terminalManager = {
    createTerminal: async (input) => {
      creates.push(input);
      const session = {
        title: input.title,
        getTitle() {
          return this.title;
        },
        setTitle(title) {
          this.title = title;
        },
      };
      terminals.set(input.id, session);
      return { ...input, id: input.id };
    },
    getTerminal: (id) => terminals.get(id),
    setTerminalTitle: (id, title) => {
      const session = terminals.get(id);
      if (!session) return false;
      session.setTitle(title);
      return true;
    },
    killTerminal: (id) => {
      detaches.push(id);
      terminals.delete(id);
    },
  };
  let nextSessionId = 20;
  let current = snapshot();
  current.socket = path.join(home, "socket");
  const options = {
    paseoHome: home,
    launchDirectory: path.join(home, "launches"),
    projectRegistry: projects,
    workspaceRegistry: workspaces,
    terminalManager,
    logger: { warn() {} },
    sockets: async () => [current.socket],
    run: async (socket, args) => {
      calls.push([socket, args]);
      if (args[0] === "split-window") {
        current.panes.push({ ...current.panes[0], id: "%9" });
        return "%9";
      }
      if (args[0] === "new-window") {
        current.panes.push({ ...current.panes[0], windowId: "@9", id: "%9" });
        return "@9";
      }
      if (args[0] === "new-session") {
        const id = nextSessionId++;
        current.sessions.push({
          id: `$${id}`,
          name: "new session",
          cwd: "/same",
          infrastructure: false,
        });
        current.panes.push({
          ...current.panes[0],
          sessionId: `$${id}`,
          windowId: `@${id}`,
          id: `%${id}`,
        });
        return `$${id}\x1f@${id}`;
      }
      return "";
    },
  };
  let snapshotSeam = async () => structuredClone(current);
  Object.defineProperty(options, "snapshot", {
    enumerable: true,
    get: () => async (socket) => observed(await snapshotSeam(socket)),
    set: (seam) => (snapshotSeam = seam),
  });
  options.backends = [
    Object.assign(new TmuxTopologyBackend(), {
      createPane: async (socket, container, launch) => ({
        paneId: await options.run(socket, [
          "split-window",
          "-d",
          "-P",
          "-F",
          "#{pane_id}",
          "-t",
          container,
          "-c",
          launch.cwd,
          ...Object.entries(launch.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        ]),
      }),
      createContainer: async (socket, root, launch) => {
        const result = await options.run(socket, [
          launch.newRoot ? "new-session" : "new-window",
          "-d",
          "-P",
          "-F",
          "ids",
          ...(root ? ["-t", `${root}:`] : []),
          "-c",
          launch.cwd,
          ...(launch.name ? ["-n", launch.name] : []),
        ]);
        const [rootId, containerId] = launch.newRoot ? result.split("\x1f") : [root, result];
        return { rootId, containerId, paneId: "%9" };
      },
      setTitle: (socket, target, title) =>
        options.run(socket, ["rename-window", "-t", target.id, title]),
      setLayout: (socket, id) => options.run(socket, ["select-layout", "-t", id, "tiled"]),
      closePane: (socket, id) => options.run(socket, ["kill-pane", "-t", id]),
      closeContainer: (socket, id) => options.run(socket, ["kill-window", "-t", id]),
      closeRootContainer: (socket, id) => options.run(socket, ["kill-session", "-t", id]),
    }),
  ];
  const topology = new TmuxTopology(options);
  t.after(() => topology.stop());
  return {
    topology,
    options,
    projects,
    workspaces,
    terminalManager,
    creates,
    detaches,
    calls,
    home,
    get current() {
      return current;
    },
    set current(value) {
      current = value;
    },
  };
}

test("new topology activation is Linux-only even when explicitly enabled", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const enabled = process.env.PASEO_TERMINAL_TOPOLOGY;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (enabled === undefined) delete process.env.PASEO_TERMINAL_TOPOLOGY;
    else process.env.PASEO_TERMINAL_TOPOLOGY = enabled;
  });
  Object.defineProperty(process, "platform", { value: "darwin" });
  process.env.PASEO_TERMINAL_TOPOLOGY = "1";
  assert.equal(await startTmuxTopology({}), undefined);
});

test("sessions/windows/panes keep independent identities despite identical cwd; infrastructure excluded", () => {
  const s = snapshot();
  const p = projectSnapshot(s);
  assert.equal(p.sessions.length, 2);
  assert.equal(p.windows.length, 2);
  assert.notEqual(p.windows[0].workspaceId, p.windows[1].workspaceId);
  assert.notEqual(p.windows[0].projectId, p.windows[1].projectId);
  const renamed = structuredClone(s);
  renamed.sessions[0].name = "renamed";
  renamed.panes[0].cwd = "/elsewhere";
  assert.equal(projectSnapshot(renamed).windows[0].workspaceId, p.windows[0].workspaceId);
  assert.notEqual(topologyId("prj", "/a", "1", "$1"), topologyId("prj", "/b", "1", "$1"));
  assert.notEqual(topologyId("prj", "/a", "1", "$1"), topologyId("prj", "/a", "2", "$1"));
});

test("host absolute pane proxy override is used without relying on PATH", async (t) => {
  const before = process.env.PASEO_TMUX_PANE_PROXY;
  t.after(() => {
    if (before === undefined) delete process.env.PASEO_TMUX_PANE_PROXY;
    else process.env.PASEO_TMUX_PANE_PROXY = before;
  });
  process.env.PASEO_TMUX_PANE_PROXY = "/nix/store/test/bin/paseo-tmux-pane";
  const [tmux] = await topologyBackends();
  assert.equal(tmux.attach("/socket", { id: "%1" }).command, process.env.PASEO_TMUX_PANE_PROXY);
});

test("linked windows choose lowest numeric eligible session; owner changes preserve workspace ID", () => {
  const s = snapshot();
  s.panes.push({ ...s.panes[0], sessionId: "$2" });
  const linked = projectSnapshot(s).windows.find((w) => w.tmuxWindowId === "@1");
  assert.equal(linked.tmuxSessionId, "$2");
  assert.equal(linked.panes.length, 1);
  const original = projectSnapshot(snapshot()).windows.find((w) => w.tmuxWindowId === "@1");
  assert.equal(linked.workspaceId, original.workspaceId);
  assert.notEqual(linked.projectId, original.projectId);
});

test("import uses real schema and is idempotent; an agent pane gets one interactive terminal", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  await f.topology.reconcile();
  assert.equal(f.projects.records.size, 2);
  assert.equal(f.workspaces.records.size, 2);
  assert.equal(f.projects.writes.length, 2);
  assert.equal(f.workspaces.writes.length, 2);
  assert.equal(f.creates.length, 2);
  assert.equal(f.creates[0].args[1], f.current.socket);
  assert.deepEqual(f.calls, []);
  const index = JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8"));
  assert.equal(index.placements.length, 2);
  assert.equal(JSON.stringify(index).includes("token"), false);
});

test("registered Herdr Pi and hc job viewer classify from private records; the Pi's own terminal closes through archive", async (t) => {
  const { presentationTerminalId, herdrWorkspaceId, hcTerminalId } = await import(
    pathToFileURL(path.join(install, "node_modules/@taugoust/pi-terminal/dist/presentation.js"))
      .href
  );
  const f = await fixture(t);
  const { HOME, PI_CODING_AGENT_DIR, PATH } = process.env;
  t.after(() => Object.assign(process.env, { HOME, PI_CODING_AGENT_DIR, PATH }));
  await fs.chmod(f.home, 0o700);
  const bin = path.join(f.home, "bin");
  const unitState = path.join(f.home, "unit-state");
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "systemctl"),
    `#!${process.execPath}\nprocess.stdout.write(require("fs").readFileSync(${JSON.stringify(unitState)}))`,
    { mode: 0o700 },
  );
  Object.assign(process.env, {
    HOME: f.home,
    PI_CODING_AGENT_DIR: path.join(f.home, "agent"),
    PATH: `${bin}:${PATH}`,
  });
  const socket = path.join(f.home, "herdr.sock");
  const viewer = { backend: "herdr", socketPath: socket, socketInode: "7", workspaceId: "w1" };
  const root = { ...viewer, tabId: "w1:t1", paneId: "p1", terminalId: "term1" };
  const job = {
    backend: "hc",
    socketPath: "/hc.sock",
    address: "t7",
    herdr: { ...root, paneId: "p2" },
  };
  const record = async (directory, file, value) => {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, file), JSON.stringify(value), { mode: 0o600 });
  };
  const owner = (await readPiProcessIdentity(String(process.pid))).startToken;
  await record(path.join(f.home, ".pi/paseo-bridge/runtimes"), "root.json", {
    agentId: "root-agent",
    pid: process.pid,
    processStartToken: owner,
    presentation: root,
  });
  const jobId = `job-${"b".repeat(24)}`;
  const jobDirectory = path.join(f.home, "agent/state/background-jobs-v1/jobs", jobId);
  await record(jobDirectory, "launch.json", { presentation: job, unit: `pi-job-${jobId}.service` });
  await record(jobDirectory, "metadata.json", { id: jobId, name: "Private job" });
  const pane = (id, extra) => ({
    id,
    sessionId: "w1",
    containerId: "w1:t1",
    containerName: "Tab",
    cwd: "/same",
    currentCommand: "node",
    title: "",
    processId: "1",
    tags: {},
    ...extra,
  });
  const hosted = { socketPath: "/hc.sock", terminal: { address: "t7", state: "live" } };
  const state = {
    backend: "herdr",
    socket,
    serverId: "7",
    sessions: [{ id: "w1", name: "Root", cwd: "/same", tags: {} }],
    panes: [pane("p1", { presentation: root }), pane("p2", { presentation: job, hosted })],
  };
  const herdr = Object.assign(
    new HerdrTopologyBackend({ executable: "/private/herdr", hcExecutable: "/private/hc" }),
    { snapshot: async () => structuredClone(state) },
  );
  const associations = [];
  const archived = [];
  const owners = [];
  Object.assign(f.options, {
    backends: [herdr],
    sockets: async () => [socket],
    snapshot: (server) => readSnapshot(server, herdr),
    associateAgent: async (...args) => associations.push(args),
    archiveAgent: async (...args) => archived.push(args) > 0,
    archiveAgentOwner: async (id) => owners.push(id),
  });
  await fs.writeFile(unitState, "active\n");
  f.topology = new TmuxTopology(f.options);
  await f.topology.start();
  const workspaceId = herdrWorkspaceId(root);
  assert.deepEqual(associations, [["root-agent", workspaceId]]);
  assert.deepEqual(
    f.creates.map(({ id, name, command, args, env }) => ({ id, name, command, args, env })),
    [
      {
        id: presentationTerminalId(root),
        name: "p1",
        command: "/private/herdr",
        args: ["terminal", "attach", "term1"],
        env: { HERDR_SOCKET_PATH: socket },
      },
      {
        id: hcTerminalId(job),
        name: "Private job",
        command: "/private/hc",
        args: ["attach", "t7"],
        env: { HC_SOCKET: "/hc.sock" },
      },
    ],
  );
  assert.equal(await f.topology.closeTerminal(presentationTerminalId(root)), true);
  assert.deepEqual(owners, ["root-agent"]);
  await fs.writeFile(unitState, "inactive\n");
  assert.equal((await readSnapshot(socket, herdr)).panes[1].backgroundJob, false);
  const worker = { ...job, address: "t8", herdr: root };
  await record(path.join(f.home, ".pi/paseo-bridge/runtimes"), "root.json", {
    agentId: "root-agent",
    pid: process.pid,
    processStartToken: owner,
    presentation: worker,
  });
  state.panes[0].presentation = worker;
  state.panes[0].hosted = { ...hosted, terminal: { address: "t8", state: "live" } };
  await f.topology.reconcile();
  const workerId = hcTerminalId(worker);
  const sourcePanes = state.panes;
  state.panes = [];
  await f.topology.reconcile();
  assert.notEqual(f.terminalManager.getTerminal(workerId), undefined);
  assert.equal(f.topology.placements.has(workspaceId), true);
  assert.deepEqual(archived, []);
  assert.equal(await f.topology.closeTerminal(workerId), true);
  assert.deepEqual(owners, ["root-agent", "root-agent"]);
  f.terminalManager.killTerminal(workerId);
  assert.deepEqual(await f.topology.retainedTerminals(), [
    { id: workerId, name: "p1", cwd: "/same", workspaceId },
  ]);
  herdr.attachPresentation = async () => {
    throw new Error("Source unreachable");
  };
  await assert.rejects(f.topology.openTerminal(workerId), /Source unreachable/);
  assert.equal(f.terminalManager.getTerminal(workerId), undefined);
  herdr.attachPresentation = async (ref) => {
    assert.deepEqual(ref, worker);
    return { command: "/private/hc", args: ["attach", "t8"], env: { HC_SOCKET: "/hc.sock" } };
  };
  const before = f.creates.length;
  await f.topology.openTerminal(workerId);
  await f.topology.openTerminal(workerId);
  assert.equal(f.creates.length, before + 1);
  assert.equal(f.creates.at(-1).id, workerId);
  state.panes = sourcePanes;
  // A Pi on a bridge without presentations, or with its pane gone, is never auto-archived.
  await record(path.join(f.home, ".pi/paseo-bridge/runtimes"), "root.json", {
    agentId: "root-agent",
    pid: process.pid,
    processStartToken: owner,
  });
  state.panes[0].processId = String(process.pid);
  assert.equal((await readSnapshot(socket, herdr)).panes[0].agentId, "root-agent");
  await f.topology.reconcile();
  state.panes = [];
  await f.topology.reconcile();
  assert.deepEqual(archived, []);
  f.topology.stop();
});

test("an unregistered Pi's terminal, workspace and project close normally", async (t) => {
  const f = await fixture(t);
  f.options.archiveAgentOwner = async () => assert.fail("no registered owner");
  await f.topology.start();
  const p = [...f.topology.placements.values()].find((x) => x.tmuxWindowId === "@2");
  const terminal = topologyId("trm", f.current.socket, f.current.serverId, "%2");
  assert.equal(await f.topology.closeTerminal(terminal), true);
  assert.equal(await f.topology.closeWorkspace(p.workspaceId), true);
  assert.equal(await f.topology.closeProject(p.projectId), true);
  const closed = f.calls.map(([, [command, , id]]) => `${command} ${id}`);
  assert.deepEqual(closed, ["kill-pane %2", "kill-window @2", "kill-session $2"]);
});

test("ordinary→agent keeps its terminal and a pane move detaches the proxy only", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  f.current.panes[0].agent = true;
  await f.topology.reconcile();
  assert.equal(f.detaches.length, 0);
  assert.deepEqual(f.calls, []);
  f.current.panes[0].agent = false;
  await f.topology.reconcile();
  f.current.panes[0].windowId = "@2";
  f.current.panes[0].sessionId = "$2";
  await f.topology.reconcile();
  assert.equal(f.detaches.length, 1);
  assert.deepEqual(f.calls, []);
});

test("dead panes get no pane bridge and a pane that dies loses its bridge", async (t) => {
  const f = await fixture(t);
  f.current.panes[0].dead = true;
  await f.topology.start();
  await f.topology.reconcile();
  assert.equal(f.creates.length, 1);
  f.current.panes[0].dead = false;
  await f.topology.reconcile();
  assert.equal(f.creates.length, 2);
  f.current.panes[0].dead = true;
  await f.topology.reconcile();
  assert.equal(f.detaches.length, 1);
  assert.deepEqual(f.calls, []);
});

test("UI terminal creation allocates pane in exact workspace and close alone kills it", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  const p = [...f.topology.placements.values()][0];
  const terminal = await f.terminalManager.createTerminal({
    cwd: "/other",
    workspaceId: p.workspaceId,
    command: "/a path/tool",
    args: ["quote' ; touch /bad"],
    env: { TEST: "ok" },
  });
  assert.equal(f.calls[0][1][0], "split-window");
  assert.equal(f.calls[0][1][6], p.tmuxWindowId);
  assert.equal(f.creates.at(-1).name, "%9");
  assert.ok(f.calls[0][1].includes("TEST=ok"));
  await f.topology.reconcile();
  assert.equal(f.creates.length, 3);
  assert.equal(await f.topology.closeTerminal(terminal.id), true);
  assert.equal(await f.topology.closeTerminal(terminal.id), false);
  assert.equal(f.calls.at(-1)[1][0], "kill-pane");
  assert.equal(f.calls.at(-1)[1][2], "%9");
});

test("first workspace binds a registered project to its tmux session and Pi placement", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  const project = {
    projectId: "prj_0123456789abcdef",
    rootPath: "/new-project",
    kind: "non_git",
    displayName: "new-project",
    projectKey: null,
    customName: null,
    customIconRevision: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
  await f.projects.upsert(project);

  const workspace = await f.topology.createWorkspace(project.projectId, project.rootPath, "first");
  assert.equal(f.calls.at(-1)[1][0], "new-session");
  assert.equal(workspace.projectId, project.projectId);
  assert.equal((await f.projects.get(project.projectId)).rootPath, project.rootPath);
  assert.equal((await f.projects.get(project.projectId)).displayName, project.displayName);
  assert.equal((await f.projects.get(project.projectId)).archivedAt, null);
  assert.equal(f.topology.placements.get(workspace.workspaceId).projectId, project.projectId);
  assert.deepEqual(
    JSON.parse((await f.topology.agentEnv(workspace.workspaceId, "pi-1")).PI_PASEO_TMUX_TARGET),
    {
      version: 1,
      backend: "tmux",
      ...f.topology.placements.get(workspace.workspaceId),
    },
  );
  await assert.rejects(f.topology.createWorkspace("prj_missing", "/other"), /Unknown/);

  const foreignProject = {
    ...project,
    projectId: topologyId("prj", f.current.socket, "foreign-server", "$99"),
  };
  await f.projects.upsert(foreignProject);
  const allocationsBeforeForeignProject = f.calls.length;
  await assert.rejects(
    f.topology.createWorkspace(foreignProject.projectId, "/foreign"),
    /Unknown tmux session project/,
  );
  assert.equal(f.calls.length, allocationsBeforeForeignProject);

  const siblingProject = { ...project, projectId: "prj_fedcba9876543210" };
  await f.projects.upsert(siblingProject);
  const sibling = await f.topology.createWorkspace(siblingProject.projectId, project.rootPath);
  assert.notEqual(sibling.projectId, workspace.projectId);
  assert.notEqual(
    f.topology.placements.get(sibling.workspaceId).tmuxSessionId,
    f.topology.placements.get(workspace.workspaceId).tmuxSessionId,
  );
  assert.equal((await f.projects.get(siblingProject.projectId)).archivedAt, null);

  f.current = {
    ...f.current,
    sessions: f.current.sessions.filter((session) => !["$20", "$21"].includes(session.id)),
    panes: f.current.panes.filter((pane) => !["$20", "$21"].includes(pane.sessionId)),
  };
  await f.topology.reconcile();
  assert.equal((await f.projects.get(project.projectId)).archivedAt, null);
  assert.equal((await f.projects.get(siblingProject.projectId)).archivedAt, null);

  const archivedProject = {
    ...project,
    projectId: "prj_archived",
    archivedAt: "2026-01-02T00:00:00.000Z",
  };
  await f.projects.upsert(archivedProject);
  await assert.rejects(f.topology.createWorkspace(archivedProject.projectId, "/other"), /Archived/);
});

test("workspace and root project submissions materialize windows/sessions; Pi env targets real window", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  const p = [...f.topology.placements.values()][0];
  const workspace = await f.topology.createWorkspace(p.projectId, "/same", "fork");
  assert.equal(f.calls[0][1][0], "new-window");
  assert.notEqual(workspace.workspaceId, p.workspaceId);
  const env = await f.topology.agentEnv(workspace.workspaceId, "agent-1");
  assert.deepEqual(JSON.parse(env.PI_PASEO_TMUX_TARGET), {
    version: 1,
    backend: "tmux",
    ...f.topology.placements.get(workspace.workspaceId),
  });
  assert.equal(env.PASEO_TMUX_WINDOW_ID, "@9");
  assert.equal(env.PASEO_WORKSPACE_ID, workspace.workspaceId);
  assert.equal(env.PASEO_AGENT_ID, "agent-1");
  await assert.rejects(f.topology.agentEnv(undefined, "agent-2"), /explicit/);
  const newRoot = await f.topology.createWorkspace(undefined, "/same");
  assert.equal(f.calls.at(-1)[1][0], "new-session");
  assert.notEqual(newRoot.projectId, p.projectId);
});

test("failed socket is not death; server incarnation change detaches only; stale create rejected", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  const p = [...f.topology.placements.values()][0];
  f.options.snapshot = async () => {
    throw new Error("transient disconnect");
  };
  await f.topology.reconcile();
  assert.equal(f.detaches.length, 0);
  assert.equal(f.topology.placements.size, 2);
  f.current.serverId = "new-incarnation";
  f.options.snapshot = async () => structuredClone(f.current);
  await assert.rejects(f.topology.createWorkspace(p.projectId, "/same"), /Stale/);
  assert.deepEqual(f.calls, []);
  await f.topology.reconcile();
  assert.equal(f.detaches.length, 2);
  assert.deepEqual(f.calls, []);
});

test("tagged Pi follows window placement without replacing its TUI", async (t) => {
  const f = await fixture(t);
  const associations = [];
  f.options.associateAgent = async (id, workspaceId) => associations.push([id, workspaceId]);
  f.current.panes[1].agentId = "pi-agent";
  await f.topology.start();
  const before = associations.at(-1)[1];
  f.current.panes[1].windowId = "@1";
  f.current.panes[1].sessionId = "$10";
  await f.topology.reconcile();
  assert.notEqual(associations.at(-1)[1], before);
  assert.equal(f.creates.length, 3);
  assert.deepEqual(f.calls, []);
});

test("absent known socket retires projection; missing executable does not", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  f.options.snapshot = async () => {
    throw Object.assign(new Error("missing binary"), { code: "ENOENT", path: "tmux" });
  };
  await f.topology.reconcile();
  assert.equal(f.topology.placements.size, 2);
  f.options.sockets = async () => [];
  f.options.snapshot = async (socket) => {
    throw Object.assign(new Error("missing socket"), { code: "ENOENT", path: socket });
  };
  await f.topology.reconcile();
  assert.equal(f.topology.placements.size, 0);
  assert.equal(f.detaches.length, 2);
  assert.deepEqual(f.calls, []);
});

test("fork bootstrap gap retains live launch, observes successor, and later reaps normally", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => archived.push(args);
  f.current.panes[1].agentId = "fork-pi";
  await f.topology.start();
  const successor = { ...f.current.panes[1], id: "%41" };
  const release = await claimAgentArchive("fork-pi", f.options.launchDirectory);
  assert.ok(release);
  t.after(release);
  f.current.panes = f.current.panes.filter((p) => p.id !== "%2");
  await f.topology.reconcile();
  assert.deepEqual(archived, []);
  await release();
  f.current.panes.push(successor);
  await f.topology.reconcile();
  assert.deepEqual(archived, []);
  f.current.panes = f.current.panes.filter((p) => p.id !== "%41");
  await f.topology.reconcile();
  assert.equal(archived.length, 1);
});

test("stale missing-pane snapshot cannot archive a newly published successor", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => archived.push(args);
  f.current.panes[1].agentId = "fork-pi";
  await f.topology.start();
  const stale = structuredClone(f.current);
  stale.panes = stale.panes.filter((p) => p.id !== "%2");
  f.current.panes[1].id = "%41";
  await f.topology.applySnapshot(observed(stale));
  assert.deepEqual(archived, []);
  await f.topology.reconcile();
  assert.deepEqual(archived, []);
});

test("archive claims distinguish live, dead, reused and malformed owners without deleting foreign claims", async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "archive-claim-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, createHash("sha256").update("agent").digest("hex") + ".json");
  const claim = { agentId: "agent", pid: 42, processStartToken: "abc:123", nonce: "nonce" };
  await fs.writeFile(file, JSON.stringify(claim));
  assert.equal(
    await claimAgentArchive("agent", dir, async () => ({ startToken: "abc:123", state: "S" })),
    undefined,
  );
  for (const owner of [
    undefined,
    { startToken: "abc:124", state: "S" },
    { startToken: "abc:123", state: "Z" },
  ]) {
    const release = await claimAgentArchive("agent", dir, async () => owner);
    assert.ok(release);
    await release();
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), claim);
  }
  await fs.writeFile(file, "{");
  await assert.rejects(claimAgentArchive("agent", dir));
  await fs.writeFile(file, JSON.stringify(claim));
  await assert.rejects(
    claimAgentArchive("agent", dir, async () => {
      throw new Error("permission denied");
    }),
    /permission denied/,
  );
});

test("confirmed reap archives only tracked missing Pi pane once and never mutates another pane", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => archived.push(args);
  f.current.panes[1].agentId = "reaped-pi";
  await f.topology.start();
  const owner = [...f.topology.placements.values()].find((p) => p.tmuxWindowId === "@2");
  f.current.panes = f.current.panes.filter((p) => p.id !== "%2");
  await f.topology.reconcile();
  await f.topology.reconcile();
  assert.deepEqual(archived, [["reaped-pi", owner.workspaceId]]);
  assert.deepEqual(f.calls, []);
  assert.equal(f.creates.length, 2); // unrelated ordinary pane survives
  const saved = JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8"));
  assert.deepEqual(saved.agents, []);
});

for (const backend of ["tmux", "herdr"]) {
  test(`${backend}: automatic reconciliation after native archive preserves exact-row retirement`, async (t) => {
    const f = await fixture(t);
    f.current.backend = backend;
    f.current.panes[1].agentId = "reaped-worker";
    Object.assign(f.current.panes[0], { sessionId: "$2", windowId: "@2" });
    observed(f.current);
    if (backend === "herdr") {
      f.options.backends = [new HerdrTopologyBackend({ executable: "/private/herdr" })];
      for (const pane of f.current.panes)
        pane.observation.presentation = { backend, terminalId: `term-${pane.id}` };
      f.topology = new TmuxTopology(f.options);
    }
    for (const adapter of f.options.backends)
      for (const operation of ["closePane", "closeContainer", "closeRootContainer"])
        adapter[operation] = async () => assert.fail("native archive already owns teardown");
    const load = (file) =>
      import(
        pathToFileURL(path.join(install, "packages/server/dist/server/server/agent", file)).href
      );
    const { AgentManager } = await load("agent-manager.js");
    const { AgentStorage } = await load("agent-storage.js");
    const { archiveAgentCommand } = await load("lifecycle-command.js");
    const { default: pino } = await import(
      pathToFileURL(path.join(install, "node_modules/pino/pino.js")).href
    );
    const logger = pino({ enabled: false });
    const storage = new AgentStorage(path.join(f.home, "agents"), logger);
    let reconciliation;
    const manager = new AgentManager({
      clients: {},
      registry: storage,
      logger,
      pluginLifecycle: {
        wait: async () => {
          f.current.panes.splice(1, 1);
          // Admit reconciliation after the unmapped probe sees the binding, before close captures it.
          f.options.snapshot = async () => {
            reconciliation ??= f.topology.reconcile();
            return structuredClone(f.current);
          };
        },
      },
    });
    t.after(async () => {
      f.topology.stop();
      await storage.flush();
    });
    await f.topology.start();
    f.topology.stop();
    const workspaceId = [...f.topology.placements.values()].find(
      (p) => p.tmuxWindowId === "@2",
    ).workspaceId;
    await storage.upsert({
      id: "reaped-worker",
      provider: "pi",
      workspaceId,
      cwd: f.home,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
      lastStatus: "closed",
      config: null,
      persistence: null,
      archivedAt: null,
    });
    assert.equal(await f.topology.closeAgent("reaped-worker", workspaceId), false);
    const worker = f.current.panes.splice(1, 1)[0];
    f.options.archiveAgent = async () => assert.fail("fresh ownership must be revalidated");
    for (const change of ["unknown", "old", "replacement", "server", "infrastructure"]) {
      let reads = 0;
      f.options.snapshot = async () => {
        const fresh = structuredClone(f.current);
        if (++reads > 1) {
          if (change === "server") fresh.serverId = "replacement-incarnation";
          else
            fresh.panes.push({
              ...worker,
              infrastructure: change === "infrastructure",
              agentId: { old: "reaped-worker", replacement: "another-worker" }[change],
            });
        }
        return fresh;
      };
      await assert.rejects(f.topology.closeAgent("reaped-worker", workspaceId));
      assert.ok((await savedAgents(f)).includes("reaped-worker"));
    }
    f.options.snapshot = async () => structuredClone(f.current);
    const release = await claimAgentArchive("reaped-worker", f.options.launchDirectory);
    await assert.rejects(f.topology.closeAgent("reaped-worker", workspaceId));
    await release();
    const home = process.env.HOME;
    process.env.HOME = f.home;
    t.after(() => {
      process.env.HOME = home;
    });
    const runtimes = path.join(f.home, ".pi/paseo-bridge/runtimes");
    await fs.mkdir(runtimes, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(runtimes, "worker.json"),
      JSON.stringify({
        agentId: "reaped-worker",
        pid: process.pid,
        processStartToken: (await readPiProcessIdentity(String(process.pid))).startToken,
      }),
      { mode: 0o600 },
    );
    assert.equal(await f.topology.closeAgent("reaped-worker", workspaceId), false);
    await fs.unlink(path.join(runtimes, "worker.json"));
    for (const confirmation of [false, undefined]) {
      f.options.archiveAgent = async () => confirmation;
      await assert.rejects(f.topology.closeAgent("reaped-worker", workspaceId));
      assert.ok((await savedAgents(f)).includes("reaped-worker"));
    }
    const archives = [];
    f.options.archiveAgent = (id, workspace) => {
      archives.push([id, workspace]);
      return manager.archiveMissingTmuxAgent(id, workspace);
    };
    const before = structuredClone(f.current);
    f.current.panes.splice(1, 0, worker);
    const result = await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger, topology: f.topology },
      "reaped-worker",
    );
    await reconciliation;
    assert.deepEqual(archives, Array(2).fill(["reaped-worker", workspaceId]));
    assert.equal(result.record.id, "reaped-worker");
    assert.equal((await storage.get("reaped-worker")).archivedAt, result.archivedAt);
    assert.deepEqual(await savedAgents(f), []);
    assert.deepEqual(f.current, before);
    assert.deepEqual(f.calls, []);
  });
}

test("missing-pane explicit archive refusal retains binding while legacy void callback remains compatible", async (t) => {
  const f = await fixture(t);
  f.current.panes[1].agentId = "missing-pi";
  await f.topology.start();
  f.current.panes = f.current.panes.filter((p) => p.id !== "%2");
  f.options.archiveAgent = async () => false;
  await f.topology.reconcile();
  const file = path.join(f.home, "tmux-topology.json");
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).agents.length, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).retiredAgents, []);
  f.options.archiveAgent = async () => {}; // Deliberately preserve old callback compatibility.
  await f.topology.reconcile();
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  assert.deepEqual(saved.agents, []);
  assert.deepEqual(saved.retiredAgents, []);
  assert.equal(await f.topology.closeAgent("missing-pi"), false);
  assert.deepEqual(f.calls, []);
});

test("persisted pane-agent ownership survives Paseo restart and detects an offline reap", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => archived.push(args);
  f.current.panes[1].agentId = "persisted-pi";
  await f.topology.start();
  f.topology.stop();
  assert.equal(
    JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8")).agents.length,
    1,
  );
  const again = new TmuxTopology(f.options);
  t.after(() => again.stop());
  await again.start();
  assert.deepEqual(archived, []);
  again.stop();
  f.current.panes = f.current.panes.filter((p) => p.id !== "%2");
  const afterReap = new TmuxTopology(f.options);
  t.after(() => afterReap.stop());
  await afterReap.start();
  assert.equal(archived.length, 1);
  assert.equal(archived[0][0], "persisted-pi");
  assert.deepEqual(f.calls, []);
});

test("socket failure/absence and a different tmux incarnation never prove agent reap", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => archived.push(args);
  f.current.panes[1].agentId = "retained-pi";
  await f.topology.start();
  f.options.snapshot = async () => {
    throw new Error("timeout");
  };
  await f.topology.reconcile();
  f.options.snapshot = async (socket) => {
    throw Object.assign(new Error("absent socket"), { code: "ENOENT", path: socket });
  };
  await f.topology.reconcile();
  f.current.serverId = "different-incarnation";
  f.current.panes = [];
  f.options.snapshot = async () => structuredClone(f.current);
  await f.topology.reconcile();
  assert.deepEqual(archived, []);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8")).agents.length,
    1,
  );
  assert.deepEqual(f.calls, []);
});

test("same pane moving windows or into infrastructure is not reaped; new owner is persisted", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => archived.push(args);
  f.current.panes[1].agentId = "moving-pi";
  await f.topology.start();
  f.current.panes[1].windowId = "@1";
  f.current.panes[1].sessionId = "$10";
  await f.topology.reconcile();
  const saved = JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8"));
  assert.equal(saved.agents[0][1].workspaceId, [...f.topology.placements.values()][0].workspaceId);
  f.current.panes[1].infrastructure = true;
  f.current.panes[1].sessionId = "$0";
  await f.topology.reconcile();
  assert.deepEqual(archived, []);
  assert.deepEqual(f.calls, []);
});

test("failed archive callback retains ownership for idempotent retry", async (t) => {
  const f = await fixture(t);
  let attempts = 0;
  f.options.archiveAgent = async () => {
    if (++attempts === 1)
      throw Object.assign(new Error("provider cleanup failed"), { stderr: "Connection refused" });
  };
  f.current.panes[1].agentId = "retry-pi";
  await f.topology.start();
  f.current.panes = f.current.panes.filter((p) => p.id !== "%2");
  await f.topology.reconcile();
  assert.equal(
    JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8")).agents.length,
    1,
  );
  assert.equal(f.topology.placements.size, 2); // callback failure must not become synthetic socket death
  await f.topology.reconcile();
  await f.topology.reconcile();
  assert.equal(attempts, 2);
  assert.deepEqual(f.calls, []);
});

test("same-pane Pi exit archives old agent and exposes existing shell without killing pane/window", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => archived.push(args);
  f.current.panes[1].agentId = "exited-pi";
  await f.topology.start();
  const workspace = [...f.topology.placements.values()].find((p) => p.tmuxWindowId === "@2");
  Object.assign(f.current.panes[1], { command: "zsh", agent: false, agentId: undefined });
  await f.topology.reconcile();
  await f.topology.reconcile();
  assert.deepEqual(archived, [["exited-pi", workspace.workspaceId]]);
  assert.equal(f.topology.placements.size, 2);
  assert.equal(f.creates.length, 2);
  assert.equal(f.creates.at(-1).workspaceId, workspace.workspaceId);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.detaches, []);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8")).agents.length,
    0,
  );
});

test("unknown startup owner is protected, verified same-pane successor retires only old metadata", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => {
    archived.push(args);
    return true;
  };
  f.current.panes[1].agentId = "old-pi";
  await f.topology.start();
  Object.assign(f.current.panes[1], { agent: true, agentId: undefined });
  await f.topology.reconcile();
  f.current.panes[1].agentId = "successor";
  await f.topology.reconcile();
  f.current.panes[1].sessionId = "$10";
  f.current.panes[1].windowId = "@1";
  await f.topology.reconcile();
  assert.deepEqual(
    archived.map((a) => a[0]),
    ["old-pi"],
  );
  assert.equal(f.creates.length, 3);
  assert.deepEqual(f.calls, []);
});

// Clara: B forked from A's native session, ended, then A reclaimed the SAME
// verified server/pane/workspace. Session ancestry is not ownership evidence.
const ghostB = "6d341e62-ghost-B";
const currentA = "54217fe0-current-A";
async function ghostFixture(t) {
  const f = await fixture(t);
  f.archived = [];
  f.options.archiveAgent = async (...args) => {
    if (!f.archived.some((a) => a[0] === args[0])) f.archived.push(args);
    return true;
  };
  f.current.serverId = "1107101:23656991:192";
  f.current.panes[1].id = "%1";
  f.current.panes[0].id = "%9";
  f.current.panes[1].agentId = ghostB;
  await f.topology.start();
  f.topology.stop();
  f.workspace = [...f.topology.placements.values()].find(
    (p) => p.tmuxWindowId === "@2",
  ).workspaceId;
  f.current.panes[1].agentId = currentA;
  return f;
}
async function savedAgents(f) {
  return JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8")).agents.map(
    ([, p]) => p.agentId,
  );
}

test("Clara B->A same-pane ghost retires once, persisted restart and explicit close are handled without tmux mutation", async (t) => {
  const f = await ghostFixture(t);
  const archive = f.options.archiveAgent;
  delete f.options.archiveAgent;
  await f.topology.reconcile();
  assert.deepEqual(await savedAgents(f), [ghostB, currentA]); // confirmed on-disk ghost shape
  f.options.archiveAgent = archive;
  const restarted = new TmuxTopology(f.options);
  t.after(() => restarted.stop());
  await restarted.start();
  restarted.stop();
  assert.deepEqual(f.archived, [[ghostB, f.workspace]]);
  assert.deepEqual(await savedAgents(f), [currentA]);
  const again = new TmuxTopology(f.options);
  t.after(() => again.stop());
  await again.start();
  again.stop();
  assert.equal(await again.closeAgent(ghostB, f.workspace), true);
  assert.equal(await again.closeAgent(ghostB, f.workspace), true);
  assert.equal(f.archived.length, 1);
  assert.equal(f.creates.length, 2);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.detaches, []);
});

test("closing an agent of an exited tmux server needs proof the server is gone", async (t) => {
  // This test process stands in for a live tmux server; a free pid stands in for an exited one.
  const stat = await fs.readFile("/proc/self/stat", "utf8");
  const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  for (const [serverId, gone] of [
    [`${process.pid}:${start}:456`, false],
    ["4194301:123:456", true],
  ]) {
    const f = await fixture(t);
    const archived = [];
    f.options.archiveAgent = async (...args) => {
      archived.push(args);
      return true;
    };
    f.current.serverId = serverId;
    f.current.panes[1].agentId = currentA;
    const topology = f.topology;
    await topology.start();
    topology.stop();
    const workspace = [...topology.placements.values()].find(
      (p) => p.tmuxWindowId === "@2",
    ).workspaceId;
    const live = f.options.snapshot;
    f.options.snapshot = async () => {
      throw Object.assign(new Error("no server running on /fake/socket"), {
        code: "ENOENT",
        path: f.current.socket,
      });
    };
    try {
      if (!gone) {
        await assert.rejects(
          topology.closeAgent(currentA, workspace),
          /Stale tmux server placement/,
        );
        assert.deepEqual(await savedAgents(f), [currentA], "uncertain close kept the agent");
      } else {
        assert.equal(await topology.closeAgent(currentA, workspace), true);
        assert.deepEqual(await savedAgents(f), [], "exited server's agent was retired");
        assert.deepEqual(archived, [[currentA, workspace]]);
      }
      assert.deepEqual(
        f.calls.filter(([, args]) => args[0] === "kill-pane"),
        [],
      );
    } finally {
      f.options.snapshot = live;
    }
  }
});

async function exitedAgentFixture(t, agentId) {
  const f = await fixture(t);
  f.archived = [];
  f.current.serverId = "4194301:123:456";
  f.current.panes[1].agentId = agentId;
  await f.topology.start();
  f.topology.stop();
  const placement = [...f.topology.placements.values()].find((p) => p.tmuxWindowId === "@2");
  const replacement = structuredClone(f.current);
  replacement.serverId = "4194302:456:789";
  replacement.panes = replacement.panes.map((pane) => ({
    ...pane,
    agent: false,
    agentId: undefined,
  }));
  f.current = replacement;
  return { ...f, placement, replacementPanes: structuredClone(replacement.panes) };
}

test("replaced server archive preserves colliding replacement panes", async (t) => {
  const agentId = "replaced-server-pi";
  const f = await exitedAgentFixture(t, agentId);
  f.options.archiveAgent = async (...args) => {
    f.archived.push(args);
    return true;
  };

  await assert.doesNotReject(f.topology.closeAgent(agentId, f.placement.workspaceId));
  assert.deepEqual(f.archived, [[agentId, f.placement.workspaceId]]);
  assert.deepEqual(f.current.panes, f.replacementPanes);
  assert.equal(f.topology.placements.has(f.placement.workspaceId), false);
  assert.equal(f.workspaces.records.get(f.placement.workspaceId).archivedAt !== null, true);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await savedAgents(f), []);
});

test("missing server archive clears placement after confirmed callback", async (t) => {
  const agentId = "missing-server-pi";
  const f = await exitedAgentFixture(t, agentId);
  f.options.snapshot = async (socket) => {
    throw Object.assign(new Error("No such file or directory"), {
      code: "ENOENT",
      path: socket,
    });
  };
  f.options.archiveAgent = async (...args) => {
    f.archived.push(args);
    return true;
  };

  await assert.doesNotReject(f.topology.closeAgent(agentId, f.placement.workspaceId));
  assert.deepEqual(f.archived, [[agentId, f.placement.workspaceId]]);
  assert.equal(f.topology.placements.has(f.placement.workspaceId), false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await savedAgents(f), []);
});

for (const result of [false, undefined]) {
  test(`unconfirmed dead-server archive retains binding (${result})`, async (t) => {
    const agentId = `unconfirmed-${String(result)}`;
    const f = await exitedAgentFixture(t, agentId);
    f.options.archiveAgent = async () => result;

    await assert.rejects(f.topology.closeAgent(agentId, f.placement.workspaceId));
    assert.equal(f.topology.placements.has(f.placement.workspaceId), true);
    assert.ok((await savedAgents(f)).includes(agentId));
    assert.deepEqual(f.current.panes, f.replacementPanes);
    assert.deepEqual(f.calls, []);
  });
}

test("failed dead-server archive keeps binding for retry", async (t) => {
  const agentId = "retry-dead-server-pi";
  const f = await exitedAgentFixture(t, agentId);
  let attempts = 0;
  f.options.archiveAgent = async (...args) => {
    if (++attempts === 1) throw new Error("archive failed");
    f.archived.push(args);
    return true;
  };

  await assert.rejects(f.topology.closeAgent(agentId, f.placement.workspaceId));
  assert.equal(f.topology.placements.has(f.placement.workspaceId), true);
  assert.ok((await savedAgents(f)).includes(agentId));
  await f.topology.closeAgent(agentId, f.placement.workspaceId);
  assert.deepEqual(f.archived, [[agentId, f.placement.workspaceId]]);
  assert.equal(f.topology.placements.has(f.placement.workspaceId), false);
  assert.deepEqual(f.current.panes, f.replacementPanes);
  assert.deepEqual(f.calls, []);
});

test("dead-server archive claim blocks retirement until the claim is released", async (t) => {
  const agentId = "claimed-dead-server-pi";
  const f = await exitedAgentFixture(t, agentId);
  f.options.archiveAgent = async (...args) => {
    f.archived.push(args);
    return true;
  };
  const release = await claimAgentArchive(agentId, f.options.launchDirectory);
  t.after(release);

  await assert.rejects(f.topology.closeAgent(agentId, f.placement.workspaceId));
  assert.equal(f.topology.placements.has(f.placement.workspaceId), true);
  assert.deepEqual(f.archived, []);
  await release();
  await f.topology.closeAgent(agentId, f.placement.workspaceId);
  assert.deepEqual(f.archived, [[agentId, f.placement.workspaceId]]);
});

test("unverified socket failure does not retire a dead server binding", async (t) => {
  const agentId = "uncertain-dead-server-pi";
  const f = await exitedAgentFixture(t, agentId);
  f.options.snapshot = async () => {
    throw new Error("timeout");
  };
  f.options.archiveAgent = async () => {
    assert.fail("unknown failures must not archive");
  };

  await assert.rejects(f.topology.closeAgent(agentId, f.placement.workspaceId));
  assert.equal(f.topology.placements.has(f.placement.workspaceId), true);
  assert.ok((await savedAgents(f)).includes(agentId));
  assert.deepEqual(f.calls, []);
});

test("replacement identity alone does not prove an old server exited", async (t) => {
  const stat = await fs.readFile("/proc/self/stat", "utf8");
  const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const agentId = "live-old-server-pi";
  const f = await fixture(t);
  f.current.serverId = `${process.pid}:${start}:456`;
  f.current.panes[1].agentId = agentId;
  const archived = [];
  f.options.archiveAgent = async (...args) => {
    archived.push(args);
    return true;
  };
  await f.topology.start();
  f.topology.stop();
  const placement = [...f.topology.placements.values()].find((p) => p.tmuxWindowId === "@2");
  f.current.serverId = "another-incarnation";

  await assert.rejects(f.topology.closeAgent(agentId, placement.workspaceId));
  assert.deepEqual(archived, []);
  assert.equal(f.topology.placements.has(placement.workspaceId), true);
  assert.ok((await savedAgents(f)).includes(agentId));
  assert.deepEqual(f.calls, []);
});

test("workspace close keeps stale server validation", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  f.topology.stop();
  const placement = [...f.topology.placements.values()][0];
  f.current.serverId = "replacement-incarnation";

  await assert.rejects(f.topology.closeWorkspace(placement.workspaceId));
  assert.equal(f.topology.placements.has(placement.workspaceId), true);
  assert.deepEqual(f.calls, []);
});

test("explicit archive retires an unmapped agent without closing a live sibling pane", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  const before = structuredClone(f.current);
  const unmappedWorkspace = topologyId("wks", "/old/socket", "99999999:1:1", "@1");
  const archived = [];
  f.options.archiveAgent = async (agentId, workspaceId) => {
    archived.push([agentId, workspaceId]);
    return true;
  };

  await f.topology.reconcile();
  assert.deepEqual(archived, []);
  assert.equal(await f.topology.retireSupersededAgent("old-pi", unmappedWorkspace), false);
  await assert.rejects(f.topology.closeAgent("old-pi", unmappedWorkspace));
  assert.equal(await f.topology.archiveUnmappedAgent("old-pi", unmappedWorkspace), true);
  assert.deepEqual(archived, [["old-pi", unmappedWorkspace]]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.current, before);
});

test("unmapped archive does not bypass known pane or workspace ownership", async (t) => {
  const f = await ghostFixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => {
    archived.push(args);
    return true;
  };
  assert.equal(await f.topology.archiveUnmappedAgent(currentA, f.workspace), false);
  assert.equal(await f.topology.archiveUnmappedAgent(ghostB, "wks_tmux_unknown"), false);
  assert.equal(await f.topology.archiveUnmappedAgent("unknown", "ordinary-workspace"), false);
  assert.deepEqual(archived, []);
  assert.deepEqual(f.calls, []);
});

for (const confirmation of [false, undefined]) {
  test(`unmapped archive requires confirmation (${confirmation}) and can be retried`, async (t) => {
    const f = await fixture(t);
    f.options.archiveAgent = async () => confirmation;
    await assert.rejects(f.topology.archiveUnmappedAgent("old-pi", "wks_tmux_unknown"));
    f.options.archiveAgent = async () => true;
    assert.equal(await f.topology.archiveUnmappedAgent("old-pi", "wks_tmux_unknown"), true);
    assert.deepEqual(f.calls, []);
  });
}

test("metadata-only retirement probe handles known successor but never closes live, missing or unknown owners", async (t) => {
  const f = await ghostFixture(t);
  f.current.panes[1].agentId = ghostB;
  assert.equal(await f.topology.retireSupersededAgent(ghostB, f.workspace), false);
  assert.equal(await f.topology.retireSupersededAgent("unknown", f.workspace), false);
  const pane = f.current.panes.splice(1, 1)[0];
  assert.equal(await f.topology.retireSupersededAgent(ghostB, f.workspace), false);
  f.current.panes.push({ ...pane, agentId: currentA });
  assert.equal(await f.topology.retireSupersededAgent(ghostB, "wks_tmux_wrong"), false);
  assert.equal(await f.topology.retireSupersededAgent(ghostB, f.workspace), true);
  assert.equal(await f.topology.retireSupersededAgent(ghostB, f.workspace), true);
  assert.deepEqual(f.archived, [[ghostB, f.workspace]]);
  assert.deepEqual(f.calls, []);
});

test("explicit ghost close before reconciliation archives metadata, not successor pane or descendants", async (t) => {
  const f = await ghostFixture(t);
  assert.equal(await f.topology.closeAgent(ghostB, f.workspace), true);
  assert.deepEqual(f.archived, [[ghostB, f.workspace]]);
  assert.deepEqual(await savedAgents(f), []);
  assert.equal(f.current.panes[1].agentId, currentA);
  assert.deepEqual(f.calls, []);
  assert.equal(f.creates.length, 2);
});

// Fresh terminals: an incarnation change re-keys both, a moved agent pane re-attaches.
const moved = {
  "changed incarnation": 4,
  "changed workspace": 3,
  "old owner elsewhere": 3,
  "other socket old owner": 3,
};
for (const guard of [
  "unknown owner",
  "legacy owner",
  "infrastructure pane",
  "infrastructure session",
  "unknown session",
  "changed incarnation",
  "changed workspace",
  "ambiguous rows",
  "old owner elsewhere",
  "other socket old owner",
  "other socket unavailable",
  "callback unavailable",
  "live launch claim",
  "return of old owner",
  "successor changed",
]) {
  test(`same-pane successor retirement fails closed: ${guard}`, async (t) => {
    const f = await ghostFixture(t);
    if (guard === "unknown owner") delete f.current.panes[1].agentId;
    if (guard === "legacy owner")
      Object.assign(f.current.panes[1], { command: "pi", agentId: undefined });
    if (guard === "infrastructure pane") f.current.panes[1].infrastructure = true;
    if (guard === "infrastructure session")
      f.current.sessions.find((s) => s.id === "$2").infrastructure = true;
    if (guard === "unknown session")
      f.current.sessions = f.current.sessions.filter((s) => s.id !== "$2");
    if (guard === "changed incarnation") f.current.serverId = "1107101:other:192";
    if (guard === "changed workspace") f.current.panes[1].windowId = "@1";
    if (guard === "ambiguous rows")
      f.current.panes.push({ ...f.current.panes[1], agentId: "third-owner" });
    if (guard === "old owner elsewhere")
      f.current.panes.push({ ...f.current.panes[1], id: "%99", agentId: ghostB });
    if (guard.startsWith("other socket")) {
      f.options.sockets = async () => [f.current.socket, "/other/socket"];
      f.options.snapshot = async (socket) => {
        if (socket === f.current.socket) return structuredClone(f.current);
        if (guard === "other socket unavailable") throw new Error("unavailable");
        return {
          ...structuredClone(f.current),
          socket,
          panes: [{ ...f.current.panes[1], agentId: ghostB }],
        };
      };
    }
    if (guard === "callback unavailable") delete f.options.archiveAgent;
    if (guard === "live launch claim") {
      const release = await claimAgentArchive(ghostB, f.options.launchDirectory);
      t.after(release);
    }
    if (guard === "return of old owner" || guard === "successor changed") {
      let reads = 0;
      f.options.snapshot = async () => {
        const value = structuredClone(f.current);
        if (++reads > 1)
          value.panes[1].agentId = guard === "return of old owner" ? ghostB : "third-owner";
        return value;
      };
    }
    await f.topology.reconcile();
    assert.deepEqual(f.archived, []);
    // A live old agent elsewhere may update its binding, but must not archive.
    assert.ok((await savedAgents(f)).includes(ghostB));
    assert.deepEqual(f.calls, []);
    assert.equal(f.creates.length, moved[guard] ?? 2);
  });
}

for (const guard of ["unknown owner", "callback unavailable", "return of old owner"]) {
  test(`explicit ghost close refuses uncertainty without fallthrough: ${guard}`, async (t) => {
    const f = await ghostFixture(t);
    if (guard === "unknown owner") delete f.current.panes[1].agentId;
    if (guard === "callback unavailable") delete f.options.archiveAgent;
    if (guard === "return of old owner") {
      let reads = 0;
      f.options.snapshot = async () => {
        const s = structuredClone(f.current);
        if (++reads > 1) s.panes[1].agentId = ghostB;
        return s;
      };
    }
    await assert.rejects(
      f.topology.closeAgent(ghostB, f.workspace),
      /ownership changed|Stale tmux/,
    );
    assert.deepEqual(f.archived, []);
    assert.deepEqual(f.calls, []);
    assert.ok((await savedAgents(f)).includes(ghostB));
  });
}

for (const result of [false, undefined]) {
  test(`fulfilled but unconfirmed archive callback (${result}) never retires binding or reports handled`, async (t) => {
    const f = await ghostFixture(t);
    f.options.archiveAgent = async () => result;
    await assert.rejects(
      f.topology.retireSupersededAgent(ghostB, f.workspace),
      /archive was not confirmed/,
    );
    await assert.rejects(f.topology.closeAgent(ghostB, f.workspace), /archive was not confirmed/);
    await f.topology.reconcile();
    assert.ok((await savedAgents(f)).includes(ghostB));
    assert.deepEqual(f.calls, []);
  });
}

test("persisted retirement receipt requires fresh authoritative archive confirmation", async (t) => {
  const f = await ghostFixture(t);
  await f.topology.reconcile();
  f.options.archiveAgent = async () => false;
  const restarted = new TmuxTopology(f.options);
  t.after(() => restarted.stop());
  await restarted.start();
  restarted.stop();
  await assert.rejects(
    restarted.retireSupersededAgent(ghostB, f.workspace),
    /archive was not confirmed/,
  );
  await assert.rejects(restarted.closeAgent(ghostB, f.workspace), /archive was not confirmed/);
  assert.deepEqual(f.calls, []);
});

test("successor archival holds exclusive old-agent launch claim through callback", async (t) => {
  const f = await ghostFixture(t);
  f.options.archiveAgent = async () => {
    assert.equal(await claimAgentArchive(ghostB, f.options.launchDirectory), undefined);
    return true;
  };
  assert.equal(await f.topology.closeAgent(ghostB, f.workspace), true);
  const release = await claimAgentArchive(ghostB, f.options.launchDirectory);
  assert.ok(release);
  await release();
  assert.deepEqual(f.calls, []);
});

test("automatic successor callback failure persists binding and retries idempotently", async (t) => {
  const f = await ghostFixture(t);
  let attempts = 0;
  f.options.archiveAgent = async (...args) => {
    if (++attempts === 1) throw new Error("archive failed");
    f.archived.push(args);
    return true;
  };
  await f.topology.reconcile();
  assert.ok((await savedAgents(f)).includes(ghostB));
  await f.topology.reconcile();
  await f.topology.reconcile();
  assert.deepEqual(await savedAgents(f), [currentA]);
  assert.deepEqual(f.archived, [[ghostB, f.workspace]]);
  assert.equal(attempts, 2);
  assert.deepEqual(f.calls, []);
  assert.equal(f.creates.length, 2);
});

test("successor callback failure keeps old binding until successful explicit retry", async (t) => {
  const f = await ghostFixture(t);
  let attempts = 0;
  f.options.archiveAgent = async (...args) => {
    if (++attempts === 1) throw new Error("archive failed");
    f.archived.push(args);
    return true;
  };
  await assert.rejects(f.topology.closeAgent(ghostB, f.workspace), /archive failed/);
  assert.ok((await savedAgents(f)).includes(ghostB));
  assert.equal(await f.topology.closeAgent(ghostB, f.workspace), true);
  assert.deepEqual(f.archived, [[ghostB, f.workspace]]);
  assert.deepEqual(f.calls, []);
  assert.equal(f.creates.length, 2);
});

test("restart loads identity index and does not recreate existing proxies", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  f.topology.stop();
  const again = new TmuxTopology(f.options);
  t.after(() => again.stop());
  await again.start();
  assert.equal(f.creates.length, 2);
  assert.equal(again.placements.size, 2);
});

for (const companion of [
  "verified job",
  "retained job",
  "ordinary shell",
  "unverified job",
  "root agent",
]) {
  test(`managed child workspace background classification with ${companion}`, async (t) => {
    const f = await fixture(t);
    f.options.isBackgroundAgent = async (id) => id === "managed-child";
    Object.assign(f.current.panes[0], { command: "pi", agent: true, agentId: "managed-child" });
    f.current.panes.push({
      ...f.current.panes[0],
      id: "%20",
      command: "node",
      agent: companion === "root agent",
      agentId: companion === "root agent" ? "root" : undefined,
      backgroundJob: ["verified job", "retained job"].includes(companion),
    });
    await f.topology.start();
    const workspace = [...f.workspaces.records.values()].find(
      (w) => w.displayName === "window one",
    );
    assert.equal(workspace.background, ["verified job", "retained job"].includes(companion));
    assert.deepEqual(f.calls, [], "classification cannot mutate panes");
  });
}

for (const mixed of [false, true]) {
  test(`initial managed gate publication preserves mixed=${mixed} visibility`, async (t) => {
    const f = await fixture(t);
    f.options.isBackgroundAgent = async () => assert.fail("gate has no imported agent");
    f.current.panes = [{ ...f.current.panes[0], command: "sh", agent: false, managedLaunch: true }];
    if (mixed) f.current.panes.push({ ...f.current.panes[0], id: "%20", managedLaunch: false });
    await f.topology.start();
    assert.equal([...f.workspaces.records.values()][0].background, !mixed);
    assert.deepEqual(f.calls, [], "launch classification cannot mutate panes");
  });
}

for (const mixed of [false, true]) {
  test(`job-only initial publication preserves mixed=${mixed} visibility`, async (t) => {
    const f = await fixture(t);
    f.options.isBackgroundAgent = async () => assert.fail("no agent to classify");
    f.current.panes = [{ ...f.current.panes[0], agent: false, backgroundJob: true }];
    if (mixed) f.current.panes.push({ ...f.current.panes[0], id: "%20", backgroundJob: false });
    await f.topology.start();
    assert.equal([...f.workspaces.records.values()][0].background, !mixed);
    assert.deepEqual(f.calls, [], "classification cannot mutate panes");
  });
}
