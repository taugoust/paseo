import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import net from "node:net";
import { createHash } from "node:crypto";

// Use the shipped registry schema, not a permissive test-only copy. No tmux command
// is executed: every topology process boundary is injected below.
const install = process.env.PASEO_INSTALL;
if (!install) throw new Error("Set PASEO_INSTALL to installed lib/paseo directory");
const schema = pathToFileURL(
  path.join(install, "packages/server/dist/server/server/workspace-registry.js"),
).href;
const source = (
  await fs.readFile(
    process.env.PASEO_TOPOLOGY_SOURCE ?? new URL("./tmux-topology.ts", import.meta.url),
    "utf8",
  )
)
  .replace('from "./workspace-registry.js";', `from "${schema}";`)
  .replace('from "./workspace-registry.js";', `from "${schema}";`)
  .replaceAll(
    '"@taugoust/pi-terminal/tmux"',
    JSON.stringify(
      pathToFileURL(path.join(install, "node_modules/@taugoust/pi-terminal/dist/tmux.js")).href,
    ),
  )
  .replaceAll(
    '"@taugoust/pi-terminal/presentation"',
    JSON.stringify(
      pathToFileURL(path.join(install, "node_modules/@taugoust/pi-terminal/dist/presentation.js"))
        .href,
    ),
  )
  .replace(
    '"./managed-hc-topology.js"',
    JSON.stringify(
      pathToFileURL(path.join(install, "packages/server/dist/server/server/managed-hc-topology.js"))
        .href,
    ),
  );
