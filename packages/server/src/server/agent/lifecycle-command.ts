import type { Logger } from "pino";
import { getTmuxTopology } from "../tmux-topology.js";

import {
  AgentRunCancellationError,
  type AgentRunCancellationResult,
  type ManagedAgent,
  type AgentConfigPatch,
  type ApplyAgentConfigOptions,
} from "./agent-manager.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type { AgentProvider, AgentProviderNotice } from "./agent-sdk-types.js";
import type { DaemonCaller } from "../authorization/index.js";

export type LifecycleAgentSnapshot = Pick<ManagedAgent, "id" | "cwd" | "lifecycle" | "internal">;

export interface LifecycleAgentManager {
  getAgent(agentId: string): LifecycleAgentSnapshot | null;
  hasInFlightRun(agentId: string): boolean;
  cancelAgentRun(agentId: string): Promise<AgentRunCancellationResult>;
  awaitArchiveBefore(agentId: string): Promise<void>;
  archiveAgentForClient(
    agentId: string,
    options?: { actorAgentId?: string; caller?: DaemonCaller; admitted?: ReadonlySet<string> },
  ): Promise<{ archivedAt: string }>;
  closeAgent(agentId: string, options?: { caller?: DaemonCaller }): Promise<void>;
  setLabels(agentId: string, labels: Record<string, string>): Promise<void>;
  detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }>;
  notifyAgentState(agentId: string): void;
  applyAgentConfig(
    agentId: string,
    patch: AgentConfigPatch,
    options?: ApplyAgentConfigOptions,
  ): Promise<AgentProviderNotice | null>;
  updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void>;
}

export interface LifecycleAgentStorage {
  get(agentId: string): Promise<StoredAgentRecord | null>;
  upsert(record: StoredAgentRecord): Promise<void>;
}

export interface AgentLifecycleCommandDependencies {
  agentManager: LifecycleAgentManager;
  agentStorage: LifecycleAgentStorage;
  logger: Logger;
  topology?: NonNullable<ReturnType<typeof getTmuxTopology>>;
}

export interface CancelAgentRunResult {
  agent: LifecycleAgentSnapshot;
  cancelled: boolean;
}

interface RequestedAgentRunCancellation extends CancelAgentRunResult {
  cancellation: AgentRunCancellationResult;
}

