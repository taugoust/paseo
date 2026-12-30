import { readFile, writeFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { getParentAgentIdFromLabels, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { terminalTopologyId } from "@taugoust/pi-terminal/topology";
import { TmuxTopology, type Snapshot } from "../tmux-topology.js";

const topologyId = (kind: string, ...parts: string[]) => terminalTopologyId(kind, "tmux", ...parts);
import type { StoredAgentRecord } from "./agent-storage.js";
import type { AgentConfigPatch } from "./agent-manager.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  detachAgentCommand,
  setAgentModeCommand,
  updateAgentCommand,
  type LifecycleAgentSnapshot,
  type LifecycleAgentManager,
  type LifecycleAgentStorage,
} from "./lifecycle-command.js";

class FakeLifecycleAgentStorage implements LifecycleAgentStorage {
  readonly records = new Map<string, StoredAgentRecord>();
  readonly upserts: StoredAgentRecord[] = [];

  async get(agentId: string): Promise<StoredAgentRecord | null> {
    return this.records.get(agentId) ?? null;
  }

  async upsert(record: StoredAgentRecord): Promise<void> {
    this.upserts.push(record);
    this.records.set(record.id, record);
  }
}

class FakeLifecycleAgentManager implements LifecycleAgentManager {
  readonly liveAgents = new Map<string, LifecycleAgentSnapshot>();
  readonly cancelledAgentIds: string[] = [];
  readonly archivedAgentIds: string[] = [];
  readonly closedAgentIds: string[] = [];
  readonly metadataUpdates: Array<{
    agentId: string;
    updates: { title?: string; labels?: Record<string, string> };
  }> = [];
  readonly labelUpdates: Array<{ agentId: string; labels: Record<string, string> }> = [];
  readonly notifiedAgentIds: string[] = [];
  readonly modeUpdates: Array<{ agentId: string; modeId: string }> = [];
  readonly detachedAgentIds: string[] = [];
  inFlightAgentIds = new Set<string>();
  readonly settledDuringCancellationAgentIds = new Set<string>();
  constructor(private readonly storage: FakeLifecycleAgentStorage) {}

  getAgent(agentId: string): LifecycleAgentSnapshot | null {
    return this.liveAgents.get(agentId) ?? null;
  }

  hasInFlightRun(agentId: string): boolean {
    return this.inFlightAgentIds.has(agentId);
  }

  async cancelAgentRun(agentId: string) {
    this.cancelledAgentIds.push(agentId);
    if (this.settledDuringCancellationAgentIds.delete(agentId)) {
      this.inFlightAgentIds.delete(agentId);
      return { status: "not_running" } as const;
    }
    return this.inFlightAgentIds.delete(agentId)
      ? ({ status: "settled" } as const)
      : ({ status: "not_running" } as const);
  }

  async awaitArchiveBefore(): Promise<void> {}

  async archiveAgentForClient(agentId: string): Promise<{ archivedAt: string }> {
    this.archivedAgentIds.push(agentId);
    const archivedAt = "2026-05-10T10:00:00.000Z";
    const existing = this.storage.records.get(agentId);
    if (existing) this.storage.records.set(agentId, { ...existing, archivedAt });
    return { archivedAt };
  }

  async closeAgent(agentId: string): Promise<void> {
    this.closedAgentIds.push(agentId);
    this.liveAgents.delete(agentId);
  }

  async setLabels(agentId: string, labels: Record<string, string>): Promise<void> {
    this.labelUpdates.push({ agentId, labels });
  }

  async detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    this.detachedAgentIds.push(agentId);
    const existing = this.storage.records.get(agentId);
    if (!existing) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const previousParentAgentId = getParentAgentIdFromLabels(existing.labels);
    if (!previousParentAgentId) {
      return {
        record: existing,
        live: this.liveAgents.has(agentId),
        previousParentAgentId: null,
      };
    }
    const labels = { ...existing.labels };
    delete labels[PARENT_AGENT_ID_LABEL];
    const record = {
      ...existing,
      labels,
      updatedAt: "2026-05-10T10:30:00.000Z",
    };
    this.storage.records.set(agentId, record);
    return {
      record,
      live: this.liveAgents.has(agentId),
      previousParentAgentId,
    };
  }

  notifyAgentState(agentId: string): void {
    this.notifiedAgentIds.push(agentId);
  }

  async applyAgentConfig(agentId: string, patch: AgentConfigPatch) {
    if (patch.modeId !== undefined) this.modeUpdates.push({ agentId, modeId: patch.modeId });
    return null;
  }

  async updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void> {
    this.metadataUpdates.push({ agentId, updates });
  }
}

const logger = createTestLogger();

