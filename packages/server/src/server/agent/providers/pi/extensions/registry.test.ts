import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";

const execFileAsync = promisify(execFile);

describe("Pi extension registry imports", () => {
  test("loads before the agent imports it", async () => {
    await expect(
      execFileAsync(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        'await import("./src/server/agent/providers/pi/extensions/registry.ts")',
      ]),
    ).resolves.toMatchObject({ stdout: "", stderr: "" });
  });
});
