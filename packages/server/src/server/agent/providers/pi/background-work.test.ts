import { describe, expect, test } from "vitest";

import { parsePiBackgroundWorkSnapshot, PI_BACKGROUND_WORK_PREFIX } from "./background-work.js";

function message(payload: unknown): string {
  return `${PI_BACKGROUND_WORK_PREFIX}${JSON.stringify(payload)}`;
}

describe("Pi background-work snapshots", () => {
  test("accepts full replacement snapshots bound to the current session", () => {
    expect(
      parsePiBackgroundWorkSnapshot(
        message({
          sessionId: "session-1",
          runtimeEpoch: "runtime-1",
          items: [
            {
              id: "job-1",
              kind: "shell",
              description: "Build",
              command: "npm run build",
              canStop: true,
            },
            { id: "task-1", kind: "task", description: "Review" },
          ],
        }),
        "session-1",
      ),
    ).toEqual({
      sessionId: "session-1",
      runtimeEpoch: "runtime-1",
      items: [
        {
          id: "job-1",
          kind: "shell",
          description: "Build",
          command: "npm run build",
        },
        { id: "task-1", kind: "task", description: "Review" },
      ],
    });
  });

  test("preserves more than 128 items and accepts an empty replacement", () => {
    const items = Array.from({ length: 129 }, (_, index) => ({
      id: `job-${index}`,
      kind: "shell",
      description: "Build",
    }));
    expect(
      parsePiBackgroundWorkSnapshot(
        message({ sessionId: "session-1", runtimeEpoch: "runtime-1", items }),
        "session-1",
      )?.items,
    ).toEqual(items);
    expect(
      parsePiBackgroundWorkSnapshot(
        message({ sessionId: "session-1", runtimeEpoch: "runtime-1", items: [] }),
        "session-1",
      )?.items,
    ).toEqual([]);
  });

  test("rejects stale or malformed snapshots", () => {
    expect(
      parsePiBackgroundWorkSnapshot(
        message({ sessionId: "session-1", runtimeEpoch: "runtime-1", items: [] }),
        "session-1",
      )?.items,
    ).toEqual([]);
    expect(
      parsePiBackgroundWorkSnapshot(
        message({ sessionId: "other-session", runtimeEpoch: "runtime-1", items: [] }),
        "session-1",
      ),
    ).toBeUndefined();
    expect(
      parsePiBackgroundWorkSnapshot(
        message({ sessionId: "session-1", runtimeEpoch: "", items: [] }),
        "session-1",
      ),
    ).toBeUndefined();
    expect(
      parsePiBackgroundWorkSnapshot(
        message({
          sessionId: "session-1",
          runtimeEpoch: "runtime-1",
          items: [{ id: "job-1", kind: "shell", description: "Build", status: "waiting" }],
        }),
        "session-1",
      ),
    ).toBeUndefined();
    expect(parsePiBackgroundWorkSnapshot("not a snapshot", "session-1")).toBeUndefined();
  });
});
