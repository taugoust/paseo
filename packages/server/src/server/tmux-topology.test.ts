import { describe, expect, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import { TmuxTopology, readSnapshot, runTmux, type Placement } from "./tmux-topology.js";
import { createTestLogger } from "../test-utils/test-logger.js";

describe("tmux topology agent environment", () => {
  test("recreates a closed workspace window before returning the Pi target", async () => {
    const home = await createTempDir("paseo-tmux-agent-env-", { cleanup: "manual" });
    const socket = `${home}/tmux.sock`;
    try {
      await runTmux(socket, ["new-session", "-d", "-s", "private", "-c", home]);
      const initial = await readSnapshot(socket);
      const session = initial.sessions[0]!;
      await runTmux(socket, ["new-window", "-d", "-t", session.id, "-c", home]);
      const originalWindow = initial.panes[0]!.windowId;
      const workspaceId = `wks_tmux_${"a".repeat(24)}`;
      const projectId = `prj_tmux_${"b".repeat(24)}`;
      const placement: Placement = {
        tmuxSocket: initial.socket,
        tmuxServerId: initial.serverId,
        tmuxSessionId: session.id,
        tmuxWindowId: originalWindow,
        projectId,
        workspaceId,
      };
      const workspaceRegistry = {
        get: vi.fn(async () => ({
          cwd: home,
          title: "Restored workspace",
          displayName: "Restored workspace",
        })),
      };
      const topology = new TmuxTopology({
        paseoHome: home,
        logger: createTestLogger(),
        snapshot: (target) => readSnapshot(target),
        projectRegistry: { get: vi.fn(), upsert: vi.fn() },
        workspaceRegistry,
        terminalManager: { createTerminal: vi.fn(), getTerminal: vi.fn(), killTerminal: vi.fn() },
      } as unknown as ConstructorParameters<typeof TmuxTopology>[0]);
      topology.placements.set(workspaceId, placement);
      await runTmux(socket, ["kill-window", "-t", originalWindow]);

      const environment = await topology.agentEnv(workspaceId, "agent-95");
      const target = JSON.parse(environment.PI_PASEO_TMUX_TARGET!);
      const after = await readSnapshot(socket);

      expect(target.workspaceId).toBe(workspaceId);
      expect(target.tmuxWindowId).not.toBe(originalWindow);
      expect(after.panes.some((pane) => pane.windowId === target.tmuxWindowId)).toBe(true);
      expect(environment.PASEO_TMUX_WINDOW_ID).toBe(target.tmuxWindowId);
      expect(workspaceRegistry.get).toHaveBeenCalledWith(workspaceId);
    } finally {
      await runTmux(socket, ["kill-server"]).catch(() => undefined);
      await removeTempDir(home);
    }
  });
});
