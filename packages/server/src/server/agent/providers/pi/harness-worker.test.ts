import { mkdirSync, writeFileSync } from "node:fs";
import { createTempDirSync, removeTempDirSync } from "../../../../test-utils/temp-dir.js";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNotHarnessWorker,
  HARNESS_WORKER_RESUME_ERROR,
  isHarnessWorkerSession,
} from "./harness-worker.js";

describe("isHarnessWorkerSession", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) removeTempDirSync(root);
  });
  const worker = (withManifest: boolean) => {
    const root = createTempDirSync("harness-worker-", { cleanup: "manual" });
    roots.push(root);
    const directory = join(root, "workers", "0123456789abcdef01234567");
    mkdirSync(directory, { recursive: true });
    if (withManifest) writeFileSync(join(directory, "manifest.json"), "{}");
    return join(directory, "session.jsonl");
  };

  it("recognises a harness worker session", async () => {
    expect(await isHarnessWorkerSession(worker(true))).toBe(true);
  });

  it("ignores ordinary sessions and look-alikes without a manifest", async () => {
    expect(await isHarnessWorkerSession(worker(false))).toBe(false);
    expect(await isHarnessWorkerSession("/home/u/.pi/agent/sessions/x/2026-01-01_abc.jsonl")).toBe(
      false,
    );
  });
});

describe("assertNotHarnessWorker", () => {
  const roots: string[] = [];
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0))
      await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const root of roots.splice(0)) removeTempDirSync(root);
  });
  const worker = () => {
    const root = createTempDirSync("hw-", { cleanup: "manual" });
    roots.push(root);
    const directory = join(root, "workers", "0123456789abcdef01234567");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "manifest.json"), "{}");
    return { directory, sessionFile: join(directory, "session.jsonl") };
  };

  it("refuses to start a worker that is no longer running (#78)", async () => {
    const { sessionFile } = worker();
    await expect(assertNotHarnessWorker(sessionFile)).rejects.toThrow(HARNESS_WORKER_RESUME_ERROR);
  });

  it("allows attaching to a running worker so it can be imported (#84)", async () => {
    const { directory, sessionFile } = worker();
    const server = createServer((socket) => socket.destroy());
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(join(directory, "control.sock"), resolve));
    await expect(assertNotHarnessWorker(sessionFile)).resolves.toBeUndefined();
  });

  it("always allows history reads and ordinary sessions", async () => {
    const { sessionFile } = worker();
    await expect(
      assertNotHarnessWorker(sessionFile, { purpose: "history" }),
    ).resolves.toBeUndefined();
    await expect(
      assertNotHarnessWorker("/home/u/.pi/agent/sessions/x/2026-01-01_abc.jsonl"),
    ).resolves.toBeUndefined();
  });
});
