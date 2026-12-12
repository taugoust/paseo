import { access } from "node:fs/promises";
import { basename, dirname } from "node:path";

const WORKER_DIRECTORY = /^[a-f0-9]{24}$/;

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

export const HARNESS_WORKER_RESUME_ERROR =
  "This is a Pi harness worker. Its parent runs and resumes it through the subagent tool, " +
  "so Paseo does not start it";

/** Refuse to start a Pi for a harness worker. Reading its history stays allowed. */
export async function assertNotHarnessWorker(
  sessionFile: string,
  options?: { purpose?: string },
): Promise<void> {
  if (options?.purpose !== "history" && (await isHarnessWorkerSession(sessionFile)))
    throw new Error(HARNESS_WORKER_RESUME_ERROR);
}
