import type { AgentTimelineItem, ToolCallTimelineItem } from "./agent-sdk-types.js";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import { isLikelyExternalToolName } from "@getpaseo/protocol/tool-name-normalization";
import { legacyAgentNotificationToolCall } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import { buildToolCallDisplayModel } from "@getpaseo/protocol/tool-call-display";
import {
  isAssistantStreamInterruption,
  projectTimelineRows,
  type ProjectedTimelineRow,
} from "./timeline-projection.js";
import type { TimelineHead, TimelineWalkBackOptions } from "./timeline/index.js";

const DEFAULT_MAX_ITEMS = 0;
const MAX_TOOL_INPUT_CHARS = 400;
const MAX_TOOL_SUMMARY_CHARS = 200;
export const MAX_FORK_CONTEXT_CHARS = 100_000;
const MAX_FORK_METADATA_CHARS = 1_000;
const FORK_HISTORY_OMITTED = "[Earlier chat history omitted]\n";
// A fork copies only these kinds.
const FORK_CONTEXT_KINDS: readonly AgentTimelineItem["type"][] = [
  "user_message",
  "assistant_message",
  "tool_call",
];

interface ActivityCuratorOptions {
  includeErrorNotifications?: boolean;
  maxItems?: number;
  labelAssistantMessages?: boolean;
  includeKinds?: readonly AgentTimelineItem["type"][];
  includeExternalToolInput?: boolean;
}

export interface ActivityEntry {
  text: string;
}

type TextAgentAttachment = Extract<AgentAttachment, { type: "text" }>;

function activityEntry(text: string): ActivityEntry {
  return { text };
}

function appendTextEntry(
  entries: ActivityEntry[],
  item: Extract<AgentTimelineItem, { type: "assistant_message" | "reasoning" }>,
  options?: ActivityCuratorOptions,
) {
  const text = item.text.trim();
  if (!text) return;
  let prefix = options?.labelAssistantMessages ? "[Assistant] " : "";
  if (item.type === "reasoning") prefix = "[Thought] ";
  entries.push(activityEntry(`${prefix}${text}`));
}

function formatToolInputJson(input: unknown): string | null {
  if (input === undefined) {
    return null;
  }
  try {
    const encoded = JSON.stringify(input);
    if (!encoded) {
      return null;
    }
    if (encoded.length <= MAX_TOOL_INPUT_CHARS) {
      return encoded;
    }
    return `${encoded.slice(0, MAX_TOOL_INPUT_CHARS)}...`;
  } catch {
    return null;
  }
}