const code = stripTypeScriptTypes(source, { mode: "transform" });
const {
  TmuxTopology,
  projectSnapshot,
  topologyId,
  readSnapshot,
  discoverSockets,
  startTmuxTopology,
  tmuxSocketRoots,
  classifyPaneOwner,
  classifyBackgroundJobPane,
  classifyBackgroundJobLaunch,
  classifyManagedLaunch,
  decodeTmuxLaunchCommand,
  readPiProcessIdentity,
  claimAgentArchive,
} = await import(
  process.env.PASEO_TOPOLOGY_COMPILED === "1"
    ? pathToFileURL(path.join(install, "packages/server/dist/server/server/tmux-topology.js")).href
    : `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
);

test("managed launch evidence classifies the gate before import and validates committed incarnation", async (t) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "paseo-launch-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const socket = path.join(directory, "socket");
  await fs.writeFile(socket, "");
  const file = path.join(directory, "launch-intent.json");
  const nonce = "a".repeat(64);
  const command = `PASEO_MANAGED_LAUNCH=${Buffer.from(file).toString("base64url")}.${nonce}; gate shell`;
  const intent = {
    schemaVersion: 1,
    command,
    nonce,
    socketPath: socket,
    serverEpoch: "1:2",
    ownerPid: 10,
    ownerToken: "10:20",
    runtimeId: "runtime",
    childId: "child",
    presentation: "background",
  };
  await fs.writeFile(file, JSON.stringify(intent), { mode: 0o600 });
  const pane = {
    startCommand: `"${command}"`,
    socket,
    serverId: "1:2:3",
    paneId: "%4",
    panePid: "30",
    dead: false,
  };
  const owner = async (pid) => ({ startToken: `boot:${pid === "10" ? "20" : "40"}`, state: "S" });
  assert.equal(await classifyManagedLaunch(pane, owner), "background");
  assert.equal(
    await classifyManagedLaunch(
      { ...pane, startCommand: `"${command}; arbitrary command"` },
      owner,
    ),
    undefined,
  );
  assert.equal(await classifyManagedLaunch({ ...pane, serverId: "1:3:3" }, owner), undefined);
  await fs.writeFile(file, JSON.stringify({ ...intent, command: undefined }));
  assert.equal(await classifyManagedLaunch(pane, owner), undefined);
  await fs.writeFile(file, JSON.stringify(intent));
  await fs.chmod(file, 0o644);
  assert.equal(await classifyManagedLaunch(pane, owner), undefined);
  await fs.chmod(file, 0o600);
  await fs.chmod(directory, 0o755);
  assert.equal(await classifyManagedLaunch(pane, owner), undefined);
  await fs.chmod(directory, 0o700);
  await fs.rename(file, `${file}.real`);
  await fs.symlink(`${file}.real`, file);
  assert.equal(await classifyManagedLaunch(pane, owner), undefined);
  await fs.unlink(file);
  await fs.rename(`${file}.real`, file);
  assert.equal(
    await classifyManagedLaunch({ ...pane, startCommand: "ordinary shell" }, owner),
    undefined,
  );
  assert.equal(await classifyManagedLaunch(pane, async () => undefined), undefined);
  await fs.writeFile(file, JSON.stringify({ ...intent, presentation: "foreground-staged" }));
  assert.equal(await classifyManagedLaunch(pane, owner), "foreground-staged");
  const manifest = {
    runtimeId: "runtime",
    childId: "child",
    panePid: 30,
    paneProcessToken: "30:40",
    placement: { ownershipNonce: nonce, paneId: "%4" },
    presentation: "background",
  };
  await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifest), {
    mode: 0o600,
  });
  assert.equal(await classifyManagedLaunch(pane, owner), "background");
  assert.equal(
    await classifyManagedLaunch(pane, async () => ({ startToken: "boot:41", state: "S" })),
    undefined,
  );
  assert.equal(
    await classifyManagedLaunch({ ...pane, dead: true }, async () => undefined),
    "background",
  );
  assert.equal(await classifyManagedLaunch({ ...pane, paneId: "%5" }, owner), undefined);
});

test("tmux launch command decoding never evaluates or accepts unknown shell escapes", () => {
  assert.equal(
    decodeTmuxLaunchCommand('"test \\$name \\"quoted\\" \\\\ path\\n\\t\\037"'),
    'test $name "quoted" \\ path\n\t\x1f',
  );
  assert.equal(decodeTmuxLaunchCommand('"bad\\q"'), undefined);
  assert.equal(decodeTmuxLaunchCommand('"bad" suffix"'), undefined);
  assert.equal(decodeTmuxLaunchCommand('"bad\\"'), undefined);
  assert.equal(decodeTmuxLaunchCommand("unquoted"), undefined);
});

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
    hcSnapshot: async () => [],
    launchDirectory: path.join(home, "launches"),
    projectRegistry: projects,
    workspaceRegistry: workspaces,
    terminalManager,
    logger: { warn() {} },
    sockets: async () => [current.socket],
    snapshot: async () => structuredClone(current),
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
  options.backend = {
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
  };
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
  const enabled = process.env.PASEO_TMUX_TOPOLOGY;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (enabled === undefined) delete process.env.PASEO_TMUX_TOPOLOGY;
    else process.env.PASEO_TMUX_TOPOLOGY = enabled;
  });
  Object.defineProperty(process, "platform", { value: "darwin" });
  process.env.PASEO_TMUX_TOPOLOGY = "1";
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
  const f = await fixture(t);
  await f.topology.start();
  assert.equal(f.creates[0].command, process.env.PASEO_TMUX_PANE_PROXY);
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

test("import uses real schema, is idempotent, agent panes never get terminal resources", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  await f.topology.reconcile();
  assert.equal(f.projects.records.size, 2);
  assert.equal(f.workspaces.records.size, 2);
  assert.equal(f.projects.writes.length, 2);
  assert.equal(f.workspaces.writes.length, 2);
  assert.equal(f.creates.length, 1);
  assert.equal(f.creates[0].args[1], f.current.socket);
  assert.deepEqual(f.calls, []);
  const index = JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8"));
  assert.equal(index.placements.length, 2);
  assert.equal(JSON.stringify(index).includes("token"), false);
});

test("hc discovery ignores unmanaged runtimes without adopting or inspecting their terminals", async (t) => {
  const { readManagedHc } = await import(
    pathToFileURL(path.join(install, "packages/server/dist/server/server/managed-hc-topology.js"))
      .href
  );
  const home = await fs.mkdtemp(path.join(tmpdir(), "paseo-unmanaged-hc-"));
  const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  const directory = path.join(home, ".pi/paseo-bridge/runtimes");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(directory, "root.json"),
    JSON.stringify({
      managed: false,
      sessionFile: "/not-a-worker/session.jsonl",
      presentation: { backend: "hc", socketPath: "/not-a-managed-core", address: "t1", herdr: {} },
    }),
    { mode: 0o600 },
  );
  assert.deepEqual(
    await readManagedHc(
      () => assert.fail("unmanaged runtime inspected"),
      new Map(),
      (error) => {
        throw error;
      },
    ),
    [],
  );
});

test("managed hc groups use shared IDs and local attach close cannot mutate hosted work", async (t) => {
  const { hcTerminalId, herdrProjectId, herdrWorkspaceId } = await import(
    pathToFileURL(path.join(install, "node_modules/@taugoust/pi-terminal/dist/presentation.js"))
      .href
  );
  const f = await fixture(t);
  const presentation = {
    backend: "hc",
    socketPath: "/private/hc.sock",
    address: "t7",
    herdr: {
      backend: "herdr",
      socketPath: "/private/herdr.sock",
      socketInode: "123",
      workspaceId: "ws1",
      tabId: "ws1:t2",
      paneId: "pane3",
    },
  };
  f.options.hcSnapshot = async () => [{ presentation, cwd: "/same", name: "Private job" }];
  f.options.hcExecutable = "/private/bin/hc";
  await f.topology.start();
  const id = hcTerminalId(presentation);
  const workspaceId = herdrWorkspaceId(presentation.herdr);
  assert.equal(f.topology.hasWorkspace(workspaceId), true);
  assert.equal(f.topology.hasWorkspace("wks_herdr_unknown"), false);
  assert.equal((await f.workspaces.get(workspaceId)).projectId, herdrProjectId(presentation.herdr));
  assert.deepEqual(f.creates.at(-1), {
    id,
    cwd: "/same",
    workspaceId,
    name: "Private job",
    command: "/private/bin/hc",
    args: ["attach", "t7"],
    env: { HC_SOCKET: "/private/hc.sock" },
  });
  await f.topology.reconcile();
  assert.equal(f.creates.filter((input) => input.id === id).length, 1);
  assert.equal(await f.topology.closeTerminal(id), true);
  assert.deepEqual(f.detaches, [id]);
  await assert.rejects(f.topology.closeWorkspace(workspaceId));
  assert.deepEqual(f.calls, []);
});

test("ordinary→agent and pane move detach proxies only, never kill user panes", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  f.current.panes[0].agent = true;
  await f.topology.reconcile();
  assert.equal(f.detaches.length, 1);
  assert.deepEqual(f.calls, []);
  f.current.panes[0].agent = false;
  await f.topology.reconcile();
  f.current.panes[0].windowId = "@2";
  f.current.panes[0].sessionId = "$2";
  await f.topology.reconcile();
  assert.equal(f.detaches.length, 2);
  assert.deepEqual(f.calls, []);
});

test("dead panes get no pane bridge and a pane that dies loses its bridge", async (t) => {
  const f = await fixture(t);
  f.current.panes[0].dead = true;
  await f.topology.start();
  await f.topology.reconcile();
  assert.equal(f.creates.length, 0);
  f.current.panes[0].dead = false;
  await f.topology.reconcile();
  assert.equal(f.creates.length, 1);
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
  assert.equal(f.creates.length, 2);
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
  assert.equal(f.detaches.length, 1);
  assert.deepEqual(f.calls, []);
});

test("tagged Pi follows window placement without replacing its TUI or creating a terminal", async (t) => {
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
  assert.equal(f.creates.length, 1);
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
  assert.equal(f.detaches.length, 1);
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
  await f.topology.applySnapshot(stale);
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
  assert.equal(f.creates.length, 1); // unrelated ordinary pane survives
  const saved = JSON.parse(await fs.readFile(path.join(f.home, "tmux-topology.json"), "utf8"));
  assert.deepEqual(saved.agents, []);
});

test("missing-pane explicit archive refusal retains binding while legacy void callback remains compatible", async (t) => {
  const f = await fixture(t);
  f.current.panes[1].agentId = "missing-pi";
  await f.topology.start();
  f.current.panes = f.current.panes.filter((p) => p.id !== "%2");
  f.options.archiveAgent = async () => false;
  await f.topology.reconcile();
  const file = path.join(f.home, "tmux-topology.json");
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).agents.length, 1);
  f.options.archiveAgent = async () => {}; // Deliberately preserve old callback compatibility.
  await f.topology.reconcile();
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).agents, []);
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

test("stale ID/dead PID/reused PID/missing token never hide an ordinary returned shell", async () => {
  const ordinary = { agent: false, agentId: undefined };
  assert.deepEqual(await classifyPaneOwner({ command: "zsh", agentId: "stale" }), ordinary);
  assert.deepEqual(
    await classifyPaneOwner({ command: "zsh", pid: "42", agentId: "stale" }, async () => ({
      startToken: "abcd:1",
      state: "S",
    })),
    ordinary,
  );
  const tagged = { command: "zsh", pid: "42", startToken: "abcd:1", agentId: "stale" };
  assert.deepEqual(await classifyPaneOwner(tagged, async () => undefined), ordinary);
  assert.deepEqual(
    await classifyPaneOwner(tagged, async () => ({ startToken: "abcd:2", state: "S" })),
    ordinary,
  );
  assert.deepEqual(
    await classifyPaneOwner(tagged, async () => ({ startToken: "abcd:1", state: "Z" })),
    ordinary,
  );
});

test("valid Pi PID/start token protects foreground bash/agentsh children and startup without an agent ID", async () => {
  const read = async () => ({ startToken: "abcd:1234", state: "S" });
  for (const command of ["bash", "zsh", "agentsh", "sleep", "node"]) {
    assert.deepEqual(
      await classifyPaneOwner(
        { command, pid: "42", startToken: "abcd:1234", agentId: "live" },
        read,
      ),
      { agent: true, agentId: "live" },
    );
  }
  assert.deepEqual(
    await classifyPaneOwner({ command: "bash", pid: "42", startToken: "abcd:1234" }, read),
    { agent: true, agentId: undefined },
  );
  assert.deepEqual(await classifyPaneOwner({ command: "pi", agentId: "stale" }), {
    agent: true,
    agentId: undefined,
  });
});

test("unknown owner inspection failure is not interpreted as ordinary-shell transition", async () => {
  await assert.rejects(
    classifyPaneOwner(
      { command: "zsh", pid: "42", startToken: "abcd:1234", agentId: "live" },
      async () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      },
    ),
    /permission denied/,
  );
  const identity = await readPiProcessIdentity(String(process.pid));
  const boot = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  assert.ok(identity.startToken.startsWith(`${boot}:`));
  assert.match(identity.startToken.slice(boot.length + 1), /^\d+$/);
});

test("same-pane Pi exit archives old agent and exposes existing shell without killing pane/window", async (t) => {
  const f = await fixture(t);
  const archived = [];
  f.options.archiveAgent = async (...args) => archived.push(args);
  f.current.panes[1].agentId = "exited-pi";
  await f.topology.start();
  const workspace = [...f.topology.placements.values()].find((p) => p.tmuxWindowId === "@2");
  Object.assign(
    f.current.panes[1],
    { command: "zsh" },
    await classifyPaneOwner(
      { command: "zsh", agentId: "exited-pi", pid: "42", startToken: "abcd:1" },
      async () => undefined,
    ),
  );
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
  Object.assign(
    f.current.panes[1],
    await classifyPaneOwner({ command: "agentsh", pid: "42", startToken: "abcd:2" }, async () => ({
      startToken: "abcd:2",
      state: "S",
    })),
  );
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
  assert.equal(f.creates.length, 1);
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
  assert.equal(f.creates.length, 1);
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
  assert.equal(f.creates.length, 1);
});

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
    assert.equal(f.creates.length, guard === "changed incarnation" ? 2 : 1);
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
  assert.equal(f.creates.length, 1);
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
  assert.equal(f.creates.length, 1);
});

test("restart loads identity index and does not recreate existing proxies", async (t) => {
  const f = await fixture(t);
  await f.topology.start();
  f.topology.stop();
  const again = new TmuxTopology(f.options);
  t.after(() => again.stop());
  await again.start();
  assert.equal(f.creates.length, 1);
  assert.equal(again.placements.size, 2);
});

test("background job presentation requires a valid job marker and matching live process incarnation", async () => {
  const input = { jobId: `job-${"a".repeat(24)}`, pid: "123", startToken: "linux-proc:456" };
  assert.equal(
    await classifyBackgroundJobPane(input, async () => ({ startToken: "abcd:456", state: "S" })),
    true,
  );
  for (const owner of [
    undefined,
    { startToken: "abcd:789", state: "S" },
    { startToken: "abcd:456", state: "Z" },
  ]) {
    assert.equal(await classifyBackgroundJobPane(input, async () => owner), false);
  }
  for (const change of [{ jobId: "ordinary" }, { pid: "0" }, { startToken: "" }]) {
    assert.equal(
      await classifyBackgroundJobPane({ ...input, ...change }, async () =>
        assert.fail("invalid evidence must not inspect a process"),
      ),
      false,
    );
  }
  assert.equal(
    await classifyBackgroundJobPane({ ...input, pid: "", dead: true }, async () =>
      assert.fail("retained dead pane needs no live process"),
    ),
    true,
  );
  await assert.rejects(
    classifyBackgroundJobPane(input, async () => {
      throw Error("permission denied");
    }),
    /permission denied/,
  );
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

test("job launch evidence validates creation, commit, completion and rejects stale or forged evidence", async (t) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "paseo-job-launch-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const socket = path.join(directory, "socket");
  await fs.writeFile(socket, "");
  const file = path.join(directory, "launch-intent.json");
  const nonce = "a".repeat(64);
  const command = `PASEO_BACKGROUND_JOB_LAUNCH=${Buffer.from(file).toString("base64url")}.${nonce} runner`;
  const intent = {
    schemaVersion: 1,
    nonce,
    command,
    jobId: `job-${"b".repeat(24)}`,
    socketPath: socket,
    serverEpoch: "1:2",
    ownerPid: 10,
    ownerToken: "10:20",
  };
  const pane = {
    startCommand: `"${command}"`,
    socket,
    serverId: "1:2:3",
    paneId: "%4",
    panePid: "30",
    dead: false,
  };
  const owner = async (pid) => ({ startToken: `boot:${pid === "10" ? "20" : "40"}`, state: "S" });
  const save = (record) => fs.writeFile(file, JSON.stringify(record), { mode: 0o600 });
  await save(intent);
  assert.equal(await classifyBackgroundJobLaunch(pane, owner), true);
  assert.equal(await classifyBackgroundJobLaunch({ ...pane, dead: true }, owner), false);
  assert.equal(await classifyBackgroundJobLaunch(pane, async () => undefined), false);
  const committed = { ...intent, paneId: "%4", panePid: 30, paneStartToken: "linux-proc:40" };
  await save(committed);
  assert.equal(await classifyBackgroundJobLaunch(pane, owner), true);
  assert.equal(
    await classifyBackgroundJobLaunch({ ...pane, panePid: "", dead: true }, async () => undefined),
    true,
  );
  assert.equal(await classifyBackgroundJobLaunch({ ...pane, paneId: "%5" }, owner), false);
  assert.equal(await classifyBackgroundJobLaunch({ ...pane, serverId: "1:9:3" }, owner), false);
  assert.equal(
    await classifyBackgroundJobLaunch({ ...pane, startCommand: `"${command}; extra"` }, owner),
    false,
  );
  assert.equal(
    await classifyBackgroundJobLaunch(pane, async () => ({ startToken: "boot:99", state: "S" })),
    false,
  );
  await fs.chmod(file, 0o644);
  assert.equal(await classifyBackgroundJobLaunch(pane, owner), false);
});

test("snapshot reader parses immutable IDs and infrastructure tags without live tmux", async (t) => {
  const f = await fixture(t);
  const socket = path.join(f.home, "snapshot-socket");
  await fs.writeFile(socket, "fake socket inode");
  const sep = "\x1f";
  let currentCommand = "node",
    jobPane = false,
    jobName = "Build the package",
    paneTitle = "pane-fallback";
  const run = async (_socket, args) => {
    if (args[0] === "display-message") return String(process.pid);
    if (args[0] === "list-sessions")
      return (
        ["$2", "user", "/same", "", ""].join(sep) +
        "\n" +
        ["$0", "stage", "/same", "1", ""].join(sep)
      );
    assert.ok(args.at(-1).includes("#{@pi_background_job_name}"));
    const jobId = jobPane ? `job-${"a".repeat(24)}` : "";
    return [
      "$2",
      "@3",
      "window",
      "%4",
      "/same",
      currentCommand,
      "",
      "",
      jobPane ? "" : "123",
      jobPane ? "" : "agent-1",
      jobPane ? "" : "abcd:1234",
      jobId,
      jobPane ? jobName : "",
      jobPane ? paneTitle : "",
      jobPane ? "123" : "",
      jobPane ? "linux-proc:1234" : "",
      "0",
      "",
    ].join(sep);
  };
  Object.assign(run, {
    serverProcess: () => run(socket, ["display-message"]),
    listRootContainers: async () =>
      (await run(socket, ["list-sessions"])).split("\n").map((line) => {
        const [rootId, name, cwd, pi, paseo] = line.split(sep);
        return {
          rootId,
          name,
          cwd,
          tags: { "@pi_infrastructure": pi, "@paseo_infrastructure": paseo },
        };
      }),
    listTopologyPanes: async (_socket, tags) => {
      const f = (await run(socket, ["list-panes", tags.map((tag) => `#{${tag}}`).join(sep)])).split(
        sep,
      );
      return [
        {
          rootId: f[0],
          containerId: f[1],
          containerName: f[2],
          paneId: f[3],
          cwd: f[4],
          currentCommand: f[5],
          tags: Object.fromEntries(
            tags.map((tag, index) => [tag, f[[6, 7, 8, 9, 10, 11, 12, 15][index]]]),
          ),
          title: f[13],
          processId: f[14],
          exited: f[16] === "1",
          command: f[17],
        },
      ];
    },
  });
  const s = await readSnapshot(socket, run, async () => ({ startToken: "abcd:1234", state: "S" }));
  assert.match(s.serverId, new RegExp(`^${process.pid}:`));
  assert.equal(s.sessions[1].infrastructure, true);
  assert.equal(s.panes[0].agent, true);
  assert.equal(projectSnapshot(s).windows[0].tmuxWindowId, "@3");
  currentCommand = "zsh";
  const returnedShell = await readSnapshot(socket, run, async () => undefined);
  assert.equal(returnedShell.panes[0].agent, false);
  assert.equal(returnedShell.panes[0].agentId, undefined);
  assert.equal(projectSnapshot(returnedShell).windows.length, 1);
  jobPane = true;
  const observedJob = await readSnapshot(socket, run, async () => ({
    startToken: "abcd:1234",
    state: "S",
  }));
  assert.equal(observedJob.panes[0].agent, false);
  assert.equal(observedJob.panes[0].backgroundJob, true);
  assert.equal(observedJob.panes[0].backgroundJobName, "Build the package");
  // Updated published metadata is reflected by the next topology snapshot.
  jobName = "Build release artifacts";
  const renamedJob = await readSnapshot(socket, run, async () => ({
    startToken: "abcd:1234",
    state: "S",
  }));
  assert.equal(renamedJob.panes[0].backgroundJobName, "Build release artifacts");
  const f2 = await fixture(t);
  await f2.topology.start();
  const observedPane = {
    ...f2.current.panes[0],
    backgroundJob: true,
    backgroundJobName: "Build the package",
  };
  f2.current.panes = [observedPane];
  await f2.topology.reconcile();
  const terminalKey = topologyId("trm", f2.current.socket, f2.current.serverId, observedPane.id);
  assert.equal(f2.terminalManager.getTerminal(terminalKey).getTitle(), "Build the package");
  f2.current.panes[0] = { ...observedPane, backgroundJobName: "Build release artifacts" };
  await f2.topology.reconcile();
  assert.equal(f2.terminalManager.getTerminal(terminalKey).getTitle(), "Build release artifacts");
  f2.current.panes[0] = { ...observedPane, backgroundJobName: "Background job" };
  await f2.topology.reconcile();
  assert.equal(f2.terminalManager.getTerminal(terminalKey).getTitle(), "Background job");
  jobName = "";
  paneTitle = `job-${"a".repeat(24)}`;
  const idTitleFallback = await readSnapshot(socket, run, async () => ({
    startToken: "abcd:1234",
    state: "S",
  }));
  assert.equal(idTitleFallback.panes[0].backgroundJobName, "Background job");
  jobPane = false;
  const fallbackName = await readSnapshot(socket, run, async () => ({
    startToken: "abcd:1234",
    state: "S",
  }));
  jobPane = true;
  assert.equal(fallbackName.panes[0].backgroundJobName, undefined);
  const reusedPid = await readSnapshot(socket, run, async () => ({
    startToken: "abcd:999",
    state: "S",
  }));
  assert.equal(reusedPid.panes[0].backgroundJob, false);
  assert.equal(reusedPid.panes[0].backgroundJobName, undefined);
});

