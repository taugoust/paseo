import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { HcTerminal } from "@taugoust/pi-terminal/hc";
import { HerdrPlacement } from "@taugoust/pi-terminal/herdr";
import { hcTerminalId, type TerminalPresentation } from "@taugoust/pi-terminal/presentation";
import type { HostedTerminal } from "@taugoust/pi-terminal/types";
import { findExecutableWithoutProbing } from "../executable-resolution/executable-resolution.js";

export async function resolveHcExecutable(): Promise<string> {
  const executable = await findExecutableWithoutProbing(process.env.PASEO_HC_EXECUTABLE ?? "hc", {
    cwd: process.cwd(),
  });
  if (!executable) throw new Error("hc executable is unavailable for terminal attachment");
  return executable;
}

export interface ManagedHcPane {
  presentation: Extract<TerminalPresentation, { backend: "hc" }>;
  cwd: string;
  name: string;
  agentId?: string;
}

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

type Observe = (socket: string) => Promise<HostedTerminal[]>;
type ReadOwner = (pid: string) => Promise<{ startToken: string; state: string } | undefined>;

async function readWorkers(observe: Observe, readOwner: ReadOwner): Promise<ManagedHcPane[]> {
  const panes: ManagedHcPane[] = [];
  const runtimes = path.join(homedir(), ".pi", "paseo-bridge", "runtimes");
  for (const file of await records(runtimes)) {
    if (!file.endsWith(".json")) continue;
    const pane = await readWorker(path.join(runtimes, file), observe, readOwner);
    if (pane) panes.push(pane);
  }
  return panes;
}

async function readWorker(
  file: string,
  observe: Observe,
  readOwner: ReadOwner,
): Promise<ManagedHcPane | undefined> {
  const record = await readPrivateRecord(file);
  const ref: TerminalPresentation | undefined = record.presentation;
  if (
    record.managed !== true ||
    record.lifecycle === "reaped" ||
    ref?.backend !== "hc" ||
    !ref.herdr
  )
    return undefined;
  const manifest = await readPrivateRecord(
    path.join(path.dirname(record.sessionFile), "manifest.json"),
  );
  const placement = manifest.placement;
  if (
    manifest.runtimeId !== record.runtimeId ||
    manifest.sessionFile !== record.sessionFile ||
    placement?.backend !== "hc" ||
    placement.socketPath !== ref.socketPath ||
    placement.paneId !== ref.address
  )
    throw new Error("Managed hc runtime does not match its worker manifest");
  const owner = await readOwner(String(record.pid));
  if (
    !owner ||
    ["Z", "X", "x"].includes(owner.state) ||
    record.processStartToken !== owner.startToken
  )
    return undefined;
  const terminal = (await observe(ref.socketPath)).find((item) => item.address === ref.address);
  if (!terminal || terminal.state !== "live") return undefined;
  if (
    terminal.labels["pi.worker.nonce"] !== placement.ownershipNonce ||
    terminal.labels["pi.worker.group"] !== manifest.groupId
  )
    throw new Error("Managed hc terminal does not match its launch labels");
  return {
    presentation: ref,
    cwd: record.cwd,
    name: manifest.childId,
    ...(typeof record.agentId === "string" ? { agentId: record.agentId } : {}),
  };
}

async function readJobs(observe: Observe): Promise<ManagedHcPane[]> {
  const panes: ManagedHcPane[] = [];
  const jobs = path.join(
    process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent"),
    "state",
    "background-jobs-v1",
    "jobs",
  );
  for (const id of await records(jobs)) {
    if (!/^job-[a-f0-9]{24}$/.test(id)) continue;
    let launch;
    try {
      launch = await readPrivateRecord(path.join(jobs, id, "launch.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const ref: TerminalPresentation | undefined = launch.presentation;
    if (ref?.backend !== "hc" || !ref.herdr) continue;
    const terminal = (await observe(ref.socketPath)).find((item) => item.address === ref.address);
    if (!terminal || terminal.state !== "live") continue;
    if (terminal.labels["pi.job"] !== id) throw new Error("Managed hc job label changed");
    const metadata = await readPrivateRecord(path.join(jobs, id, "metadata.json"));
    if (metadata.id !== id) throw new Error("Managed hc job identity changed");
    panes.push({ presentation: ref, cwd: metadata.cwd, name: metadata.name ?? "Background job" });
  }
  return panes;
}

export async function readManagedHc(
  readOwner: ReadOwner,
  previous: ReadonlyMap<string, ManagedHcPane>,
  warn: (error: unknown) => void,
): Promise<ManagedHcPane[]> {
  const terminals = new Map<string, Promise<HostedTerminal[]>>();
  const observe: Observe = (socket) => {
    let pending = terminals.get(socket);
    if (!pending) {
      pending = HcTerminal.discover({ socketPath: socket }).then((host) => host.list());
      terminals.set(socket, pending);
    }
    return pending;
  };
  const panes = [...(await readWorkers(observe, readOwner)), ...(await readJobs(observe))];
  await refreshViewers(panes, previous, warn);
  return panes;
}

async function refreshViewers(
  panes: ManagedHcPane[],
  previous: ReadonlyMap<string, ManagedHcPane>,
  warn: (error: unknown) => void,
) {
  const placement = new HerdrPlacement("hc");
  const sockets = [...new Set(panes.map((pane) => pane.presentation.herdr!.socketPath))];
  const observations = await Promise.allSettled(
    sockets.map((socket) => fs.stat(socket, { bigint: true })),
  );
  const epochs = new Map(sockets.map((socket, index) => [socket, observations[index]!]));
  for (const pane of panes) {
    const ref = pane.presentation.herdr!;
    const old = previous.get(hcTerminalId(pane.presentation))?.presentation.herdr;
    try {
      const observation = epochs.get(ref.socketPath)!;
      if (observation.status === "rejected") throw observation.reason;
      if (observation.value.ino.toString() !== ref.socketInode) continue;
      const current = await placement.locatePane(ref.socketPath, ref.paneId);
      pane.presentation = {
        ...pane.presentation,
        herdr: { ...current, socketInode: ref.socketInode },
      };
    } catch (error) {
      if ((error as { code?: string }).code !== "pane_not_found") warn(error);
      // A detached viewer retains its last group. Neither failure proves hc work ended.
      if (old?.socketPath === ref.socketPath && old.socketInode === ref.socketInode)
        pane.presentation = { ...pane.presentation, herdr: old };
    }
  }
  return panes;
}
