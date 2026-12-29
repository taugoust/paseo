import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { HcTerminal } from "@taugoust/pi-terminal/hc";
import {
  presentationTerminalId,
  type TerminalPresentation,
} from "@taugoust/pi-terminal/presentation";
import {
  topologyPaneId,
  type TopologyPane,
  type TopologySnapshot,
} from "@taugoust/pi-terminal/topology";
import type { HostedTerminal } from "@taugoust/pi-terminal/types";

/** Private producer records are presentation evidence, never authority to stop work. */
export async function readPrivateRecord(file: string) {
  for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
    if (!(await fs.lstat(directory)).isDirectory())
      throw new Error("Managed launch path must not contain symlinks");
    if (directory === path.dirname(directory)) break;
  }
  const directory = await fs.lstat(path.dirname(file));
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid!() ||
    (directory.mode & 0o077) !== 0
  )
    throw new Error("Managed launch directory must be private");
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)
      throw new Error("Managed launch intent must be private");
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

async function records(directory: string) {
  try {
    return await fs.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

type ReadOwner = (pid: string) => Promise<{ startToken: string; state: string } | undefined>;

export interface RuntimeRecord {
  agentId?: unknown;
  pid: number;
  processStartToken: string;
  presentation: TerminalPresentation;
  bridgeSocket?: unknown;
  managed?: unknown;
  runtimeId?: unknown;
  sessionFile?: unknown;
  cwd?: unknown;
}

export interface ManagedPane {
  agentId?: string;
  managed?: boolean;
  jobName?: string;
}

const runtimeDirectory = () => path.join(homedir(), ".pi", "paseo-bridge", "runtimes");

/** Live bridge runtimes with a recorded presentation. A live owner proves nothing about its pane. */
export async function readLiveRuntimes(readOwner: ReadOwner): Promise<RuntimeRecord[]> {
  const live: RuntimeRecord[] = [];
  for (const file of await records(runtimeDirectory())) {
    if (!file.endsWith(".json")) continue;
    const record = await readPrivateRecord(path.join(runtimeDirectory(), file));
    if (record.lifecycle === "reaped" || !record.presentation) continue;
    const owner = await readOwner(String(record.pid));
    if (
      owner &&
      !["Z", "X", "x"].includes(owner.state) &&
      record.processStartToken === owner.startToken
    )
      live.push(record);
  }
  return live;
}

/** A hosted terminal whose viewer was closed keeps its last recorded viewer placement. */
function lastViewer(presentation: TerminalPresentation) {
  return presentation.backend === "hc" ? presentation.herdr : undefined;
}

type Place = (
  presentation: TerminalPresentation,
  cwd: string,
  name: string,
) => Promise<TopologyPane | undefined>;

/** Finds the observed pane for a presentation, or places a live hosted terminal without a viewer. */
function placer(
  snapshot: TopologySnapshot,
  observed: Map<string, TopologyPane>,
  detached: Set<TopologyPane>,
): Place {
  const hosts = new Map<string, Promise<HostedTerminal[]>>();
  return async (presentation, cwd, name) => {
    const id = presentationTerminalId(presentation);
    if (!id) return undefined;
    const pane = observed.get(id);
    if (pane) return pane;
    const viewer = lastViewer(presentation);
    if (
      presentation.backend !== "hc" ||
      viewer?.socketPath !== snapshot.socket ||
      viewer.socketInode !== snapshot.serverId
    )
      return undefined;
    let pending = hosts.get(presentation.socketPath);
    if (!pending) {
      pending = HcTerminal.discover({ socketPath: presentation.socketPath }).then((host) =>
        host.list(),
      );
      hosts.set(presentation.socketPath, pending);
    }
    const terminal = (await pending).find((item) => item.address === presentation.address);
    if (terminal?.state !== "live") return undefined;
    const containerName =
      snapshot.panes.find((other) => other.containerId === viewer.tabId)?.containerName ??
      viewer.tabId;
    if (!snapshot.sessions.some((session) => session.id === viewer.workspaceId))
      snapshot.sessions.push({ id: viewer.workspaceId, name: viewer.workspaceId, cwd, tags: {} });
    const synthesized: TopologyPane = {
      id,
      sessionId: viewer.workspaceId,
      containerId: viewer.tabId,
      containerName,
      cwd,
      currentCommand: "",
      command: undefined,
      title: name,
      processId: "",
      exited: false,
      tags: {},
      presentation,
      hosted: { socketPath: presentation.socketPath, terminal },
    };
    snapshot.panes.push(synthesized);
    observed.set(id, synthesized);
    detached.add(synthesized);
    return synthesized;
  };
}

async function classifyRuntime(record: RuntimeRecord, place: Place) {
  let name = "Pi";
  let nonce: unknown, group: unknown;
  if (record.managed === true) {
    const manifest = await readPrivateRecord(
      path.join(path.dirname(String(record.sessionFile)), "manifest.json"),
    );
    const { presentation } = record;
    if (
      manifest.runtimeId !== record.runtimeId ||
      manifest.sessionFile !== record.sessionFile ||
      manifest.placement?.paneId !==
        (presentation.backend === "hc" ? presentation.address : presentation.paneId)
    )
      throw new Error("Managed runtime does not match its worker manifest");
    nonce = manifest.placement.ownershipNonce;
    group = manifest.groupId;
    name = manifest.childId;
  }
  const pane = await place(record.presentation, String(record.cwd), name);
  if (!pane) return undefined;
  const labels = pane.hosted?.terminal.labels;
  if (
    record.managed === true &&
    labels &&
    (labels["pi.worker.nonce"] !== nonce || labels["pi.worker.group"] !== group)
  )
    throw new Error("Managed terminal does not match its launch labels");
  const managed: ManagedPane = { managed: record.managed === true };
  if (typeof record.agentId === "string") managed.agentId = record.agentId;
  return { pane, managed };
}

async function classifyJob(
  directory: string,
  id: string,
  place: Place,
  concerns: (presentation: TerminalPresentation) => boolean,
) {
  let launch;
  try {
    launch = await readPrivateRecord(path.join(directory, "launch.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!launch.presentation || !concerns(launch.presentation)) return undefined;
  const metadata = await readPrivateRecord(path.join(directory, "metadata.json"));
  if (metadata.id !== id) throw new Error("Managed job identity changed");
  const name = metadata.name ?? "Background job";
  const pane = await place(launch.presentation, metadata.cwd, name);
  if (!pane) return undefined;
  const labels = pane.hosted?.terminal.labels;
  if (labels && labels["pi.job"] !== id) throw new Error("Managed job label changed");
  return { pane, managed: { jobName: name } };
}

/**
 * Classifies observed panes from private runtime and job launch records, keyed by
 * topology terminal ID. Hosted terminals without a viewer are appended to the
 * snapshot at their last recorded placement; `detached` lists them.
 */
export async function readManagedPanes(
  snapshot: TopologySnapshot,
  readOwner: ReadOwner,
): Promise<{ classes: Map<string, ManagedPane>; detached: Set<TopologyPane> }> {
  const observed = new Map(snapshot.panes.map((pane) => [topologyPaneId(snapshot, pane), pane]));
  const classes = new Map<string, ManagedPane>();
  const detached = new Set<TopologyPane>();
  const place = placer(snapshot, observed, detached);
  const concerns = (presentation: TerminalPresentation) =>
    presentation.socketPath === snapshot.socket ||
    lastViewer(presentation)?.socketPath === snapshot.socket;
  const add = (found: { pane: TopologyPane; managed: ManagedPane } | undefined) => {
    if (found) classes.set(topologyPaneId(snapshot, found.pane), found.managed);
  };
  for (const record of await readLiveRuntimes(readOwner))
    if (concerns(record.presentation)) add(await classifyRuntime(record, place));
  const jobs = path.join(
    process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent"),
    "state",
    "background-jobs-v1",
    "jobs",
  );
  for (const id of await records(jobs))
    if (/^job-[a-f0-9]{24}$/.test(id))
      add(await classifyJob(path.join(jobs, id), id, place, concerns));
  return { classes, detached };
}