describe("agent lifecycle commands", () => {
  test("cancels only when the agent has an in-flight run", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");

    const result = await cancelAgentRunCommand({ agentManager: manager, logger }, "agent-1");

    expect(result).toEqual({
      agent: manager.liveAgents.get("agent-1"),
      cancelled: true,
    });
    expect(manager.cancelledAgentIds).toEqual(["agent-1"]);
  });

  test("accepts a stop when the run settles during cancellation", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");
    manager.settledDuringCancellationAgentIds.add("agent-1");

    await expect(
      cancelAgentRunCommand({ agentManager: manager, logger }, "agent-1"),
    ).resolves.toEqual({
      agent: manager.liveAgents.get("agent-1"),
      cancelled: false,
    });
  });

  test("returns the stored record after archiving an agent", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    storage.records.set("agent-1", storedAgent("agent-1"));

    const result = await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "agent-1",
    );
    expect(result).toEqual({
      agentId: "agent-1",
      archivedAt: "2026-05-10T10:00:00.000Z",
      record: { ...storedAgent("agent-1"), archivedAt: "2026-05-10T10:00:00.000Z" },
    });
    expect(manager.archivedAgentIds).toEqual(["agent-1"]);
    expect(storage.upserts).toEqual([]);
  });

  const archiveTopologyStates = [
    "replacement server",
    "missing server",
    "unmapped workspace",
    "missing pane",
  ] as const;
  test.each(archiveTopologyStates)(
    "archives a Pi agent without touching unrelated panes with %s",
    async (serverState) => {
      const storage = new FakeLifecycleAgentStorage();
      const manager = new FakeLifecycleAgentManager(storage);
      const socket = "/tmp/paseo-stale-archive-test/socket";
      const serverId = "99999999:1:1";
      const workspaceId = topologyId("wks", socket, serverId, "@1");
      const projectId = topologyId("prj", socket, serverId, "$1");
      const home = await createTempDir("paseo-stale-archive-", { cleanup: "manual" });
      const archiveWorkspace = vi.fn(async () => {});
      const archiveMissingAgent = vi.fn(async (agentId: string, id: string) => {
        const record = storage.records.get(agentId);
        if (!record || record.workspaceId !== id) return false;
        storage.records.set(agentId, {
          ...record,
          archivedAt: "2026-12-01T08:00:00.000Z",
        });
        return true;
      });
      const run = vi.fn(async () => "");
      const replacement: Snapshot = {
        backend: "tmux",
        socket,
        serverId: "99999998:1:2",
        sessions: [
          {
            id: "$1",
            name: "replacement",
            cwd: "/tmp",
            infrastructure: false,
          },
        ],
        panes: [
          {
            sessionId: "$1",
            windowId: "@1",
            windowName: "replacement",
            id: "%1",
            cwd: "/tmp",
            command: "bash",
            infrastructure: false,
            agent: false,
            observation: { id: "%1", title: "%1" } as Snapshot["panes"][number]["observation"],
          },
        ],
      };
      const original: Snapshot = {
        ...replacement,
        serverId,
        panes: [
          {
            ...replacement.panes[0]!,
            agent: true,
            agentId: serverState === "missing pane" ? "sibling" : "agent-1",
          },
        ],
      };
      let currentSnapshot: Snapshot | Error = original;
      const snapshot = async () => {
        if (currentSnapshot instanceof Error) throw currentSnapshot;
        return currentSnapshot;
      };

      try {
        await writeFile(
          path.join(home, "tmux-topology.json"),
          JSON.stringify({
            version: 1,
            placements:
              serverState === "unmapped workspace"
                ? []
                : [
                    {
                      tmuxSocket: socket,
                      tmuxServerId: serverId,
                      tmuxSessionId: "$1",
                      tmuxWindowId: "@1",
                      projectId,
                      workspaceId,
                    },
                  ],
            terminals: [],
            agents: [],
            retiredAgents: [],
          }),
        );
        const workspaceRegistry = {
          get: vi.fn(async () => null),
          upsert: vi.fn(async () => {}),
          update: vi.fn(async () => {}),
          archive: archiveWorkspace,
        };
        const projectRegistry = {
          get: vi.fn(async () => null),
          upsert: vi.fn(async () => {}),
        };
        const topology = new TmuxTopology({
          paseoHome: home,
          logger,
          snapshot,
          run,
          sockets: async () => [],
          workspaceRegistry,
          archiveAgent: archiveMissingAgent,
          projectRegistry,
          terminalManager: {
            createTerminal: async () => undefined,
            getTerminal: () => null,
            killTerminal: vi.fn(),
          },
        } as unknown as ConstructorParameters<typeof TmuxTopology>[0]);
        await topology.start();
        topology.stop();
        currentSnapshot = replacement;
        if (serverState === "missing server") {
          currentSnapshot = Object.assign(new Error("No such file or directory"), {
            code: "ENOENT",
            path: socket,
          });
        } else if (serverState === "missing pane") {
          currentSnapshot = original;
        }
        storage.records.set("agent-1", {
          ...storedAgent("agent-1"),
          provider: "pi",
          workspaceId,
        });

        const sibling = {
          ...storedAgent("sibling"),
          provider: "pi" as const,
          workspaceId,
          labels: { [PARENT_AGENT_ID_LABEL]: "agent-1" },
        };
        storage.records.set("sibling", sibling);
        if (serverState === "unmapped workspace" || serverState === "missing pane") {
          manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
          manager.inFlightAgentIds.add("agent-1");
          replacement.panes[0] = {
            ...replacement.panes[0]!,
            agent: true,
            agentId: "sibling",
          };
        }

        const result = await archiveAgentCommand(
          { agentManager: manager, agentStorage: storage, logger, topology },
          "agent-1",
        );

        expect(result.record?.archivedAt).toEqual(expect.any(String));
        expect(storage.records.get("agent-1")?.archivedAt).toBe(result.archivedAt);
        expect(topology.placements.has(workspaceId)).toBe(serverState === "missing pane");
        expect(archiveWorkspace.mock.calls).toEqual(
          serverState === "unmapped workspace" || serverState === "missing pane"
            ? []
            : [[workspaceId, expect.any(String)]],
        );
        expect(archiveMissingAgent).toHaveBeenCalledWith("agent-1", workspaceId);
        expect(run).not.toHaveBeenCalled();
        expect(manager.cancelledAgentIds).toEqual([]);
        expect(manager.archivedAgentIds).toEqual([]);
        expect(storage.records.get("sibling")).toEqual(sibling);
        const saved = JSON.parse(await readFile(path.join(home, "tmux-topology.json"), "utf8"));
        expect(
          saved.placements.map((placement: { workspaceId: string }) => placement.workspaceId),
        ).toEqual(serverState === "missing pane" ? [workspaceId] : []);
        expect(
          saved.agents.map(([, agent]: [string, { agentId: string }]) => agent.agentId),
        ).toEqual(serverState === "missing pane" ? ["sibling"] : []);
        if (serverState === "replacement server") {
          expect(replacement.panes).toHaveLength(1);
          expect(replacement.panes[0]?.id).toBe("%1");
        }
      } finally {
        await removeTempDir(home);
      }
    },
  );

  test("normalizes metadata updates and rejects empty updates", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", storedAgent("agent-1"));
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(
      updateAgentCommand(
        { agentManager: manager },
        {
          agentId: "agent-1",
          name: "  Renamed agent  ",
          labels: { team: "infra" },
        },
      ),
    ).resolves.toEqual({ accepted: true, error: null });
    await expect(
      updateAgentCommand({ agentManager: manager }, { agentId: "agent-1", name: "   " }),
    ).resolves.toEqual({
      accepted: false,
      error: "Nothing to update (provide name and/or labels)",
    });

    expect(storage.upserts).toHaveLength(0);
    expect(manager.metadataUpdates).toEqual([
      {
        agentId: "agent-1",
        updates: {
          title: "Renamed agent",
          labels: { team: "infra" },
        },
      },
    ]);
  });

  test("detaches an agent by clearing only the parent relationship", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", {
      ...storedAgent("agent-1"),
      labels: {
        [PARENT_AGENT_ID_LABEL]: "parent-agent",
        team: "infra",
      },
    });
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(detachAgentCommand({ agentManager: manager }, "agent-1")).resolves.toEqual({
      agentId: "agent-1",
      live: false,
      previousParentAgentId: "parent-agent",
      record: {
        ...storedAgent("agent-1"),
        labels: { team: "infra" },
        updatedAt: "2026-05-10T10:30:00.000Z",
      },
    });

    expect(manager.detachedAgentIds).toEqual(["agent-1"]);
  });

  test("detach is accepted when the agent is already detached", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", storedAgent("agent-1"));
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(detachAgentCommand({ agentManager: manager }, "agent-1")).resolves.toEqual({
      agentId: "agent-1",
      live: false,
      previousParentAgentId: null,
      record: storedAgent("agent-1"),
    });
  });

  test("sets an agent mode and returns the accepted mode", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(
      setAgentModeCommand({ agentManager: manager }, { agentId: "agent-1", modeId: "plan" }),
    ).resolves.toEqual({ modeId: "plan", notice: null });

    expect(manager.modeUpdates).toEqual([{ agentId: "agent-1", modeId: "plan" }]);
  });
});

function managedAgent(
  id: string,
  lifecycle: LifecycleAgentSnapshot["lifecycle"],
): LifecycleAgentSnapshot {
  return {
    id,
    cwd: "/workspace/project",
    lifecycle,
  };
}

function storedAgent(id: string): StoredAgentRecord {
  return {
    id,
    provider: "codex",
    cwd: "/workspace/project",
    createdAt: "2026-05-10T09:00:00.000Z",
    updatedAt: "2026-05-10T09:00:00.000Z",
    labels: {},
    lastStatus: "closed",
    config: null,
    persistence: null,
    archivedAt: null,
  };
}