test("socket discovery includes XDG runtime socket and deduplicates symlink aliases", async (t) => {
  const f = await fixture(t);
  const runtime = path.join(f.home, "runtime");
  const directory = path.join(runtime, `tmux-${process.getuid()}`);
  await fs.mkdir(directory, { recursive: true });
  const socket = path.join(directory, "default"),
    alias = path.join(f.home, "alias");
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await fs.symlink(socket, alias);
  const env = {
    XDG_RUNTIME_DIR: runtime,
    TMUX_TMPDIR: path.join(f.home, "empty"),
    PASEO_TMUX_SOCKETS: JSON.stringify([alias]),
  };
  assert.deepEqual(await discoverSockets(env, path.join(f.home, "default-root")), [socket]);
});

test("configured tmux roots never replace the manual /tmp root", () => {
  assert.deepEqual(
    tmuxSocketRoots({ TMUX_TMPDIR: "/configured", XDG_RUNTIME_DIR: "/runtime" }, 123),
    ["/tmp/tmux-123", "/configured/tmux-123", "/runtime/tmux-123"],
  );
  assert.deepEqual(tmuxSocketRoots({ TMUX_TMPDIR: "/tmp", XDG_RUNTIME_DIR: "/tmp" }, 123), [
    "/tmp/tmux-123",
  ]);
});

test("concurrent default/configured/runtime/explicit sockets are discovered and canonical aliases deduplicated", async (t) => {
  const f = await fixture(t);
  const roots = ["manual", "configured", "runtime", "explicit"].map((name) =>
    path.join(f.home, name),
  );
  const sockets = [];
  for (const root of roots) {
    const directory = path.join(root, `tmux-${process.getuid()}`);
    await fs.mkdir(directory, { recursive: true });
    const socket = path.join(directory, "default");
    sockets.push(socket);
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
  }
  const alias = path.join(f.home, "manual-alias");
  await fs.symlink(sockets[0], alias);
  const env = {
    TMUX_TMPDIR: roots[1],
    XDG_RUNTIME_DIR: roots[2],
    PASEO_TMUX_SOCKETS: JSON.stringify([sockets[3], alias]),
    TMUX: `${sockets[2]},123,0`,
  };
  // All roots are test-owned. No live user tmux socket is queried or changed.
  assert.deepEqual(await discoverSockets(env, roots[0]), sockets.sort());
});