function formatToolSummary(summary: string | undefined): string | null {
  if (typeof summary !== "string") {
    return null;
  }
  const normalized = summary.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }
  if (normalized.length <= MAX_TOOL_SUMMARY_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_TOOL_SUMMARY_CHARS - 3)}...`;
}

function inputFromUnknownDetail(
  detail: Extract<AgentTimelineItem, { type: "tool_call" }>["detail"],
): unknown {
  return detail.type === "unknown" ? detail.input : undefined;
}

export function projectAgentActivityItems(
  items: readonly AgentTimelineItem[],
): AgentTimelineItem[] {
  const rows = items.map((item, index) => ({
    seq: index + 1,
    timestamp: "",
    item,
  }));
  return projectTimelineRows({ rows, mode: "projected" }).map((entry) => entry.item);
}

/** Counts transcript entries settled by each older page in a newest-first walk. */
export function createSettledActivityCounter(): (olderItems: AgentTimelineItem[]) => number {
  let open: AgentTimelineItem[] = [];
  let settled = 0;
  return (olderItems) => {
    const projected = projectAgentActivityItems(olderItems.concat(open));
    const oldest = projected.findIndex((item) => !isAssistantStreamInterruption(item));
    const type = projected[oldest]?.type;
    open =
      type === "assistant_message" || type === "reasoning" ? projected.slice(0, oldest + 1) : [];
    settled += projected.length - open.length;
    return settled;
  };
}

function shouldIncludeItem(item: AgentTimelineItem, options?: ActivityCuratorOptions): boolean {
  if (
    item.type === "notification" &&
    (!options?.includeErrorNotifications || item.level !== "error")
  ) {
    return false;
  }
  if (!options?.includeKinds) {
    return true;
  }
  return options.includeKinds.includes(item.type);
}

function formatToolCallEntry(
  item: Extract<AgentTimelineItem, { type: "tool_call" }>,
  options?: ActivityCuratorOptions,
): ActivityEntry {
  const inputJson = formatToolInputJson(inputFromUnknownDetail(item.detail));
  const display = buildToolCallDisplayModel({
    name: item.name,
    mcp: item.mcp,
    status: item.status,
    error: item.error,
    detail: item.detail,
    metadata: item.metadata,
  });
  const displayName = display.displayName;
  const summary = formatToolSummary(display.summary);
  if (
    (options?.includeExternalToolInput ?? true) &&
    (item.mcp !== undefined || isLikelyExternalToolName(item.name)) &&
    inputJson
  ) {
    return activityEntry(`[${displayName}] ${inputJson}`);
  }
  return activityEntry(summary ? `[${displayName}] ${summary}` : `[${displayName}]`);
}

function appendBody(entries: ActivityEntry[], text: string | undefined) {
  const body = text?.trim();
  if (body) entries.push(activityEntry(body));
}

function appendToolCallEntries(
  entries: ActivityEntry[],
  item: ToolCallTimelineItem,
  options?: ActivityCuratorOptions,
) {
  if (item.agentMessage?.event === "message") {
    const sender = item.agentMessage.sender;
    entries.push(activityEntry(`[Message received] ${sender.title ?? sender.id}`));
    appendBody(entries, item.agentMessage.text);
    return;
  }
  const legacy = item.agentMessage ? legacyAgentNotificationToolCall(item.agentMessage) : null;
  const call = legacy ? { ...item, ...legacy } : item;
  entries.push(formatToolCallEntry(call, options));
  // A prompt the daemon delivered is read in full, like a person's prompt.
  if (isTimelineTurnTrigger(call) && call.detail.type === "plain_text")
    appendBody(entries, call.detail.text);
}

export function curateProjectedActivityEntries(
  items: readonly AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): ActivityEntry[] {
  if (items.length === 0) {
    return [];
  }

  const maxItems = options?.maxItems ?? DEFAULT_MAX_ITEMS;
  const recentItems = maxItems > 0 && items.length > maxItems ? items.slice(-maxItems) : items;

  const entries: ActivityEntry[] = [];

  for (const item of recentItems) {
    if (!shouldIncludeItem(item, options)) {
      continue;
    }

    switch (item.type) {
      case "user_message":
        entries.push(activityEntry(`[User] ${item.text.trim()}`));
        break;
      case "assistant_message":
      case "reasoning":
        appendTextEntry(entries, item, options);
        break;
      case "tool_call":
        appendToolCallEntries(entries, item, options);
        break;
      case "todo":
        entries.push(activityEntry("[Tasks]"));
        for (const entry of item.items) {
          const checkbox = entry.completed ? "[x]" : "[ ]";
          const text = `- ${checkbox} ${entry.text}`;
          entries.push(activityEntry(text));
        }
        break;
      case "notification":
      case "error":
        entries.push(activityEntry(`[Error] ${item.message}`));
        break;
      case "compaction":
        // A compaction opens a marker when it starts and closes it when it ends.
        if (item.status === "completed") entries.push(activityEntry("[Compacted]"));
        break;
      case "provider_switch":
        entries.push(
          activityEntry(`[Switched provider: ${item.fromProvider} -> ${item.toProvider}]`),
        );
        break;
    }
  }

  return entries;
}

function curateAgentActivityEntries(
  timeline: AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): ActivityEntry[] {
  const collapsed = projectAgentActivityItems(timeline);
  return curateProjectedActivityEntries(collapsed, options);
}

/**
 * Convert normalized agent timeline items into a concise text summary.
 */
export function curateAgentActivity(
  timeline: AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): string {
  const entries = curateAgentActivityEntries(timeline, options);
  return entries.length > 0
    ? entries.map((entry) => entry.text).join("\n")
    : "No activity to display.";
}

export function summarizeAgentActivity(timeline: AgentTimelineItem[], limit?: number) {
  const projected = projectAgentActivityItems(timeline);
  const selected = limit && limit > 0 ? projected.slice(-limit) : projected;
  const totalProjected = projected.length;
  const shownProjected = selected.length;
  const noun = totalProjected === 1 ? "activity" : "activities";
  const countHeader =
    limit && shownProjected < totalProjected
      ? `Showing ${shownProjected} of ${totalProjected} ${noun} (limited to ${limit})`
      : `Showing all ${totalProjected} ${noun}`;
  return {
    updateCount: timeline.length,
    content: `${countHeader}\n\n${curateAgentActivity(selected)}`,
  };
}

export const DEFAULT_AGENT_ACTIVITY_LIMIT = 200;
const AGENT_ACTIVITY_WALK_BATCH_SIZE = 200;

export function normalizeAgentActivityLimit(limit: number | undefined): number {
  return limit !== undefined && Number.isFinite(limit) && Math.floor(limit) > 0
    ? Math.floor(limit)
    : DEFAULT_AGENT_ACTIVITY_LIMIT;
}

function formatActivityEntries(entries: readonly ActivityEntry[]): string {
  return entries.length > 0
    ? entries.map((entry) => entry.text).join("\n")
    : "No activity to display.";
}

function formatActivityCountHeader(input: {
  shownProjected: number;
  totalProjected?: number;
  hasOlder: boolean;
  limit: number;
}): string {
  const { shownProjected, totalProjected, hasOlder, limit } = input;
  if (totalProjected !== undefined) {
    const noun = totalProjected === 1 ? "activity" : "activities";
    return shownProjected < totalProjected
      ? `Showing ${shownProjected} of ${totalProjected} ${noun} (limited to ${limit})`
      : `Showing all ${totalProjected} ${noun}`;
  }
  const noun = shownProjected === 1 ? "activity" : "activities";
  return hasOlder
    ? `Showing latest ${shownProjected} ${noun} (limited to ${limit}; older activities exist)`
    : `Showing all ${shownProjected} ${noun}`;
}

export function formatRecentAgentActivity(input: {
  items: readonly AgentTimelineItem[];
  hasOlder: boolean;
  totalProjected?: number;
  limit: number;
}): { updateCount?: number; content: string } {
  const shownProjected = input.items.length;
  let exactTotal: number | undefined;
  if (input.totalProjected !== undefined) {
    exactTotal = Math.max(input.totalProjected, shownProjected);
  } else if (!input.hasOlder) {
    exactTotal = shownProjected;
  }
  const countHeader = formatActivityCountHeader({
    shownProjected,
    totalProjected: exactTotal,
    hasOlder: input.hasOlder,
    limit: input.limit,
  });
  return {
    ...(exactTotal !== undefined ? { updateCount: exactTotal } : {}),
    content: `${countHeader}\n\n${formatActivityEntries(curateProjectedActivityEntries(input.items))}`,
  };
}

export async function summarizeRecentAgentActivity(input: {
  head: Pick<TimelineHead, "size" | "epoch" | "retirementCount">;
  walkBack: (options?: TimelineWalkBackOptions) => AsyncIterable<ProjectedTimelineRow>;
  limit?: number;
}): Promise<{ updateCount: number; content: string }> {
  const limit = normalizeAgentActivityLimit(input.limit);
  const collected: ProjectedTimelineRow[] = [];
  const walkOptions: TimelineWalkBackOptions = {
    batchSize: Math.min(limit, AGENT_ACTIVITY_WALK_BATCH_SIZE),
    expected: { epoch: input.head.epoch, retirementCount: input.head.retirementCount },
  };
  for await (const row of input.walkBack(walkOptions)) {
    collected.push(row);
    if (collected.length >= limit) break;
  }
  collected.reverse();
  const formatted = formatRecentAgentActivity({
    items: collected.map((row) => row.item),
    hasOlder: collected.length < input.head.size,
    totalProjected: input.head.size,
    limit,
  });
  return { updateCount: input.head.size, content: formatted.content };
}

interface ForkCursorBoundary {
  timelineEpoch: string;
  cursor: { epoch: string; seq: number };
}

function selectForkContextRows(input: {
  rows: readonly AgentTimelineRow[];
  cursorBoundary?: ForkCursorBoundary | null;
  boundaryMessageId?: string | null;
}): {
  items: AgentTimelineItem[];
  boundaryCursor: { epoch: string; seq: number } | null;
  boundaryMessageId: string | null;
  sourceEntryReference: { messageId?: string; callId?: string } | null;
} {
  const projectedRows = projectTimelineRows({ rows: input.rows, mode: "projected" });
  const boundaryCursor = input.cursorBoundary?.cursor ?? null;
  const boundaryMessageId = input.boundaryMessageId?.trim() || null;
  if (!boundaryCursor && !boundaryMessageId) {
    return {
      items: projectedRows.map((entry) => entry.item),
      boundaryCursor: null,
      boundaryMessageId: null,
      sourceEntryReference: null,
    };
  }

  if (
    input.cursorBoundary &&
    input.cursorBoundary.cursor.epoch !== input.cursorBoundary.timelineEpoch
  ) {
    throw new Error("Selected timeline position is no longer available.");
  }
  const boundaryIndex = boundaryCursor
    ? projectedRows.findIndex((row) => row.seqEnd === boundaryCursor.seq)
    : projectedRows.findLastIndex(
        (row) => row.item.type === "assistant_message" && row.item.messageId === boundaryMessageId,
      );
  if (boundaryIndex < 0) {
    throw new Error(
      boundaryCursor
        ? "Selected timeline position is no longer available."
        : "Selected assistant message is no longer available.",
    );
  }
  const boundarySeq = projectedRows[boundaryIndex].seqEnd;
  // Only tool calls and plugin cards fold later updates into an earlier row, and a fork doesn't
  // copy plugin cards. So the only row that spans the checkpoint and still reaches the fork is a
  // tool call.
  const items = projectedRows.flatMap((row) => {
    if (row.seqEnd <= boundarySeq) return [row.item];
    if (row.seqStart > boundarySeq || row.item.type !== "tool_call") return [];
    return [toolCallAtCheckpoint(row.item)];
  });

  const boundaryItem = projectedRows[boundaryIndex]!.item;
  let sourceEntryReference: { messageId?: string; callId?: string } = {};
  if (boundaryItem.type === "user_message" || boundaryItem.type === "assistant_message") {
    if (boundaryItem.messageId) {
      sourceEntryReference = { messageId: boundaryItem.messageId };
    }
  } else if (boundaryItem.type === "tool_call") {
    sourceEntryReference = { callId: boundaryItem.callId };
  }

  return { items, boundaryCursor, boundaryMessageId, sourceEntryReference };
}

/**
 * A tool call that started before the checkpoint and changed after it, such as background work
 * that outlives a reply. The projection keeps only its latest payload, so the fork copies it as
 * still running.
 */
function toolCallAtCheckpoint(item: ToolCallTimelineItem): ToolCallTimelineItem {
  return { ...item, status: "running", error: null };
}

function trimContextMetadata(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, MAX_FORK_METADATA_CHARS) : null;
}

function buildForkContextText(input: {
  body: string;
  agentTitle?: string | null;
  cwd?: string | null;
  sourceAgentId?: string | null;
  sourcePiSessionId?: string | null;
  sourcePiEntryId?: string | null;
}): string {
  const header = ["Chat history from a previous Paseo agent."];
  const agentTitle = trimContextMetadata(input.agentTitle);
  const cwd = trimContextMetadata(input.cwd);
  const sourceAgentId = trimContextMetadata(input.sourceAgentId);
  const sourcePiSessionId = trimContextMetadata(input.sourcePiSessionId);
  const sourcePiEntryId = trimContextMetadata(input.sourcePiEntryId);
  if (agentTitle) {
    header.push(`Source agent: ${agentTitle}`);
  }
  if (cwd) {
    header.push(`Source directory: ${cwd}`);
  }
  if (sourceAgentId) {
    header.push(`Source agent ID: ${sourceAgentId}`);
  }
  if (sourcePiSessionId) {
    header.push(`Source Pi session ID: ${sourcePiSessionId}`);
  }
  if (sourcePiEntryId) {
    header.push(`Source Pi entry ID: ${sourcePiEntryId}`);
  }
  return `<chat-history-summary>\n${header.join("\n")}\n\n${input.body}\n</chat-history-summary>`;
}

function fitForkContextEntries(entries: ActivityEntry[], budget: number): string {
  const length = entries.reduce((total, entry) => total + entry.text.length + 1, -1);
  if (length <= budget) return entries.map((entry) => entry.text).join("\n");

  const selected: string[] = [];
  let remaining = budget - FORK_HISTORY_OMITTED.length;
  for (let index = entries.length - 1; index >= 0; index--) {
    const text = entries[index]!.text;
    const size = text.length + (selected.length > 0 ? 1 : 0);
    if (size > remaining) {
      if (selected.length === 0) {
        const marker = "\n[Message truncated]\n";
        const available = remaining - marker.length;
        const head = Math.ceil(available / 2);
        selected.push(text.slice(0, head) + marker + text.slice(-(available - head)));
      }
      break;
    }
    selected.push(text);
    remaining -= size;
  }
  return FORK_HISTORY_OMITTED + selected.toReversed().join("\n");
}

export function buildAgentForkContextAttachment(input: {
  rows: readonly AgentTimelineRow[];
  cursorBoundary?: ForkCursorBoundary | null;
  boundaryMessageId?: string | null;
  agentTitle?: string | null;
  cwd?: string | null;
  sourceAgentId?: string | null;
  sourcePiSessionId?: string | null;
  sourcePiEntryId?: string | null;
}): {
  attachment: TextAgentAttachment;
  itemCount: number;
  boundaryCursor: { epoch: string; seq: number } | null;
  boundaryMessageId: string | null;
  sourceEntryReference: { messageId?: string; callId?: string } | null;
} {
  const selected = selectForkContextRows({
    rows: input.rows,
    cursorBoundary: input.cursorBoundary,
    boundaryMessageId: input.boundaryMessageId,
  });
  const entries = curateProjectedActivityEntries(selected.items, {
    maxItems: 0,
    labelAssistantMessages: true,
    includeKinds: FORK_CONTEXT_KINDS,
    includeExternalToolInput: false,
  });
  const metadata = {
    agentTitle: input.agentTitle,
    cwd: input.cwd,
    sourceAgentId: input.sourceAgentId,
    sourcePiSessionId: input.sourcePiSessionId,
    sourcePiEntryId: input.sourcePiEntryId,
  };
  const budget = MAX_FORK_CONTEXT_CHARS - buildForkContextText({ body: "", ...metadata }).length;
  const body =
    entries.length > 0 ? fitForkContextEntries(entries, budget) : "No chat history to display.";
  return {
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
      text: buildForkContextText({
        body,
        agentTitle: input.agentTitle,
        cwd: input.cwd,
        sourceAgentId: input.sourceAgentId,
        sourcePiSessionId: input.sourcePiSessionId,
        sourcePiEntryId: input.sourcePiEntryId,
      }),
    },
    itemCount: selected.items.length,
    boundaryCursor: selected.boundaryCursor,
    boundaryMessageId: selected.boundaryMessageId,
    sourceEntryReference: selected.sourceEntryReference,
  };
}
