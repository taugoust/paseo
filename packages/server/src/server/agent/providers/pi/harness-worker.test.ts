import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isHarnessWorkerSession } from "./harness-worker.js";

describe("isHarnessWorkerSession", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const worker = (withManifest: boolean) => {
    const root = mkdtempSync(join(tmpdir(), "harness-worker-"));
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
