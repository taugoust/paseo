// v0.8 removed the lossy terminal row mapper. Keep a regression before dropping its
// downstream patch. Never connects to a live daemon.
import { expect, test, vi } from "vitest";

const row = { id: "trm_tmux_test", name: "shell", cwd: "/same", workspaceId: "wks_tmux_test" };
const state = { closed: false, listedWorkspace: undefined as string | undefined };

vi.mock("./shared.js", () => ({
  connectTerminalClient: async () => ({
    client: {
      terminals: {
        list: async (args: { workspaceId?: string }) => {
          state.listedWorkspace = args.workspaceId;
          return { entries: [row] };
        },
      },
    },
    close: async () => {
      state.closed = true;
    },
  }),
  toTerminalCommandError: () => {
    throw new Error("unexpected list error");
  },
}));

test("terminal ls keeps each terminal's workspace identity", async () => {
  const { runLsCommand } = await import("./ls.js");
  const result = await runLsCommand({ workspace: row.workspaceId }, {} as never);
  expect(state.listedWorkspace).toBe(row.workspaceId);
  expect(result.data).toEqual([row]);
  expect(state.closed).toBe(true);
  expect(result.schema.columns.some((column) => column.field === "workspaceId")).toBe(true);
});
