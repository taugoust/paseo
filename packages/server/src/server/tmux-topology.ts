import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import {
  TmuxTopologyBackend,
  HerdrTopologyBackend,
  terminalTopologyId,
  topologyPaneId,
  type TerminalTopologyBackend,
  topologyKinds,
  type TopologyKind,
  type TopologyPane,
} from "@taugoust/pi-terminal/topology";
import { presentationTerminalId } from "@taugoust/pi-terminal/presentation";
import {
  readManagedPanes,
  readLiveRuntimes,
  runtimeDirectory,
} from "./managed-terminal-records.js";
import { findExecutableWithoutProbing } from "../executable-resolution/executable-resolution.js";
import { isTopologyId } from "./terminal-topology-id.js";
export { isTopologyId } from "./terminal-topology-id.js";
import path from "node:path";
import { homedir } from "node:os";
import type {
  ProjectRegistry,
  WorkspaceRegistry,
  PersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { createPersistedWorkspaceRecord } from "./workspace-registry.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";

export async function topologyBackends(): Promise<TerminalTopologyBackend[]> {
  const resolve = async (name: string) =>
    (await findExecutableWithoutProbing(name, { cwd: process.cwd() })) ?? name;
  return [
    new TmuxTopologyBackend(
      "tmux",
      {
        utf8: true,
        maxBuffer: 16 * 1024 * 1024,
        timeoutMs: 10000,
        trimOutput: "end",
        newSessionScope: process.env.PASEO_TMUX_SYSTEMD_RUN,
      },
      { proxy: process.env.PASEO_TMUX_PANE_PROXY },
    ),
    new HerdrTopologyBackend({
      executable: await resolve(process.env.PASEO_HERDR_EXECUTABLE ?? "herdr"),
      hcExecutable: await resolve(process.env.PASEO_HC_EXECUTABLE ?? "hc"),
    }),
  ];
}
/** Placement IDs are opaque backend IDs. Field names predate other backends. */
export interface Placement {
  tmuxSocket: string;
  tmuxServerId: string;
  tmuxSessionId: string;
  tmuxWindowId: string;
  projectId: string;
  workspaceId: string;
}
export interface Session {
  id: string;
  name: string;
  cwd: string;
  infrastructure: boolean;
}
export interface Pane {
  sessionId: string;
  windowId: string;
  windowName: string;
  id: string;
  cwd: string;
  command: string;
  infrastructure: boolean;
  agent: boolean;
  agentId?: string;
  backgroundJob?: boolean;
  backgroundJobName?: string;
  managedLaunch?: boolean;
  dead?: boolean;
  observation: TopologyPane;
}
export interface Snapshot {
  backend: TopologyKind;
  socket: string;
  serverId: string;
  sessions: Session[];
  panes: Pane[];
}
interface PendingTrust {
  token: string;
  socket: string;
  source: NonNullable<PersistedWorkspaceRecord["untrustedSource"]>;
  title: string;
  workspaceId?: string;
  published?: boolean;
}
export interface AgentPane {
  socket: string;
  serverId: string;
  pane: string;
  agentId: string;
  workspaceId: string;
}
interface Options {
  projectRegistry: ProjectRegistry;
  workspaceRegistry: WorkspaceRegistry;
  terminalManager: TerminalManager;
  paseoHome: string;
  launchDirectory?: string;
  logger: { warn: (...args: unknown[]) => void };
  sockets?: () => Promise<string[]>;
  snapshot?: (socket: string) => Promise<Snapshot>;
  backends?: TerminalTopologyBackend[];
  proxy?: string;
  associateAgent?: (agentId: string, workspaceId: string) => Promise<void>;
  isBackgroundAgent?: (agentId: string) => Promise<boolean>;
  archiveAgent?: (agentId: string, workspaceId: string) => Promise<boolean | void>;
  /** Archives an agent through the lifecycle command, as a client archive does. */
  archiveAgentOwner: (agentId: string) => Promise<unknown>;
}
function topologyKindOf(id: string): string {
  return id.split("_")[1]!;
}
function paneKey(snapshot: Pick<Snapshot, "backend" | "socket" | "serverId">, pane: TopologyPane) {
  const { backend, socket, serverId } = snapshot;
  return topologyPaneId({ backend, socket, serverId, sessions: [], panes: [] }, pane);
}
function snapshotId(
  snapshot: Pick<Snapshot, "backend" | "socket" | "serverId">,
  kind: string,
  ...ids: string[]
): string {
  return terminalTopologyId(kind, snapshot.backend, snapshot.socket, snapshot.serverId, ...ids);
}
export interface PiProcessIdentity {
  startToken: string;
  state: string;
}
type ReadPiOwner = (pid: string) => Promise<PiProcessIdentity | undefined>;
export async function readPiProcessIdentity(pid: string): Promise<PiProcessIdentity | undefined> {
  let stat: string;
  try {
    stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error; // Permission/I/O failure is not proof that an owner exited.
  }
  const fields = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/);
  const boot = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (!fields[0] || !/^\d+$/.test(fields[19] ?? "") || !/^[a-f0-9-]+$/.test(boot))
    throw new Error("Invalid Pi process identity");
  return { startToken: `${boot}:${fields[19]}`, state: fields[0] };
}
// Share the shim's exclusive per-agent launch claim during automatic archive.
// Checking existence alone races with both launch start and claim release.
export async function claimAgentArchive(
  agentId: string,
  directory = path.join(homedir(), ".pi", "paseo-bridge", "launches"),
  readOwner: ReadPiOwner = readPiProcessIdentity,
): Promise<(() => Promise<void>) | undefined> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${createHash("sha256").update(agentId).digest("hex")}.json`);
  let handle;
  try {
    handle = await fs.open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw readError;
    }
    const claim = JSON.parse(text);
    if (
      claim.agentId !== agentId ||
      !Number.isSafeInteger(claim.pid) ||
      claim.pid <= 0 ||
      typeof claim.processStartToken !== "string" ||
      !/^[a-f0-9-]+:\d+$/.test(claim.processStartToken) ||
      typeof claim.nonce !== "string" ||
      !claim.nonce
    )
      throw new Error("Invalid Pi launch claim; refusing automatic archive", { cause: error });
    const owner = await readOwner(String(claim.pid));
    if (
      owner &&
      owner.startToken === claim.processStartToken &&
      !["Z", "X", "x"].includes(owner.state)
    )
      return undefined;
    // A dead claim still blocks new launchers. Leave it for explicit recovery.
    return async () => {};
  }
  const nonce = randomUUID();
  try {
    const owner = await readOwner(String(process.pid));
    if (!owner) throw new Error("Cannot identify archive guard owner");
    await handle.writeFile(
      JSON.stringify({ agentId, pid: process.pid, processStartToken: owner.startToken, nonce }),
    );
  } catch (error) {
    await handle.close();
    await fs.unlink(file);
    throw error;
  }
  await handle.close();
  return async () => {
    try {
      if (JSON.parse(await fs.readFile(file, "utf8")).nonce === nonce) await fs.unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
}
/** Infrastructure tags hide staging roots and panes. Ownership comes from private records. */
const infrastructureTags = ["@pi_infrastructure", "@paseo_infrastructure"];
const tagged = (tags: Record<string, string>) =>
  infrastructureTags.some((tag) => tags[tag] === "1");
export async function readSnapshot(
  socket: string,
  backend: TerminalTopologyBackend = new TmuxTopologyBackend(),
  readOwner: ReadPiOwner = readPiProcessIdentity,
): Promise<Snapshot> {
  const observed = await backend.snapshot(socket, { tags: infrastructureTags });
  const ids = observed.panes.map((pane) => topologyPaneId(observed, pane));
  const classes = await readManagedPanes(new Set(ids), readOwner);
  const panes = observed.panes.map((pane, index): Pane => {
    const record = classes.get(ids[index]!) ?? classes.get(`pid:${pane.processId}`);
    // A Pi without a bridge record yet stays protected from reuse as a plain shell.
    const agent = record
      ? record.jobName === undefined
      : /^(pi|pi-unsafe|pi-supervised)$/.test(pane.currentCommand);
    return {
      sessionId: pane.sessionId,
      windowId: pane.containerId,
      windowName: pane.containerName,
      id: pane.id,
      cwd: pane.cwd,
      command: pane.currentCommand,
      infrastructure: tagged(pane.tags),
      dead: pane.exited === true || (!!pane.hosted && pane.hosted.terminal.state !== "live"),
      observation: pane,
      agent,
      ...(record?.agentId ? { agentId: record.agentId } : {}),
      backgroundJob: record?.jobName !== undefined,
      managedLaunch: record?.managed === true,
      ...(record?.jobName ? { backgroundJobName: record.jobName } : {}),
    };
  });
  const sessions = observed.sessions.map((root) => ({
    id: root.id,
    name: root.name,
    cwd: root.cwd,
    infrastructure: tagged(root.tags),
  }));
  return {
    backend: observed.backend,
    socket: observed.socket,
    serverId: observed.serverId,
    sessions,
    panes,
  };
}
type ProjectedWindow = ReturnType<typeof projectSnapshot>["windows"][number];

export function projectSnapshot(snapshot: Snapshot) {
  const { socket, serverId } = snapshot;
  // The lowest root ID owns a container linked into several roots.
  const sessions = snapshot.sessions
    .filter((s) => !s.infrastructure)
    .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  const owners = new Map<string, string>();
  for (const session of sessions)
    for (const pane of snapshot.panes)
      if (pane.sessionId === session.id && !pane.infrastructure && !owners.has(pane.windowId))
        owners.set(pane.windowId, session.id);
  const windows = new Map<string, Placement & { name: string; cwd: string; panes: Pane[] }>();
  for (const pane of snapshot.panes) {
    if (pane.infrastructure || owners.get(pane.windowId) !== pane.sessionId) continue;
    let window = windows.get(pane.windowId);
    if (!window) {
      window = {
        tmuxSocket: socket,
        tmuxServerId: serverId,
        tmuxSessionId: pane.sessionId,
        tmuxWindowId: pane.windowId,
        projectId: snapshotId(snapshot, "prj", pane.sessionId),
        workspaceId: snapshotId(snapshot, "wks", pane.windowId),
        name: pane.windowName,
        cwd: pane.cwd,
        panes: [],
      };
      windows.set(pane.windowId, window);
    }
    if (!window.panes.some((p) => p.id === pane.id)) window.panes.push(pane);
  }
  return { sessions, windows: [...windows.values()] };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validPendingTrustSource(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.kind === "change_request" &&
    typeof value.forge === "string" &&
    typeof value.number === "number" &&
    Number.isInteger(value.number) &&
    value.number > 0 &&
    typeof value.headRepository === "string"
  );
}

function validPendingTrustEntry(
  value: unknown,
  tokens: Set<string>,
  workspaceIds: Set<string>,
): value is PendingTrust {
  if (!isRecord(value)) return false;
  const { token, socket, title, workspaceId, published, source } = value;
  if (
    typeof token !== "string" ||
    !/^paseo-trust-[a-f0-9-]{36}$/.test(token) ||
    tokens.has(token) ||
    typeof socket !== "string" ||
    !path.isAbsolute(socket) ||
    typeof title !== "string" ||
    (workspaceId !== undefined &&
      (typeof workspaceId !== "string" ||
        !new RegExp(`^wks_(${topologyKinds.join("|")})_[a-f0-9]{24}$`).test(workspaceId) ||
        workspaceIds.has(workspaceId))) ||
    (published !== undefined && (typeof published !== "boolean" || !workspaceId)) ||
    !validPendingTrustSource(source)
  )
    return false;
  tokens.add(token);
  if (typeof workspaceId === "string") workspaceIds.add(workspaceId);
  return true;
}

let active: TmuxTopology | undefined;
export function getTmuxTopology(): TmuxTopology | undefined {
  return active;
}
export class TmuxTopology {
  readonly placements = new Map<string, Placement>();
  private projects = new Map<string, { socket: string; serverId: string; sessionId: string }>();
  private paneTerminals = new Map<
    string,
    { socket: string; pane: string; terminalId: string; workspaceId: string }
  >();
  private paneAgents = new Map<string, AgentPane>();
  // Confirmed exact-owner retirements are close receipts, not live pane ownership.
  private retiredAgents = new Map<string, AgentPane>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private originalCreate: TerminalManager["createTerminal"];
  private readonly backends: TerminalTopologyBackend[];
  private readonly servers = new Map<string, TerminalTopologyBackend>();
  constructor(private options: Options) {
    this.originalCreate = options.terminalManager.createTerminal.bind(options.terminalManager);
    this.backends = options.backends ?? [new TmuxTopologyBackend()];
  }
  // Topology workspace IDs name their backend, so known placements identify a server's backend.
  private backendFor(socket: string): TerminalTopologyBackend {
    let backend = this.servers.get(socket);
    if (!backend) {
      const workspaceId =
        [...this.placements.values()].find((p) => p.tmuxSocket === socket)?.workspaceId ??
        [...this.paneAgents.values()].find((p) => p.socket === socket)?.workspaceId;
      backend = this.backends.find(
        (candidate) => workspaceId && topologyKindOf(workspaceId) === candidate.backend,
      );
      if (!backend) throw new Error("Unknown terminal server; refresh projects");
      this.servers.set(socket, backend);
    }
    return backend;
  }
  ownsId(id: string | null | undefined, kind: "prj" | "wks" = "wks"): id is string {
    return isTopologyId(id, kind);
  }
  // The `sockets` option replaces discovery with servers of the first backend.
  private async discoverSockets(): Promise<string[]> {
    const { sockets } = this.options;
    const found = sockets
      ? [[this.backends[0]!, await sockets()] as const]
      : await Promise.all(
          this.backends.map(async (backend) => [backend, await backend.discoverServers()] as const),
        );
    for (const [backend, servers] of found)
      for (const socket of servers) this.servers.set(socket, backend);
    return found.flatMap(([, servers]) => servers);
  }
  private async snapshot(socket: string): Promise<Snapshot> {
    if (this.options.snapshot) return this.options.snapshot(socket);
    return readSnapshot(socket, this.backendFor(socket));
  }
  // The bridge retires a runtime record when its Pi shuts down. Waits for each owner's.
  private async ownersRetired(owners: Set<string>): Promise<void> {
    const directory = runtimeDirectory();
    const events = fs.watch(directory, { signal: AbortSignal.timeout(30_000) });
    const retired = async () =>
      !(await readLiveRuntimes(readPiProcessIdentity)).some((record) =>
        owners.has(String(record.agentId)),
      );
    try {
      if (await retired()) return;
      for await (const _ of events) if (await retired()) return;
    } catch (error) {
      if ((error as Error).name !== "AbortError") throw error;
    }
    throw new Error("Pi owners did not shut down; nothing was closed");
  }
  // A closed or moved viewer can leave its Pi running. Its owner keeps the agent.
  private async liveRuntime(agentId: string) {
    return (await readLiveRuntimes(readPiProcessIdentity)).find(
      (record) => record.agentId === agentId,
    );
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => {});
    return next;
  }
  async start() {
    try {
      const saved = JSON.parse(
        await fs.readFile(path.join(this.options.paseoHome, "tmux-topology.json"), "utf8"),
      );
      if (saved.version !== 1 || !Array.isArray(saved.placements))
        throw new Error("Invalid tmux topology index");
      for (const p of saved.placements as Placement[]) {
        this.placements.set(p.workspaceId, p);
        this.projects.set(p.projectId, {
          socket: p.tmuxSocket,
          serverId: p.tmuxServerId,
          sessionId: p.tmuxSessionId,
        });
      }
      for (const [id, record] of saved.terminals ?? []) this.paneTerminals.set(id, record);
      for (const [id, record] of saved.agents ?? []) this.paneAgents.set(id, record);
      for (const [id, record] of saved.retiredAgents ?? []) this.retiredAgents.set(id, record);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    await this.reconcile();
    this.options.terminalManager.createTerminal = (input) => {
      if (this.placements.has(input.workspaceId)) return this.createTerminal(input);
      return this.originalCreate(input);
    };
    this.timer = setInterval(() => {
      void this.reconcile().catch((err) =>
        this.options.logger.warn({ err }, "tmux topology reconciliation failed"),
      );
    }, 2000);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.options.terminalManager.createTerminal = this.originalCreate;
  }
  reconcile() {
    return this.serial(async () => {
      const sockets = new Set([
        ...(await this.readPendingTrust()).map((entry) => entry.socket),
        ...(await this.discoverSockets()),
        ...[...this.projects.values()].map((p) => p.socket),
        ...[...this.paneAgents.values()].map((p) => p.socket),
      ]);
      for (const socket of sockets) {
        // Generic timeout/permission failures are not proof of death. Only an absent
        // socket or tmux's explicit connection-refused/no-server reply retires it.
        let snapshot: Snapshot;
        let backend: TerminalTopologyBackend;
        try {
          backend = this.backendFor(socket);
        } catch (err) {
          this.options.logger.warn({ err, socket }, "terminal server backend unknown");
          continue;
        }
        try {
          snapshot = await this.snapshot(socket);
        } catch (err) {
          if (backend.isMissingServerError(err, socket)) {
            snapshot = {
              backend: backend.backend,
              socket,
              serverId: "absent",
              sessions: [],
              panes: [],
            };
          } else {
            this.options.logger.warn({ err, socket }, "tmux socket import failed");
            continue;
          }
        }
        // A storage/provider callback failure is not a socket failure or deletion proof.
        try {
          await this.applySnapshot(snapshot);
        } catch (err) {
          this.options.logger.warn({ err, socket }, "tmux projection update failed");
        }
      }
      await this.persist();
    });
  }
  // Read on every publication: malformed/unreadable state must never downgrade a
  // retry to an ordinary, implicitly trusted tmux import.
  private async readPendingTrust(): Promise<PendingTrust[]> {
    let text: string;
    try {
      text = await fs.readFile(
        path.join(this.options.paseoHome, "tmux-pending-trust.json"),
        "utf8",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const saved = JSON.parse(text);
    if (saved.version !== 1 || !Array.isArray(saved.pending))
      throw new Error("Invalid pending tmux trust journal");
    const tokens = new Set<string>();
    const workspaceIds = new Set<string>();
    for (const entry of saved.pending) {
      if (!validPendingTrustEntry(entry, tokens, workspaceIds))
        throw new Error("Invalid pending tmux trust journal");
    }
    return saved.pending as PendingTrust[];
  }
  private async writePendingTrust(pending: PendingTrust[]) {
    const directory = this.options.paseoHome;
    const file = path.join(directory, "tmux-pending-trust.json");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ version: 1, pending }));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, file);
      const dir = await fs.open(directory, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  private async validateAndBindPendingTrust(snapshot: Snapshot): Promise<PendingTrust[]> {
    const pending = await this.readPendingTrust();
    for (const pane of snapshot.panes) {
      if (
        pane.windowName.startsWith("paseo-trust-") &&
        !pending.some(
          (entry) =>
            entry.socket === snapshot.socket &&
            (entry.token === pane.windowName ||
              entry.workspaceId === snapshotId(snapshot, "wks", pane.windowId)),
        )
      )
        throw new Error("Orphaned tmux trust marker; projection blocked");
    }
    // -n installs this unpredictable marker as part of allocation itself; no follow-up
    // set-option can safely close that allocation/tagging crash gap.
    for (const entry of pending.filter(
      (pendingEntry) => pendingEntry.socket === snapshot.socket && !pendingEntry.workspaceId,
    )) {
      const matches = new Set(
        snapshot.panes
          .filter((pane) => pane.windowName === entry.token)
          .map((pane) => pane.windowId),
      );
      if (matches.size !== 1)
        throw new Error("Unresolved pending tmux trust allocation; projection blocked");
      entry.workspaceId = snapshotId(snapshot, "wks", [...matches][0]!);
      await this.writePendingTrust(pending);
    }
    return pending;
  }

  private projectIdForSession(snapshot: Snapshot, sessionId: string): string {
    for (const [projectId, project] of this.projects) {
      if (
        project.socket === snapshot.socket &&
        project.serverId === snapshot.serverId &&
        project.sessionId === sessionId
      )
        return projectId;
    }
    return snapshotId(snapshot, "prj", sessionId);
  }

  private async projectSessions(
    snapshot: Snapshot,
    sessions: Session[],
    now: string,
  ): Promise<void> {
    const { projectRegistry } = this.options;
    for (const session of sessions) {
      const projectId = this.projectIdForSession(snapshot, session.id);
      this.projects.set(projectId, {
        socket: snapshot.socket,
        serverId: snapshot.serverId,
        sessionId: session.id,
      });
      if (!this.ownsId(projectId, "prj")) continue;
      const old = await projectRegistry.get(projectId);
      if (!old || old.displayName !== session.name || old.archivedAt)
        await projectRegistry.upsert({
          projectId,
          rootPath: old?.rootPath ?? session.cwd,
          kind: "non_git",
          displayName: session.name,
          projectKey: null,
          customName: null,
          customIconRevision: old?.customIconRevision ?? null,
          createdAt: old?.createdAt ?? now,
          updatedAt: now,
          archivedAt: null,
        });
    }
  }

  private async projectWindows(
    snapshot: Snapshot,
    windows: ProjectedWindow[],
    pending: PendingTrust[],
    created:
      | { windowId: string; untrustedSource?: PersistedWorkspaceRecord["untrustedSource"] }
      | undefined,
    now: string,
  ): Promise<Set<string>> {
    const seen = new Set<string>();
    for (const window of windows)
      await this.projectWindow(snapshot, window, pending, created, now, seen);
    return seen;
  }

  private async projectWindow(
    snapshot: Snapshot,
    window: ProjectedWindow,
    pending: PendingTrust[],
    created:
      | { windowId: string; untrustedSource?: PersistedWorkspaceRecord["untrustedSource"] }
      | undefined,
    now: string,
    seen: Set<string>,
  ): Promise<void> {
    const { workspaceRegistry } = this.options;
    const { panes, name, cwd, ...placement } = window;
    this.placements.set(window.workspaceId, placement);
    const old = await workspaceRegistry.get(window.workspaceId);
    const managed = await Promise.all(
      panes.map(async (pane) => {
        if (pane.managedLaunch) return true;
        if (pane.agent && pane.agentId && this.options.isBackgroundAgent)
          return this.options.isBackgroundAgent(pane.agentId);
        return false;
      }),
    );
    const background =
      panes.length > 0 &&
      panes.every((pane, index) => managed[index] || (!pane.agent && pane.backgroundJob === true));
    // Publish fork-PR trust metadata with the first record, before automation observers run.
    const trust = pending.find((entry) => entry.workspaceId === window.workspaceId);
    const projectWorkspace = (current: PersistedWorkspaceRecord | null) => {
      let untrustedSource = current?.untrustedSource;
      if (trust && !current) untrustedSource = trust.source;
      else if (created?.windowId === window.tmuxWindowId)
        untrustedSource = created.untrustedSource ?? current?.untrustedSource;
      return createPersistedWorkspaceRecord({
        ...current,
        background,
        ...(untrustedSource ? { untrustedSource } : {}),
        workspaceId: window.workspaceId,
        projectId: window.projectId,
        cwd: current?.cwd ?? cwd,
        kind: "directory",
        displayName: name,
        title: current?.title ?? null,
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
        archivedAt: null,
      });
    };
    const projected = projectWorkspace(old);
    if (!old) await workspaceRegistry.upsert(projected);
    else if (
      old.displayName !== name ||
      old.projectId !== window.projectId ||
      old.archivedAt ||
      background !== old.background ||
      projected.untrustedSource !== old.untrustedSource
    )
      // The registry mutation queue ensures a title or trust approval written during
      // background classification wins over this projection.
      await workspaceRegistry.update(window.workspaceId, (current) => projectWorkspace(current));
    if (trust && !trust.published) {
      if (!(await workspaceRegistry.get(window.workspaceId)))
        throw new Error("Pending tmux trust was not published");
      await this.backendFor(snapshot.socket).setTitle(
        snapshot.socket,
        { kind: "container", id: window.tmuxWindowId },
        trust.title,
      );
      trust.published = true;
      await this.writePendingTrust(pending);
    }
    // Keep bound evidence for the live window so a lost registry entry cannot bypass the gate.
    await this.projectWindowPanes(snapshot, window, old?.cwd ?? cwd, seen);
  }

  private async projectWindowPanes(
    snapshot: Snapshot,
    window: ProjectedWindow,
    cwd: string,
    seen: Set<string>,
  ): Promise<void> {
    const { terminalManager } = this.options;
    const { panes } = window;
    const placement: Placement = {
      tmuxSocket: window.tmuxSocket,
      tmuxServerId: window.tmuxServerId,
      tmuxSessionId: window.tmuxSessionId,
      tmuxWindowId: window.tmuxWindowId,
      projectId: window.projectId,
      workspaceId: window.workspaceId,
    };
    for (const pane of panes) {
      const key = paneKey(snapshot, pane.observation);
      seen.add(key);
      const existing = this.paneTerminals.get(key);
      if (pane.agent && pane.agentId) {
        await this.options.associateAgent?.(pane.agentId, window.workspaceId);
        const agentKey = snapshotId(snapshot, "agt", pane.id, pane.agentId);
        this.retiredAgents.delete(pane.agentId);
        this.paneAgents.set(agentKey, {
          socket: snapshot.socket,
          serverId: snapshot.serverId,
          pane: pane.id,
          agentId: pane.agentId,
          workspaceId: window.workspaceId,
        });
      } else if (!pane.agent && pane.dead) {
        // Each pane bridge is its own tmux control client. Dead panes pile up
        // as workers finish, so bridging them can overload the tmux server.
        if (terminalManager.getTerminal(key)) terminalManager.killTerminal(key);
        this.paneTerminals.delete(key);
        continue;
      }
      if (existing && existing.workspaceId !== window.workspaceId) {
        terminalManager.killTerminal(existing.terminalId);
        this.paneTerminals.delete(key);
      }
      const displayName = pane.backgroundJob
        ? (pane.backgroundJobName ?? "Background job")
        : pane.id;
      if (existing && pane.backgroundJob) terminalManager.setTerminalTitle?.(key, displayName);
      if (!terminalManager.getTerminal(key))
        await this.attachPane(placement, pane.observation, key, cwd, displayName);
      this.paneTerminals.set(key, {
        socket: snapshot.socket,
        pane: pane.id,
        terminalId: key,
        workspaceId: window.workspaceId,
      });
    }
  }

  // A viewer is disposable; only the exact live private owner retains its source route.
  private async livePaneRuntimes() {
    const live = new Map<string, Awaited<ReturnType<typeof readLiveRuntimes>>[number]>();
    for (const runtime of await readLiveRuntimes(readPiProcessIdentity)) {
      const id = runtime.presentation && presentationTerminalId(runtime.presentation);
      const terminal = id && this.paneTerminals.get(id);
      if (
        terminal &&
        [...this.paneAgents.values()].some(
          (agent) =>
            agent.agentId === runtime.agentId &&
            agent.socket === terminal.socket &&
            agent.pane === terminal.pane &&
            agent.workspaceId === terminal.workspaceId,
        )
      )
        live.set(id!, runtime);
    }
    return live;
  }

  retainedTerminals() {
    return this.serial(async () => {
      const terminals = [];
      for (const id of (await this.livePaneRuntimes()).keys()) {
        const record = this.paneTerminals.get(id)!;
        if (this.options.terminalManager.getTerminal(id)) continue;
        const workspace = await this.options.workspaceRegistry.get(record.workspaceId);
        if (workspace)
          terminals.push({
            id,
            name: record.pane,
            cwd: workspace.cwd,
            workspaceId: record.workspaceId,
          });
      }
      return terminals;
    });
  }

  openTerminal(id: string) {
    return this.serial(async () => {
      if (this.options.terminalManager.getTerminal(id)) return;
      const runtime = (await this.livePaneRuntimes()).get(id);
      if (!runtime?.presentation) return;
      const record = this.paneTerminals.get(id)!;
      const workspace = await this.options.workspaceRegistry.get(record.workspaceId);
      if (!workspace) throw new Error("Live terminal workspace is unavailable");
      const attachment = await this.backendFor(record.socket).attachPresentation(
        runtime.presentation,
        {
          title: record.pane,
          proxy: this.options.proxy,
        },
      );
      if (!attachment) throw new Error("Live terminal source is unavailable");
      await this.originalCreate({
        id,
        cwd: workspace.cwd,
        workspaceId: record.workspaceId,
        name: record.pane,
        ...attachment,
      });
    });
  }

  private cleanupPaneTerminals(
    snapshot: Snapshot,
    seen: Set<string>,
    live: ReadonlySet<string>,
  ): void {
    const { terminalManager } = this.options;
    for (const [key, record] of this.paneTerminals) {
      if (record.socket !== snapshot.socket || seen.has(key) || live.has(key)) continue;
      terminalManager.killTerminal(record.terminalId);
      this.paneTerminals.delete(key);
    }
  }

  private async cleanupPaneAgents(snapshot: Snapshot): Promise<void> {
    const infrastructureSessions = new Set(
      snapshot.sessions.filter((session) => session.infrastructure).map((session) => session.id),
    );
    const protectedPanes = new Set(
      snapshot.panes
        .filter(
          (pane) => pane.agent || pane.infrastructure || infrastructureSessions.has(pane.sessionId),
        )
        .map((pane) => pane.id),
    );
    const presentAgents = new Set(
      snapshot.panes
        .filter((pane) => pane.agent)
        .map((pane) => pane.agentId)
        .filter(Boolean),
    );
    for (const [key, record] of this.paneAgents)
      if (await this.reconcilePaneAgent(record, snapshot, protectedPanes, presentAgents))
        this.paneAgents.delete(key);
  }

  private async reconcilePaneAgent(
    record: AgentPane,
    snapshot: Snapshot,
    protectedPanes: Set<string>,
    presentAgents: Set<string | undefined>,
  ): Promise<boolean> {
    if (record.socket !== snapshot.socket || record.serverId !== snapshot.serverId) return false;
    if (protectedPanes.has(record.pane)) {
      return this.retireSuperseded(record, snapshot);
    }
    if (
      !presentAgents.has(record.agentId) &&
      !(await this.archiveMissingPaneAgent(record, snapshot))
    )
      return false;
    return true;
  }

  // A missing-pane archive is still guarded by the launch claim and a fresh ownership check.
  private async archiveMissingPaneAgent(
    record: AgentPane,
    snapshot: Snapshot,
    requireConfirmation = false,
  ): Promise<boolean> {
    if (!this.options.archiveAgent || (await this.liveRuntime(record.agentId))) return false;
    const release = await claimAgentArchive(record.agentId, this.options.launchDirectory);
    if (!release) return false;
    try {
      const fresh = await this.snapshot(snapshot.socket);
      if (
        fresh.serverId !== record.serverId ||
        fresh.panes.some(
          (pane) =>
            (pane.agent && pane.agentId === record.agentId) ||
            (pane.id === record.pane &&
              (pane.agent ||
                pane.infrastructure ||
                fresh.sessions.some(
                  (session) => session.id === pane.sessionId && session.infrastructure,
                ))),
        )
      )
        return false;
      // Automatic cleanup retains its legacy void contract; explicit close needs confirmation.
      const archived = await this.options.archiveAgent(record.agentId, record.workspaceId);
      if (archived === true) this.retiredAgents.set(record.agentId, record);
      return requireConfirmation ? archived === true : archived !== false;
    } finally {
      await release();
    }
  }

  private async pruneRegistries(
    snapshot: Snapshot,
    sessions: Session[],
    windows: ProjectedWindow[],
    now: string,
    live: ReadonlySet<string>,
  ): Promise<void> {
    const { projectRegistry, workspaceRegistry } = this.options;
    const retained = [...live].map((id) => this.paneTerminals.get(id)!);
    const workspaceIds = new Set([
      ...windows.map((window) => window.workspaceId),
      ...retained.map((terminal) => terminal.workspaceId),
    ]);
    for (const [id, placement] of this.placements) {
      if (placement.tmuxSocket !== snapshot.socket || workspaceIds.has(id)) continue;
      await workspaceRegistry.archive(id, now);
      this.placements.delete(id);
    }
    const projectIds = new Set([
      ...sessions.map((session) => this.projectIdForSession(snapshot, session.id)),
      ...retained.map((terminal) => this.placements.get(terminal.workspaceId)!.projectId),
    ]);
    for (const [id, project] of this.projects) {
      if (project.socket !== snapshot.socket || projectIds.has(id)) continue;
      if (this.ownsId(id, "prj")) await projectRegistry.archive(id, now);
      this.projects.delete(id);
    }
  }

  private async prunePendingTrust(snapshot: Snapshot, pending: PendingTrust[]): Promise<void> {
    const rawIds = new Set(
      snapshot.panes.map((pane) => snapshotId(snapshot, "wks", pane.windowId)),
    );
    const retained = pending.filter(
      (entry) =>
        entry.socket !== snapshot.socket || !entry.workspaceId || rawIds.has(entry.workspaceId),
    );
    if (retained.length !== pending.length) await this.writePendingTrust(retained);
  }

  async applySnapshot(
    snapshot: Snapshot,
    created?: { windowId: string; untrustedSource?: PersistedWorkspaceRecord["untrustedSource"] },
  ) {
    const backend = this.backends.find((candidate) => candidate.backend === snapshot.backend);
    if (!backend) throw new Error("Unknown terminal backend");
    this.servers.set(snapshot.socket, backend);
    const pending = await this.validateAndBindPendingTrust(snapshot);
    const { sessions, windows: projectedWindows } = projectSnapshot(snapshot);
    for (const window of projectedWindows)
      window.projectId = this.projectIdForSession(snapshot, window.tmuxSessionId);
    const windows = projectedWindows;
    const now = new Date().toISOString();
    await this.projectSessions(snapshot, sessions, now);
    const seen = await this.projectWindows(snapshot, windows, pending, created, now);
    const live = new Set((await this.livePaneRuntimes()).keys());
    this.cleanupPaneTerminals(snapshot, seen, live);
    await this.cleanupPaneAgents(snapshot);
    await this.pruneRegistries(snapshot, sessions, windows, now, live);
    await this.prunePendingTrust(snapshot, pending);
  }
  // Require one known different owner in the original workspace, not merely a
  // Pi-looking command or a reused pane number. Linked-window rows are deduped.
  private successor(record: AgentPane, snapshot: Snapshot): string | undefined {
    if (
      snapshot.socket !== record.socket ||
      snapshot.serverId !== record.serverId ||
      snapshot.panes.some((p) => p.agentId === record.agentId)
    )
      return;
    const rows = snapshot.panes.filter((p) => p.id === record.pane);
    if (
      !rows.length ||
      rows.some(
        (p) =>
          !p.agent ||
          !p.agentId ||
          p.agentId === record.agentId ||
          p.infrastructure ||
          !snapshot.sessions.some((s) => s.id === p.sessionId && !s.infrastructure) ||
          snapshotId(snapshot, "wks", p.windowId) !== record.workspaceId,
      )
    )
      return;
    const owners = new Set(rows.map((p) => p.agentId));
    if (owners.size === 1) return rows[0]!.agentId;
  }
  private async retireSuperseded(
    record: AgentPane,
    snapshot: Snapshot,
    alreadyArchived = false,
  ): Promise<boolean> {
    const successor = this.successor(record, snapshot);
    if (
      !successor ||
      !this.options.archiveAgent ||
      [...this.paneAgents.values()].filter((p) => p.agentId === record.agentId).length > 1
    )
      return false;
    const release = await claimAgentArchive(record.agentId, this.options.launchDirectory);
    if (!release) return false;
    try {
      // Also inspect other known/discovered servers: the old owner may have
      // moved. Inspection failures are uncertainty, never absence evidence.
      const sockets = new Set([
        ...(await this.discoverSockets()),
        ...[...this.projects.values()].map((p) => p.socket),
        ...[...this.paneAgents.values()].map((p) => p.socket),
      ]);
      sockets.delete(record.socket);
      for (const socket of sockets) {
        const other = await this.snapshot(socket);
        if (other.socket !== socket || other.panes.some((p) => p.agentId === record.agentId))
          return false;
      }
      const fresh = await this.snapshot(record.socket);
      if (this.successor(record, fresh) !== successor) return false;
      // A fulfilled legacy/NOOP callback is not authoritative archive proof.
      // Missing-pane cleanup retains its legacy callback contract; successor
      // retirement requires confirmation, including persisted receipt retries.
      if ((await this.options.archiveAgent(record.agentId, record.workspaceId)) !== true) {
        throw new Error(
          "Superseded Pi owner archive was not confirmed; refusing provider cancellation",
        );
      }
      if (!alreadyArchived) this.retiredAgents.set(record.agentId, record);
      return true;
    } finally {
      await release();
    }
  }
  private attachPane(p: Placement, pane: TopologyPane, id: string, cwd: string, name: string) {
    const attachment = this.backendFor(p.tmuxSocket).attach(p.tmuxSocket, pane, {
      title: name,
      proxy: this.options.proxy,
    });
    return this.originalCreate({ id, cwd, workspaceId: p.workspaceId, name, ...attachment });
  }
  private async allocateWorkspaceWindow(
    project: { socket: string; serverId: string; sessionId: string } | undefined,
    socket: string,
    cwd: string,
    windowTitle: string | undefined,
  ): Promise<{
    project: { socket: string; serverId: string; sessionId: string };
    windowId: string;
  }> {
    if (project) {
      const pane = await this.backendFor(project.socket).createContainer(
        project.socket,
        project.sessionId,
        {
          cwd,
          name: windowTitle,
          observeProcess: false,
          observePlacement: true,
        },
      );
      return { project, windowId: pane.containerId! };
    }
    await fs.mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
    const pane = await this.backendFor(socket).createContainer(socket, undefined, {
      newRoot: true,
      cwd,
      name: windowTitle,
      observeProcess: false,
      observePlacement: true,
    });
    const { rootId: sessionId, containerId: windowId } = pane;
    const snapshot = await this.snapshot(socket);
    project = { socket: snapshot.socket, serverId: snapshot.serverId, sessionId: sessionId! };
    return { project, windowId: windowId! };
  }

  private async requireRegisteredProject(projectId: string): Promise<void> {
    const project = await this.options.projectRegistry.get(projectId);
    if (!project) throw new Error("Unknown tmux session project; refresh projects");
    if (project.archivedAt) throw new Error(`Archived project: ${projectId}`);
  }

  private async resolveProjectBinding(projectId: string | undefined): Promise<{
    placement?: { socket: string; serverId: string; sessionId: string };
    bindProjectId?: string;
  }> {
    if (!projectId) return {};
    const placement = this.projects.get(projectId);
    if (placement) {
      await this.requireRegisteredProject(projectId);
      return { placement };
    }
    if (this.ownsId(projectId, "prj"))
      throw new Error("Unknown tmux session project; refresh projects");
    await this.requireRegisteredProject(projectId);
    return { bindProjectId: projectId };
  }

  async createWorkspace(
    projectId: string | undefined,
    cwd: string,
    title?: string,
    untrustedSource?: PersistedWorkspaceRecord["untrustedSource"],
  ) {
    return this.serial(async () => {
      const { placement: initialPlacement, bindProjectId } =
        await this.resolveProjectBinding(projectId);
      let p = initialPlacement;
      let id: string;
      // New roots go to the backend hosting the daemon, else the first configured one.
      const backend = p
        ? this.backendFor(p.socket)
        : (this.backends.find((candidate) => candidate.hostPane(process.env)) ?? this.backends[0]!);
      const socket =
        p?.socket ??
        backend.defaultServer(
          process.env,
          await (this.options.sockets?.() ?? backend.discoverServers()),
        );
      this.servers.set(socket, backend);
      if (p) await this.verify(p.socket, p.serverId);
      await fs.mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
      const canonicalSocket = await fs
        .realpath(socket)
        .catch(async () =>
          path.join(await fs.realpath(path.dirname(socket)), path.basename(socket)),
        );
      const pending = await this.readPendingTrust();
      if (pending.some((entry) => entry.socket === canonicalSocket && !entry.workspaceId))
        throw new Error("Unresolved pending tmux trust allocation; creation blocked");
      const marker = untrustedSource ? `paseo-trust-${randomUUID()}` : undefined;
      if (marker) {
        pending.push({
          token: marker,
          socket: canonicalSocket,
          source: untrustedSource!,
          title: title ?? path.basename(cwd),
        });
        await this.writePendingTrust(pending); // Must complete before any tmux allocation.
      }
      const allocated = await this.allocateWorkspaceWindow(p, socket, cwd, marker ?? title);
      p = allocated.project;
      if (bindProjectId) this.projects.set(bindProjectId, p);
      id = allocated.windowId;
      // Keep the initial shell: it is a real user pane, not an idle placeholder/log viewer.
      await this.applySnapshot(await this.snapshot(p.socket), {
        windowId: id,
        untrustedSource,
      });
      await this.persist();
      const workspace = await this.options.workspaceRegistry.get(
        snapshotId({ backend: backend.backend, socket: p.socket, serverId: p.serverId }, "wks", id),
      );
      if (!workspace) throw new Error("Created tmux window was not projected");
      return workspace;
    });
  }
  private async verify(socket: string, serverId: string) {
    const snapshot = await this.snapshot(socket);
    if (snapshot.serverId !== serverId)
      throw new Error("Stale tmux server placement; refresh projects");
    return snapshot;
  }
  // Explicit closes are tmux operations, not recursive Paseo agent archival.
  // Reproject afterwards so linked windows surviving a session close move to
  // their remaining session rather than being archived/killed individually.
  private async reconcileClosed(before: Snapshot) {
    let after: Snapshot;
    try {
      after = await this.verify(before.socket, before.serverId);
    } catch (error) {
      // Only verified death of the old server permits an empty snapshot. A
      // socket error alone must not retire unrelated live panes.
      if (!(await this.backendFor(before.socket).serverConfirmedGone(before.serverId))) throw error;
      after = { ...before, sessions: [], panes: [] };
    }
    await this.applySnapshot(after);
    await this.persist();
  }
  // Explicit archive may discard an unmapped record, but cannot infer a pane to close.
  // A surviving workspace can still contain unrelated live panes.
  // Keep this separate from closeAgent and automatic missing-pane reconciliation.
  archiveUnmappedAgent(agentId: string, workspaceId?: string): Promise<boolean> {
    return this.serial(async () => {
      if (
        !this.ownsId(workspaceId) ||
        this.retiredAgents.has(agentId) ||
        [...this.paneAgents.values()].some((record) => record.agentId === agentId)
      )
        return false;
      const placement = this.placements.get(workspaceId);
      if (placement) {
        let snapshot: Snapshot;
        try {
          snapshot = await this.snapshot(placement.tmuxSocket);
        } catch (error) {
          if (
            this.backendFor(placement.tmuxSocket).isMissingServerError(error, placement.tmuxSocket)
          )
            return false;
          throw error;
        }
        if (snapshot.panes.some((pane) => pane.agentId === agentId)) return false;
      }
      const archiveAgent = this.options.archiveAgent;
      if (!archiveAgent) throw new Error("Tmux archive was not confirmed.");
      const release = await claimAgentArchive(agentId, this.options.launchDirectory);
      if (!release) throw new Error("Tmux archive was not confirmed.");
      try {
        if ((await archiveAgent(agentId, workspaceId)) !== true)
          throw new Error("Tmux archive was not confirmed.");
        return true;
      } finally {
        await release();
      }
    });
  }
  // Non-destructive probe for lifecycle handlers BEFORE provider cancellation.
  // Unknown/missing/history/general stale placements are not ghost evidence.
  // Unlike closeAgent this method can never execute a pane command.
  retireSupersededAgent(agentId: string, workspaceId?: string): Promise<boolean> {
    return this.serial(async () => {
      const candidates = [...this.paneAgents.values()].filter((p) => p.agentId === agentId);
      let record: AgentPane | undefined;
      if (candidates.length === 1) record = candidates[0];
      else if (candidates.length === 0) record = this.retiredAgents.get(agentId);
      if (!record || (workspaceId && workspaceId !== record.workspaceId)) return false;
      let snapshot: Snapshot;
      try {
        snapshot = await this.snapshot(record.socket);
      } catch (error) {
        if (
          this.backendFor(record.socket).isMissingServerError(error, record.socket) &&
          (await this.backendFor(record.socket).serverConfirmedGone(record.serverId))
        )
          return false;
        throw error;
      }
      if (
        snapshot.serverId !== record.serverId &&
        !(await this.backendFor(record.socket).serverConfirmedGone(record.serverId))
      ) {
        throw new Error("Stale tmux server placement. Refresh projects.");
      }
      if (this.successor(record, snapshot) && !this.options.archiveAgent) {
        throw new Error(
          "Superseded Pi owner archive callback unavailable; refusing provider cancellation",
        );
      }
      if (!(await this.retireSuperseded(record, snapshot, candidates.length === 0))) return false;
      for (const [key, value] of this.paneAgents) if (value === record) this.paneAgents.delete(key);
      await this.persist();
      return true;
    });
  }
  private async retireMissingAgentPane(
    workspaceId: string | undefined,
    historyOnly: boolean,
    candidates: AgentPane[],
    receipt: AgentPane | undefined,
    snapshot: Snapshot,
  ): Promise<boolean> {
    if (candidates.length === 0 && !receipt && historyOnly) return false;
    let record: AgentPane | undefined;
    if (candidates.length === 1) record = candidates[0];
    else if (candidates.length === 0) record = receipt;
    if (
      !record ||
      (workspaceId && workspaceId !== record.workspaceId) ||
      !(
        (await this.retireSuperseded(record, snapshot, candidates.length === 0)) ||
        (await this.archiveMissingPaneAgent(record, snapshot, true))
      )
    )
      return false;
    for (const [key, value] of this.paneAgents) if (value === record) this.paneAgents.delete(key);
    await this.persist();
    return true;
  }

  private collectAgentCloseServers(
    candidates: AgentPane[],
    receipt: AgentPane | undefined,
    placement: Placement | undefined,
  ): Map<string, Pick<Snapshot, "socket" | "serverId">> {
    const servers = new Map<string, Pick<Snapshot, "socket" | "serverId">>();
    const records = receipt ? [...candidates, receipt] : candidates;
    for (const record of records) {
      const key = JSON.stringify([record.socket, record.serverId]);
      servers.set(key, { socket: record.socket, serverId: record.serverId });
    }
    if (placement) {
      const key = JSON.stringify([placement.tmuxSocket, placement.tmuxServerId]);
      servers.set(key, { socket: placement.tmuxSocket, serverId: placement.tmuxServerId });
    }
    return servers;
  }

  private async archiveAgentFromExitedServer(
    agentId: string,
    server: Pick<Snapshot, "socket" | "serverId">,
    workspaceId: string | undefined,
  ): Promise<boolean> {
    const archiveAgent = this.options.archiveAgent;
    if (!workspaceId || !archiveAgent) throw new Error("Tmux archive was not confirmed.");
    const release = await claimAgentArchive(agentId, this.options.launchDirectory);
    if (!release) throw new Error("Tmux archive was not confirmed.");
    try {
      if ((await archiveAgent(agentId, workspaceId)) !== true)
        throw new Error("Tmux archive was not confirmed.");
      await this.retireAgentFromExitedServer(agentId, server, workspaceId);
      return true;
    } finally {
      await release();
    }
  }
  private async retireAgentFromExitedServer(
    agentId: string,
    server: Pick<Snapshot, "socket" | "serverId">,
    workspaceId: string,
  ): Promise<void> {
    for (const [key, record] of this.paneAgents) {
      if (
        record.agentId === agentId &&
        record.socket === server.socket &&
        record.serverId === server.serverId
      ) {
        this.paneAgents.delete(key);
      }
    }
    const receipt = this.retiredAgents.get(agentId);
    if (receipt?.socket === server.socket && receipt.serverId === server.serverId)
      this.retiredAgents.delete(agentId);
    const placement = this.placements.get(workspaceId);
    if (placement?.tmuxSocket === server.socket && placement.tmuxServerId === server.serverId) {
      await this.options.workspaceRegistry.archive(workspaceId, new Date().toISOString());
      this.placements.delete(workspaceId);
    }
    await this.persist();
  }

  // true means handled (pane closed OR proven ghost metadata retired). Callers
  // must not then cancel/archive recursively through a dead provider session.
  closeAgent(agentId: string, workspaceId?: string, historyOnly = false): Promise<boolean> {
    return this.serial(async () => {
      const candidates = [...this.paneAgents.values()].filter((p) => p.agentId === agentId);
      const receipt = this.retiredAgents.get(agentId);
      const placement = workspaceId ? this.placements.get(workspaceId) : undefined;
      const servers = this.collectAgentCloseServers(candidates, receipt, placement);
      if (!servers.size) {
        // A history copy can retain a tmux workspace id without owning a pane.
        // Only that history-only record may fall through to archive; unknown
        // real tmux workspaces remain fail-closed and request a refresh.
        if (this.ownsId(workspaceId) && !historyOnly) {
          throw new Error("Unknown tmux workspace; refresh before closing the Pi tab");
        }
        return false;
      }
      if (servers.size !== 1)
        throw new Error("Ambiguous tmux agent placement; refresh before closing the Pi tab");
      return this.closeAgentOnServer(
        agentId,
        workspaceId,
        historyOnly,
        candidates,
        receipt,
        [...servers.values()][0]!,
      );
    });
  }
  private async closeAgentOnServer(
    agentId: string,
    workspaceId: string | undefined,
    historyOnly: boolean,
    candidates: AgentPane[],
    receipt: AgentPane | undefined,
    server: Pick<Snapshot, "socket" | "serverId">,
  ): Promise<boolean> {
    let snapshot: Snapshot;
    try {
      snapshot = await this.snapshot(server.socket);
    } catch (error) {
      if (!this.backendFor(server.socket).isMissingServerError(error, server.socket)) throw error;
      return this.archiveAgentAfterServerExit(agentId, server, workspaceId, candidates, receipt);
    }
    if (snapshot.serverId !== server.serverId)
      return this.archiveAgentAfterServerExit(agentId, server, workspaceId, candidates, receipt);
    return this.closeAgentInSnapshot(
      agentId,
      workspaceId,
      historyOnly,
      candidates,
      receipt,
      snapshot,
    );
  }
  private async archiveAgentAfterServerExit(
    agentId: string,
    server: Pick<Snapshot, "socket" | "serverId">,
    workspaceId: string | undefined,
    candidates: AgentPane[],
    receipt: AgentPane | undefined,
  ): Promise<boolean> {
    if (!(await this.backendFor(server.socket).serverConfirmedGone(server.serverId)))
      throw new Error("Stale tmux server placement. Refresh projects.");
    const targetWorkspaceId = workspaceId ?? candidates[0]?.workspaceId ?? receipt?.workspaceId;
    return this.archiveAgentFromExitedServer(agentId, server, targetWorkspaceId);
  }
  private async closeAgentInSnapshot(
    agentId: string,
    workspaceId: string | undefined,
    historyOnly: boolean,
    candidates: AgentPane[],
    receipt: AgentPane | undefined,
    snapshot: Snapshot,
  ): Promise<boolean> {
    // The bridge's archive hook ends a live Pi normally and closes its leftover pane.
    if (
      snapshot.panes.some((pane) => pane.agent && pane.agentId === agentId) ||
      (await this.liveRuntime(agentId))
    )
      return false;
    // Only an unactivated history snapshot with no recorded or live pane
    // owner may use ordinary archival. Never bypass stale-owner protection.
    if (await this.retireMissingAgentPane(workspaceId, historyOnly, candidates, receipt, snapshot))
      return true;
    if (candidates.length === 0 && !receipt && historyOnly) return false;
    throw new Error("Pi pane ownership changed or is unavailable; refresh before closing");
  }
  async closeWorkspace(workspaceId: string): Promise<boolean> {
    if (!this.ownsId(workspaceId)) return false;
    return this.closeAfterOwners(() => {
      const p = this.placements.get(workspaceId);
      return (
        p && {
          socket: p.tmuxSocket,
          serverId: p.tmuxServerId,
          contains: (pane: Pane) => pane.windowId === p.tmuxWindowId,
          close: (backend: TerminalTopologyBackend) =>
            backend.closeContainer(p.tmuxSocket, p.tmuxWindowId),
        }
      );
    }, "tmux workspace");
  }
  async closeProject(projectId: string): Promise<boolean> {
    if (!this.ownsId(projectId, "prj")) return false;
    return this.closeAfterOwners(() => {
      const p = this.projects.get(projectId);
      return (
        p && {
          ...p,
          contains: (pane: Pane) => pane.sessionId === p.sessionId,
          close: (backend: TerminalTopologyBackend) =>
            backend.closeRootContainer(p.socket, p.sessionId),
        }
      );
    }, "tmux project");
  }
  // Registered Pi owners end through the same graceful exit as archive before their
  // container closes. Owner archive takes the queue itself, so it runs between turns.
  private async closeAfterOwners(
    target: () =>
      | {
          socket: string;
          serverId: string;
          contains: (pane: Pane) => boolean;
          close: (backend: TerminalTopologyBackend) => Promise<void>;
        }
      | undefined,
    name: string,
  ): Promise<boolean> {
    const owners = await this.serial(async () => {
      const found = target();
      if (!found) throw new Error(`Unknown ${name}; refresh before closing`);
      const snapshot = await this.verify(found.socket, found.serverId);
      const panes = snapshot.panes.filter(found.contains);
      if (!panes.length) throw new Error(`The ${name} no longer exists`);
      // An unregistered Pi has no archive to route through; its pane closes with the rest.
      return new Set(panes.flatMap((pane) => (pane.agentId ? [pane.agentId] : [])));
    });
    for (const agentId of owners) await this.options.archiveAgentOwner(agentId);
    if (owners.size) await this.ownersRetired(owners);
    return this.serial(async () => {
      const found = target();
      if (!found) return true;
      const snapshot = await this.verify(found.socket, found.serverId);
      const panes = snapshot.panes.filter(found.contains);
      if (panes.some((pane) => pane.agentId))
        throw new Error(`A Pi in the ${name} is still running; nothing was closed`);
      if (panes.length) {
        await this.applySnapshot(snapshot);
        await found.close(this.backendFor(found.socket));
      }
      await this.reconcileClosed(snapshot);
      return true;
    });
  }
  private createTerminal(input: Parameters<TerminalManager["createTerminal"]>[0]) {
    return this.serial(async () => {
      const p = this.placements.get(input.workspaceId);
      if (!p) throw new Error("Unknown tmux workspace");
      await this.verify(p.tmuxSocket, p.tmuxServerId);
      const backend = this.backendFor(p.tmuxSocket);
      const { paneId: pane } = await backend.createPane(p.tmuxSocket, p.tmuxWindowId, {
        cwd: input.cwd,
        env: input.env,
        detached: true,
        observeProcess: false,
        ...(input.command
          ? { argv: [input.command, ...(input.args ?? [])] as [string, ...string[]] }
          : {}),
      });
      if (backend.capabilities.layout === "tiled")
        await backend
          .setLayout(p.tmuxSocket, p.tmuxWindowId, "tiled")
          .catch((err) =>
            this.options.logger.warn(
              { err, windowId: p.tmuxWindowId },
              "Could not tile new terminal pane",
            ),
          );
      const snapshot = await this.verify(p.tmuxSocket, p.tmuxServerId);
      const observed = snapshot.panes.find((candidate) => candidate.id === pane);
      if (!observed) throw new Error("Created terminal was not observed");
      const id = paneKey(snapshot, observed.observation);
      try {
        const terminal = await this.attachPane(
          p,
          observed.observation,
          id,
          (await this.options.workspaceRegistry.get(p.workspaceId))!.cwd,
          input.name ?? pane,
        );
        this.paneTerminals.set(id, {
          socket: p.tmuxSocket,
          pane,
          terminalId: id,
          workspaceId: p.workspaceId,
        });
        await this.persist();
        return terminal;
      } catch (error) {
        await backend.closePane(p.tmuxSocket, pane).catch(() => {});
        throw error;
      }
    });
  }
  // Only the explicit UI/CLI close request calls this. Reconciliation and daemon
  // shutdown call the unmodified terminalManager.killTerminal (proxy detach only).
  // A Pi's own terminal closes through the same graceful owner exit as archive.
  async closeTerminal(terminalId: string): Promise<boolean> {
    const owner = await this.serial(async () => {
      const record = this.paneTerminals.get(terminalId);
      if (!record) return false;
      const placement = this.placements.get(record.workspaceId);
      if (!placement) throw new Error("Stale tmux terminal placement");
      const snapshot = await this.verify(record.socket, placement.tmuxServerId);
      const pane = snapshot.panes.find((row) => paneKey(snapshot, row.observation) === terminalId);
      if (pane?.agentId) return pane.agentId;
      const runtime = (await this.livePaneRuntimes()).get(terminalId);
      if (runtime) return String(runtime.agentId);
      await this.backendFor(record.socket).closePane(record.socket, record.pane);
      this.paneTerminals.delete(terminalId);
      await this.persist();
      return true;
    });
    if (typeof owner === "string") await this.options.archiveAgentOwner(owner);
    return owner !== false;
  }
  async agentEnv(
    workspaceId: string | undefined,
    agentId: string,
  ): Promise<Record<string, string>> {
    let p = workspaceId ? this.placements.get(workspaceId) : undefined;
    if (!p) throw new Error("Pi agent requires an explicit tmux workspace");
    const snapshot = await this.verify(p.tmuxSocket, p.tmuxServerId);
    const current = p;
    if (
      !snapshot.sessions.some((session) => session.id === current.tmuxSessionId) ||
      !snapshot.panes.some(
        (pane) =>
          pane.windowId === current.tmuxWindowId && pane.sessionId === current.tmuxSessionId,
      )
    ) {
      const workspace = await this.options.workspaceRegistry.get(workspaceId!);
      if (!workspace) throw new Error(`Unknown tmux workspace: ${workspaceId}`);
      const allocated = await this.allocateWorkspaceWindow(
        { socket: p.tmuxSocket, serverId: p.tmuxServerId, sessionId: p.tmuxSessionId },
        p.tmuxSocket,
        workspace.cwd,
        workspace.title ?? workspace.displayName,
      );
      p = { ...p, tmuxWindowId: allocated.windowId };
      this.placements.set(workspaceId!, p);
      await this.verify(p.tmuxSocket, p.tmuxServerId);
      await this.persist();
    }
    const backend = this.backendFor(p.tmuxSocket);
    return {
      PI_PASEO_TMUX_TARGET: JSON.stringify({ version: 1, backend: backend.backend, ...p }),
      ...backend.agentEnvironment(p.tmuxSocket, {
        sessionId: p.tmuxSessionId,
        containerId: p.tmuxWindowId,
      }),
      PASEO_PROJECT_ID: p.projectId,
      PASEO_WORKSPACE_ID: p.workspaceId,
      PASEO_AGENT_ID: agentId,
    };
  }
  hasWorkspace(workspaceId: string): boolean {
    return this.placements.has(workspaceId);
  }
  private async persist() {
    const file = path.join(this.options.paseoHome, "tmux-topology.json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      `${file}.tmp`,
      JSON.stringify({
        version: 1,
        placements: [...this.placements.values()],
        terminals: [...this.paneTerminals],
        agents: [...this.paneAgents],
        retiredAgents: [...this.retiredAgents],
      }),
      { mode: 0o600 },
    );
    await fs.rename(`${file}.tmp`, file);
  }
}
export async function startTmuxTopology(options: Options): Promise<TmuxTopology | undefined> {
  if (process.platform !== "linux" || process.env.PASEO_TERMINAL_TOPOLOGY !== "1") return undefined;
  active = new TmuxTopology({ backends: await topologyBackends(), ...options });
  await active.start();
  return active;
}
