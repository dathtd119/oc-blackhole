// Small per-session runtime state persisted next to the ledger (<root>/<sessionID>/state.json).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionDir } from "./ledger.ts";
import type { RunRecord } from "./types.ts";

/**
 * Snapshot of the auto-compaction triggers, published to state.json for the OpenChamber panel (additive, absent in old files).
 * `idle.dueAt` is an absolute epoch ms (the idle timer's own due time); `idle.off` is the reason it will not fire.
 * `context` is the provider-measured usage at `at` (null = unknown or not Blackhole's trigger).
 */
export interface AutoCompactionInfo {
  at: number;
  mode: "blackhole" | "native";
  thresholdPct: number;
  /** Blackhole owns triggering (mode=blackhole and no host auto-compaction conflict). */
  owned: boolean;
  idle: { dueAt: number | null; off: string | null };
  context: { measured: number; limit: number } | null;
}

export interface SessionState {
  /** Auto-compaction snapshot for the panel (see AutoCompactionInfo). */
  autoCompaction?: AutoCompactionInfo;
  /** Per-session override of the global memory toggle (/blackhole-memory on|off). */
  memory?: boolean;
  /** Estimated tokens freed by the last compaction (summarized transcript minus summary). */
  lastFreedTokens?: number;
  lastCompactionAt?: number;
  /** Hash of the text last written to the instruction entry ("" = removed / never written). */
  injectedHash?: string;
  /** latest user message seq when /blackhole last ran (guard: refuse until a newer user message). */
  manualCompactUserSeq?: number;
  /** latest user message seq at the last compaction end (idle-TTL skips when no newer user message). */
  compactedAtUserSeq?: number;
  /** epoch ms of last idle-TTL compaction. */
  idleCompactedAt?: number;
  /** Last failed/cancelled compaction (cleared by the next successful one). */
  lastCompactionFailure?: { at: number; error: string };
  /** Why stages fired recently (max 10, oldest first); additive, absent in old files. */
  lastRuns?: RunRecord[];
}

export const MAX_LAST_RUNS = 10;

const path = (sessionID: string) => join(sessionDir(sessionID), "state.json");

export function readState(sessionID: string): SessionState {
  try {
    if (!existsSync(path(sessionID))) return {};
    const v = JSON.parse(readFileSync(path(sessionID), "utf-8"));
    return v && typeof v === "object" ? (v as SessionState) : {};
  } catch {
    return {};
  }
}

export function writeState(sessionID: string, state: SessionState): void {
  try {
    mkdirSync(sessionDir(sessionID), { recursive: true });
    const tmp = `${path(sessionID)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, "utf-8");
    renameSync(tmp, path(sessionID));
  } catch {
    /* best-effort */
  }
}

export function patchState(sessionID: string, patch: Partial<SessionState>): SessionState {
  const next = { ...readState(sessionID), ...patch };
  writeState(sessionID, next);
  return next;
}

/** Append a run record (keeps the newest MAX_LAST_RUNS). */
export function appendRun(sessionID: string, record: RunRecord): void {
  const prev = readState(sessionID).lastRuns;
  const runs = [...(Array.isArray(prev) ? prev : []), record].slice(-MAX_LAST_RUNS);
  patchState(sessionID, { lastRuns: runs });
}
