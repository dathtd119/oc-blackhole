// Persisted per-model cooldowns after retryable errors.
//
// Keys are `stage/provider/model`; expiry is `now + cooldownHours`. The map
// survives restarts (written under the blackhole root, atomic temp+rename). A
// non-retryable error NEVER records a cooldown — the candidate is just
// skipped for that run. The session model is never placed on cooldown (the
// callers in models.ts guard that). Cooldowns are advisory: a lost write only
// means a rate-limited model is retried once before its window expires.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { blackholeRoot } from "./ledger.ts";
import type { MemoryStage } from "./types.ts";

export interface CooldownEntry {
  until: string; // ISO 8601
  reason: string;
  stage: MemoryStage;
}

export type CooldownMap = Record<string, CooldownEntry>;

/** The stage/provider/model cooldown key. */
export function cooldownKey(stage: MemoryStage, provider: string, model: string): string {
  return `${stage}/${provider}/${model}`;
}

function cooldownPath(): string {
  return join(blackholeRoot(), "cooldowns.json");
}

function readMap(): CooldownMap {
  const path = cooldownPath();
  if (!existsSync(path)) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!raw || typeof raw !== "object") return {};
    const out: CooldownMap = {};
    for (const [key, value] of Object.entries(raw)) {
      const v = value as Partial<CooldownEntry>;
      if (v && typeof v === "object" && typeof v.until === "string") {
        out[key] = {
          until: v.until,
          reason: typeof v.reason === "string" ? v.reason : "",
          stage: (v.stage === "observer" || v.stage === "reflector" || v.stage === "dropper")
            ? v.stage
            : "observer",
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(map: CooldownMap): void {
  const path = cooldownPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    return;
  }
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, "utf-8");
    renameSync(tmp, path);
  } catch {
    /* best-effort: cooldowns are advisory */
  }
}

/** Active cooldown entry for a key (expired entries are lazily cleaned), or undefined. */
export function getCooldown(
  stage: MemoryStage,
  provider: string,
  model: string,
  now: Date = new Date(),
): CooldownEntry | undefined {
  const key = cooldownKey(stage, provider, model);
  const map = readMap();
  const entry = map[key];
  if (!entry) return undefined;
  const until = new Date(entry.until);
  if (isNaN(until.getTime()) || now >= until) {
    delete map[key];
    writeMap(map);
    return undefined;
  }
  return entry;
}

/**
 * Record a cooldown that expires `cooldownHours` from now. It only ever extends: an active, longer
 * cooldown is never shortened by a later (e.g. transient, 5 min) one.
 */
export function recordCooldown(
  stage: MemoryStage,
  provider: string,
  model: string,
  cooldownHours: number,
  reason: string,
): void {
  if (cooldownHours <= 0) return;
  const untilMs = Date.now() + cooldownHours * 3_600_000;
  const map = readMap();
  const key = cooldownKey(stage, provider, model);
  const existing = map[key] ? new Date(map[key]!.until).getTime() : NaN;
  if (Number.isFinite(existing) && existing >= untilMs) return;
  map[key] = { until: new Date(untilMs).toISOString(), reason, stage };
  writeMap(map);
}

/** Drop expired entries; returns the surviving active cooldowns. */
export function expireCooldowns(now: Date = new Date()): CooldownMap {
  const map = readMap();
  let changed = false;
  for (const [key, entry] of Object.entries(map)) {
    const until = new Date(entry.until);
    if (isNaN(until.getTime()) || now >= until) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) writeMap(map);
  return map;
}

/** All currently-active cooldowns (expired entries removed first). */
export function activeCooldowns(now: Date = new Date()): CooldownMap {
  return expireCooldowns(now);
}