async function requestAgentRunCancellation(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager" | "logger">,
  agentId: string,
): Promise<RequestedAgentRunCancellation> {
  const { agentManager, logger } = dependencies;
  const agent = agentManager.getAgent(agentId);
  if (!agent) {
    logger.trace({ agentId }, "cancelAgentRunCommand: agent not found");
    throw new Error(`Agent ${agentId} not found`);
  }

  const hasInFlightRun = agentManager.hasInFlightRun(agentId);
  if (!hasInFlightRun) {
    logger.trace(
      { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
      "cancelAgentRunCommand: skipping because agent is not running",
    );
    return { agent, cancelled: false, cancellation: { status: "not_running" } };
  }

  logger.debug(
    { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
    "cancelAgentRunCommand: interrupting",
  );
  const startedAt = Date.now();
  const cancellation = await agentManager.cancelAgentRun(agentId);
  logger.debug(
    { agentId, cancellation: cancellation.status, durationMs: Date.now() - startedAt },
    "cancelAgentRunCommand: cancelAgentRun completed",
  );

  return {
    agent,
    cancelled: cancellation.status === "settled",
    cancellation,
  };
}

export async function cancelAgentRunCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager" | "logger">,
  agentId: string,
): Promise<CancelAgentRunResult> {
  const result = await requestAgentRunCancellation(dependencies, agentId);
  if (result.cancellation.status === "refused") {
    dependencies.logger.warn(
      { agentId },
      "cancelAgentRunCommand: reported running but no active run was cancelled",
    );
    throw new AgentRunCancellationError(agentId, "stop", result.cancellation);
  }

  return { agent: result.agent, cancelled: result.cancelled };
}

export interface ArchiveAgentResult {
  agentId: string;
  archivedAt: string;
  /** Null for an internal agent, which is closed and leaves no record behind. */
  record: StoredAgentRecord | null;
}

interface ArchivePlan {
  tmuxClosed: boolean;
}

async function retireTopologyGhost(
  topology: NonNullable<ReturnType<typeof getTmuxTopology>>,
  prior: StoredAgentRecord | null,
  agentId: string,
  historyOnly: boolean,
): Promise<boolean> {
  if (prior?.provider !== "pi") return false;
  const workspaceId = prior.workspaceId ?? undefined;
  if (!historyOnly && (await topology.archiveUnmappedAgent(agentId, workspaceId))) return true;
  return (await topology.retireSupersededAgent(agentId, workspaceId)) === true;
}

async function prepareArchive(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
): Promise<ArchivePlan> {
  const topology = dependencies.topology ?? getTmuxTopology();
  const prior = topology ? await dependencies.agentStorage.get(agentId) : null;
  const historyId = prior?.labels?.["pi.independentHistory"];
  const historyOnly =
    typeof historyId === "string" &&
    historyId.length > 0 &&
    prior?.persistence?.nativeHandle === `independent:${historyId}:${agentId}`;
  const ghostRetired = topology
    ? await retireTopologyGhost(topology, prior, agentId, historyOnly)
    : false;
  const liveAgent = dependencies.agentManager.getAgent(agentId);
  if (liveAgent && !ghostRetired) {
    const { cancellation } = await requestAgentRunCancellation(dependencies, agentId);
    if (cancellation.status !== "settled" && cancellation.status !== "not_running")
      throw new AgentRunCancellationError(agentId, "archive", cancellation);
  }
  const tmuxClosed =
    ghostRetired ||
    (prior?.provider === "pi" &&
      (await topology?.closeAgent(agentId, prior.workspaceId ?? undefined, historyOnly)));
  return { tmuxClosed: !!tmuxClosed };
}

async function archivePlannedAgent(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
  plan: ArchivePlan,
  options?: { actorAgentId?: string; caller?: DaemonCaller },
): Promise<ArchiveAgentResult> {
  if (plan.tmuxClosed) {
    // Topology retires only the confirmed missing owner; other pane children remain untouched.
    const record = await dependencies.agentStorage.get(agentId);
    if (!record) throw new Error(`Agent not found in storage after archive: ${agentId}`);
    if (!record.archivedAt) throw new Error(`Agent missing archivedAt after archive: ${agentId}`);
    return { agentId, archivedAt: record.archivedAt, record };
  }
  const { archivedAt } = await dependencies.agentManager.archiveAgentForClient(agentId, {
    ...options,
    admitted: new Set([agentId]),
  });
  const record = await dependencies.agentStorage.get(agentId);
  return { agentId, archivedAt, record };
}

export async function archiveAgentCommand(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
  options?: { actorAgentId?: string; caller?: DaemonCaller },
): Promise<ArchiveAgentResult> {
  await dependencies.agentManager.awaitArchiveBefore(agentId);
  const plan = await prepareArchive(dependencies, agentId);
  return archivePlannedAgent(dependencies, agentId, plan, options);
}

export async function closeAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
  options?: { caller?: DaemonCaller },
): Promise<void> {
  if (await getTmuxTopology()?.closeAgent(agentId)) return;
  await dependencies.agentManager.closeAgent(agentId, options);
}

export interface UpdateAgentResult {
  accepted: boolean;
  error: string | null;
}

export async function updateAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  input: {
    agentId: string;
    name?: string;
    labels?: Record<string, string>;
  },
): Promise<UpdateAgentResult> {
  const title = input.name?.trim();
  const labels = input.labels && Object.keys(input.labels).length > 0 ? input.labels : undefined;

  if (!title && !labels) {
    return {
      accepted: false,
      error: "Nothing to update (provide name and/or labels)",
    };
  }

  await dependencies.agentManager.updateAgentMetadata(input.agentId, {
    ...(title ? { title } : {}),
    ...(labels ? { labels } : {}),
  });

  return {
    accepted: true,
    error: null,
  };
}

export interface DetachAgentResult {
  agentId: string;
  record: StoredAgentRecord;
  live: boolean;
  previousParentAgentId: string | null;
}

export async function detachAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
): Promise<DetachAgentResult> {
  const result = await dependencies.agentManager.detachAgent(agentId);
  return {
    agentId,
    ...result,
  };
}

export async function setAgentModeCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  input: {
    agentId: string;
    modeId: string;
    expectedProvider?: AgentProvider;
  },
): Promise<{ modeId: string; notice: AgentProviderNotice | null }> {
  const notice = await dependencies.agentManager.applyAgentConfig(
    input.agentId,
    { modeId: input.modeId },
    input.expectedProvider ? { expectedProvider: input.expectedProvider } : undefined,
  );
  return { modeId: input.modeId, notice };
}
