import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLIENT_DIAG_EVENTS,
  sanitizeDiagField,
  type ClientDiagEvent,
} from "./client-diag";

export type ClientDiagRecordInput = {
  event: ClientDiagEvent;
  detail: string;
  ua: string;
  classifiedAs?: string;
  action?: string;
  path?: string;
  nowMs?: number;
};

export type ClientDiagRecord = {
  ts: string;
  event: ClientDiagEvent;
  detail: string;
  ua: string;
  classifiedAs?: string;
  action?: string;
  path?: string;
};

const VALID_EVENT_SET = new Set<string>(CLIENT_DIAG_EVENTS);

export function isValidClientDiagEvent(value: unknown): value is ClientDiagEvent {
  return typeof value === "string" && VALID_EVENT_SET.has(value);
}

/**
 * Resolves the persistent JSONL diagnostic log path OUTSIDE `app/` so deployments
 * never overwrite logs. Defaults to `~/veritas-data/client-diag.jsonl` unless
 * `VERITAS_CLIENT_DIAG_PATH` (or an explicit override) is set.
 */
export function resolveClientDiagLogPath(explicitPath?: string): string {
  const chosen = explicitPath?.trim() || process.env.VERITAS_CLIENT_DIAG_PATH?.trim();
  if (chosen) return path.resolve(chosen);
  return path.join(os.homedir(), "veritas-data", "client-diag.jsonl");
}

export function appendClientDiagRecord(
  input: ClientDiagRecordInput,
  explicitPath?: string
): { written: boolean; filePath: string; record: ClientDiagRecord } {
  const record: ClientDiagRecord = {
    ts: new Date(input.nowMs ?? Date.now()).toISOString(),
    event: input.event,
    detail: sanitizeDiagField(input.detail, 1200),
    ua: sanitizeDiagField(input.ua, 400),
    ...(input.classifiedAs
      ? { classifiedAs: sanitizeDiagField(input.classifiedAs, 128) }
      : {}),
    ...(input.action ? { action: sanitizeDiagField(input.action, 128) } : {}),
    ...(input.path ? { path: sanitizeDiagField(input.path, 128) } : {}),
  };

  const line = JSON.stringify(record);
  console.info("[veritas-client-diag]", line);

  const filePath = resolveClientDiagLogPath(explicitPath);
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${line}\n`, "utf8");
    return { written: true, filePath, record };
  } catch (err) {
    console.warn("[veritas-client-diag] file append failed", filePath, err);
    return { written: false, filePath, record };
  }
}
