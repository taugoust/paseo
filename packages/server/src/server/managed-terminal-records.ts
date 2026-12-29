import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import { promisify } from "node:util";
import path from "node:path";
import { homedir } from "node:os";
import {
  presentationTerminalId,
  type TerminalPresentation,
} from "@taugoust/pi-terminal/presentation";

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

const exec = promisify(execFile);

type ReadOwner = (pid: string) => Promise<{ startToken: string; state: string } | undefined>;

export interface RuntimeRecord {
  agentId?: unknown;
  pid: number;
  processStartToken: string;
  /** Absent from bridges older than the shared topology; such a Pi shows as a plain pane. */
  presentation?: TerminalPresentation | null;
  managed?: unknown;
}

export interface ManagedPane {
  agentId?: string;
  managed?: boolean;
  jobName?: string;
}

export const runtimeDirectory = () => path.join(homedir(), ".pi", "paseo-bridge", "runtimes");

/** Bridge runtimes with a live owner. A live owner proves nothing about its pane. */
export async function readLiveRuntimes(readOwner: ReadOwner): Promise<RuntimeRecord[]> {
  const live: RuntimeRecord[] = [];
  for (const file of await records(runtimeDirectory())) {
    if (!file.endsWith(".json")) continue;
    const record = await readPrivateRecord(path.join(runtimeDirectory(), file));
    if (record.lifecycle === "reaped") continue;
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

/**
 * Classifies observed terminals, by topology terminal ID or `pid:<pane process>`, from
 * private bridge runtime records with a live owner and from background job launch records.
 */
export async function readManagedPanes(
  observed: ReadonlySet<string>,
  readOwner: ReadOwner,
): Promise<Map<string, ManagedPane>> {
  const classes = new Map<string, ManagedPane>();
  for (const record of await readLiveRuntimes(readOwner)) {
    const managed: ManagedPane = { managed: record.managed === true };
    if (typeof record.agentId === "string") managed.agentId = record.agentId;
    // A pane whose own process is the live owner is that Pi, whatever its bridge records.
    classes.set(`pid:${record.pid}`, managed);
    const id = record.presentation && presentationTerminalId(record.presentation);
    if (id && observed.has(id)) classes.set(id, managed);
  }
  const jobs = path.join(
    process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent"),
    "state",
    "background-jobs-v1",
    "jobs",
  );
  const shown: Array<{ id: string; unit: string; name: string }> = [];
  for (const job of await records(jobs)) {
    if (!/^job-[a-f0-9]{24}$/.test(job)) continue;
    let launch;
    try {
      launch = await readPrivateRecord(path.join(jobs, job, "launch.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const id = launch.presentation && presentationTerminalId(launch.presentation);
    if (!id || !observed.has(id)) continue;
    const metadata = await readPrivateRecord(path.join(jobs, job, "metadata.json"));
    if (metadata.id !== job) throw new Error("Managed job identity changed");
    shown.push({ id, unit: launch.unit, name: metadata.name ?? "Background job" });
  }
  if (!shown.length) return classes;
  // The job's systemd unit is its liveness, as background-job itself reads it.
  const { stdout } = await exec("systemctl", [
    "--user",
    "show",
    "--property=ActiveState",
    "--value",
    ...shown.map((job) => job.unit),
  ]);
  // One value per unit, separated by blank lines.
  const states = stdout.trim().split("\n\n");
  shown.forEach((job, index) => {
    if (["active", "activating"].includes(states[index]!))
      classes.set(job.id, { jobName: job.name });
  });
  return classes;
}
