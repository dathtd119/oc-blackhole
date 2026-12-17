// Memory section rendered for the `blackhole-memory` session instruction entry
// (shows up as <context key="blackhole-memory">...</context>).
// Budget: < injectionBudgetRatio x tokens freed by the last compaction, or a fixed cap when unknown.
// Order: reflections first (newest first), then observations (newest first); the oldest lines are
// trimmed first until the whole section fits.

import { createHash } from "node:crypto";
import { estimateTextTokens, SessionLedger } from "./ledger.ts";

export const ENTRY_KEY = "blackhole-memory";

export const PREFACE =
  "Observational memory of this session (kept across compaction). Reflections are durable facts; observations are timestamp-ordered evidence, newest first.";

export function budgetTokens(freedTokens: number | undefined, ratio: number, fallback: number): number {
  if (typeof freedTokens === "number" && Number.isFinite(freedTokens) && freedTokens > 0) {
    // strictly below ratio x freed
    const raw = freedTokens * ratio;
    return Math.max(0, Math.ceil(raw) - 1);
  }
  return Math.max(0, Math.floor(fallback));
}

/** Render the section, or "" when there is nothing (or nothing fits). */
export function renderMemory(ledger: SessionLedger, budget: number): string {
  const reflections = ledger.newestReflections();
  const all = ledger.newestObservations();
  const observations = [...all.filter((o) => o.pinned), ...all.filter((o) => !o.pinned)];
  if (reflections.length === 0 && observations.length === 0) return "";
  const lines: string[] = [];
  if (reflections.length > 0) {
    lines.push("[reflections]");
    for (const r of reflections) lines.push(`- ${r.text}`);
  }
  if (observations.length > 0) {
    lines.push("[observations]");
    for (const o of observations) lines.push(o.pinned ? `- [pinned] ${o.text}` : `- ${o.text}`);
  }
  while (lines.length > 0) {
    const candidate = `${PREFACE}\n${lines.join("\n")}`;
    if (estimateTextTokens(candidate) <= budget) return candidate;
    lines.pop();
    // drop an orphaned trailing header
    while (lines.length > 0 && /^\[(reflections|observations)\]$/.test(lines[lines.length - 1]!)) lines.pop();
  }
  return "";
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
