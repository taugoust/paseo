import { access } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";

const WORKER_DIRECTORY = /^[a-f0-9]{24}$/;
const LIVENESS_TIMEOUT_MS = 1_000;

/**
 * A Pi harness worker runs in its own tmux pane, and its parent owns its lifecycle. Paseo must
 * not start a second Pi on that session: a live worker would get two writers, and a finished
 * one would come back as an idle process nobody stops (#78).
 */
export async function isHarnessWorkerSession(sessionFile: string): Promise<boolean> {
  const directory = dirname(sessionFile);
  if (
    basename(sessionFile) !== "session.jsonl" ||
    !WORKER_DIRECTORY.test(basename(directory)) ||
    basename(dirname(directory)) !== "workers"
  )
    return false;
  return await access(`${directory}/manifest.json`).then(
    () => true,
    () => false,
  );
}

/**
 * A running worker accepts connections on its control socket. Attaching Paseo to it goes through
 * the bridge, which never starts a second Pi while a live runtime owns the session (#84).
 */
export async function harnessWorkerIsLive(sessionFile: string): Promise<boolean> {
  const socketPath = join(dirname(sessionFile), "control.sock");
  return await new Promise<boolean>((resolve) => {
    const socket = createConnection(socketPath);
    const finish = (live: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => finish(false), LIVENESS_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export const HARNESS_WORKER_RESUME_ERROR =
  "This is a Pi harness worker that is no longer running. Its parent resumes it through the " +
  "subagent tool, so Paseo does not start it";

/**
 * Refuse to start a Pi for a harness worker that is not running. Reading its history and
 * attaching to a live worker stay allowed.
 */
export async function assertNotHarnessWorker(
  sessionFile: string,
  options?: { purpose?: string },
): Promise<void> {
  if (options?.purpose === "history" || !(await isHarnessWorkerSession(sessionFile))) return;
  if (await harnessWorkerIsLive(sessionFile)) return;
  throw new Error(HARNESS_WORKER_RESUME_ERROR);
}
