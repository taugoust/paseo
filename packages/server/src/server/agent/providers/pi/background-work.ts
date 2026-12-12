import { MAX_WEBSOCKET_MESSAGE_BYTES } from "@getpaseo/protocol/websocket-message-limit";
import type { AgentBackgroundWorkInput } from "../../background-work/index.js";

export const PI_BACKGROUND_WORK_PREFIX = "PI_BACKGROUND_WORK_V1:";

export interface PiBackgroundWorkSnapshot {
  sessionId: string;
  runtimeEpoch: string;
  items: AgentBackgroundWorkInput[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseItem(value: unknown): AgentBackgroundWorkInput | undefined {
  if (!isRecord(value)) return undefined;
  const allowedKeys = new Set(["id", "kind", "description", "command", "canStop"]);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) return undefined;
  if (
    !nonEmptyString(value.id) ||
    !nonEmptyString(value.kind) ||
    !(value.description === null || typeof value.description === "string") ||
    (value.command !== undefined && typeof value.command !== "string") ||
    (value.canStop !== undefined && typeof value.canStop !== "boolean")
  )
    return undefined;
  return {
    id: value.id,
    kind: value.kind,
    description: value.description,
    ...(value.command === undefined ? {} : { command: value.command }),
  };
}

export function parsePiBackgroundWorkSnapshot(
  message: string,
  sessionId: string,
): PiBackgroundWorkSnapshot | undefined {
  if (
    !message.startsWith(PI_BACKGROUND_WORK_PREFIX) ||
    Buffer.byteLength(message, "utf8") > MAX_WEBSOCKET_MESSAGE_BYTES
  )
    return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(message.slice(PI_BACKGROUND_WORK_PREFIX.length));
  } catch {
    return undefined;
  }
  if (
    !isRecord(raw) ||
    raw.sessionId !== sessionId ||
    !nonEmptyString(raw.runtimeEpoch) ||
    !Array.isArray(raw.items)
  )
    return undefined;
  const items = raw.items.map(parseItem);
  if (items.some((item) => item === undefined)) return undefined;
  return { sessionId, runtimeEpoch: raw.runtimeEpoch, items: items as AgentBackgroundWorkInput[] };
}
