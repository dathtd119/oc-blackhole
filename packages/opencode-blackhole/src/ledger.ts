// Per-session ledger: observations, reflections, archived pool, and cursors,
// persisted atomically as one JSON document (ported from DSH om/ledger.ts).
//
// Atomicity contract: every mutation that must survive a crash is a single
// `commit()` that rewrites the whole document via temp-file + rename. The
// cursors live INSIDE the same document, so a committed ledger write always
// carries its cursors with it (idempotent processed cursors), and a crash
// leaves either the old or the new document — never a torn mix.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import type {
  LedgerDocument,
  Observation,
  PipelineCursors,
  Priority,
  Reflection,
} from "./types.ts";

/** Storage root: $BLACKHOLE_HOME, else $XDG_DATA_HOME/opencode/blackhole (default ~/.local/share/opencode/blackhole). */
export function blackholeRoot(): string {
  const env = process.env.BLACKHOLE_HOME;
  if (env && env.trim()) return env;
  const xdg = process.env.XDG_DATA_HOME;
  return join(xdg && xdg.trim() ? xdg : join(homedir(), ".local", "share"), "opencode", "blackhole");
}

/** Per-session storage directory. */
export function sessionDir(sessionId: string): string {
  return join(blackholeRoot(), sessionId);
}

/** The per-session ledger document path. */
export function ledgerPath(sessionId: string): string {
  return join(sessionDir(sessionId), "ledger.json");
}

/** Generate a 12-char hex id. */
export function newId(): string {
  return randomBytes(6).toString("hex");
}

/** Estimate heuristic tokens for a text string (chars/4, pi-compatible). */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function fileSig(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "missing";
  }
}

function emptyDocument(): LedgerDocument {
  return {
    version: 1,
    observations: [],
    archived: [],
    reflections: [],
    cursors: {},
  };
}

function isPriority(value: unknown): value is Priority {
  return value === "high" || value === "medium" || value === "low";
}

/** Defensive load: missing or corrupt documents fall back to empty. */
function readDocument(sessionId: string): LedgerDocument {
  const path = ledgerPath(sessionId);
  if (!existsSync(path)) return emptyDocument();
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!raw || typeof raw !== "object") return emptyDocument();
    const doc = raw as Partial<LedgerDocument>;
    if (doc.version !== 1) return emptyDocument();
    const observations = Array.isArray(doc.observations)
      ? doc.observations.filter(isObservation)
      : [];
    const archived = Array.isArray(doc.archived)
      ? doc.archived.filter(isObservation)
      : [];
    const reflections = Array.isArray(doc.reflections)
      ? doc.reflections.filter(isReflection)
      : [];
    const cursors = sanitizeCursors(doc.cursors);
    return { version: 1, observations, archived, reflections, cursors };
  } catch {
    return emptyDocument();
  }
}

function isObservation(value: unknown): value is Observation {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<Observation>;
  return (
    typeof v.id === "string" &&
    typeof v.timestamp === "number" &&
    isPriority(v.priority) &&
    typeof v.text === "string" &&
    Array.isArray(v.sourceSeqs) &&
    v.sourceSeqs.every((s) => typeof s === "number") &&
    typeof v.recordedAtSeq === "number"
  );
}

function isReflection(value: unknown): value is Reflection {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<Reflection>;
  return (
    typeof v.id === "string" &&
    typeof v.timestamp === "number" &&
    typeof v.text === "string" &&
    Array.isArray(v.sourceIds) &&
    v.sourceIds.every((s) => typeof s === "string")
  );
}

type CursorState = NonNullable<PipelineCursors["observer"]>["state"];

function sanitizeCursors(value: unknown): PipelineCursors {
  if (!value || typeof value !== "object") return {};
  const v = value as Partial<PipelineCursors>;
  const cursors: PipelineCursors = {};
  for (const stage of ["observer", "reflector", "dropper"] as const) {
    const c = v[stage];
    if (c && typeof c === "object") {
      const seq = (c as { seq?: unknown }).seq;
      const state = (c as { state?: unknown }).state;
      if (typeof seq === "number" && Number.isFinite(seq)) {
        cursors[stage] = {
          seq,
          state: typeof state === "string" ? (state as CursorState) : "initial",
        };
      }
    }
  }
  return cursors;
}

/**
 * In-memory ledger backed by an atomic on-disk document. All mutations happen
 * in memory; `commit()` persists document + cursors with one temp+rename.
 */
export class SessionLedger {
  private doc: LedgerDocument;
  /** In-memory authoritative cursors; `commit()` writes them with the document. */
  readonly cursors: PipelineCursors;

  /** mtime+size of the file at the last load/commit ("missing" when absent). */
  private sig: string;

  constructor(private readonly sessionId: string) {
    this.sig = fileSig(ledgerPath(sessionId));
    this.doc = readDocument(sessionId);
    this.cursors = this.doc.cursors;
  }

  /**
   * Re-read the document when another writer (another process, a test) changed the file since the last
   * load/commit. Cursors are replaced in place (the object identity is shared with callers).
   */
  reloadIfChanged(): boolean {
    const now = fileSig(ledgerPath(this.sessionId));
    if (now === this.sig) return false;
    this.sig = now;
    const doc = readDocument(this.sessionId);
    this.doc = doc;
    for (const k of Object.keys(this.cursors)) delete (this.cursors as Record<string, unknown>)[k];
    Object.assign(this.cursors, doc.cursors);
    return true;
  }

  get activeObservations(): readonly Observation[] {
    return this.doc.observations;
  }

  get archivedObservations(): readonly Observation[] {
    return this.doc.archived;
  }

  get reflections(): readonly Reflection[] {
    return this.doc.reflections;
  }

  /** Active observations newest-first (insertion order reversed). */
  newestObservations(): Observation[] {
    return [...this.doc.observations].reverse();
  }

  /** Reflections newest-first (insertion order reversed). */
  newestReflections(): Reflection[] {
    return [...this.doc.reflections].reverse();
  }

  observationById(id: string): Observation | undefined {
    return this.doc.observations.find((o) => o.id === id);
  }

  reflectionById(id: string): Reflection | undefined {
    return this.doc.reflections.find((r) => r.id === id);
  }

  allObservationIds(): Set<string> {
    return new Set(this.doc.observations.map((o) => o.id));
  }

  /** Observations recorded by an observer run whose coversUpTo exceeds `afterSeq`. */
  observationsSince(afterSeq: number): Observation[] {
    // Manual (user-added) observations never count as new work for the reflector gates.
    return this.doc.observations.filter((o) => o.source !== "manual" && o.recordedAtSeq > afterSeq);
  }

  /** Latest archived observations the user removed (newest removal first). */
  userRemoved(limit: number): Observation[] {
    return this.doc.archived
      .map((o, i) => ({ o, i }))
      .filter(({ o }) => o.removedBy === "user")
      .sort((a, b) => (b.o.removedAt ?? 0) - (a.o.removedAt ?? 0) || b.i - a.i)
      .slice(0, limit)
      .map(({ o }) => o);
  }

  /** Set/clear the pinned flag of an active observation. */
  setPinned(id: string, pinned: boolean): Observation | undefined {
    const o = this.observationById(id);
    if (!o) return undefined;
    if (pinned) o.pinned = true;
    else delete o.pinned;
    return o;
  }

  /** User removal: active -> archived with removedBy "user" (clears pinned). Never hard-deletes. */
  removeByUser(id: string, now: number): Observation | undefined {
    const removed = this.archiveObservation(id);
    if (!removed) return undefined;
    delete removed.pinned;
    removed.removedBy = "user";
    removed.removedAt = now;
    return removed;
  }

  /** Move an archived observation (any) back to the active pool. */
  restoreObservation(id: string): Observation | undefined {
    const index = this.doc.archived.findIndex((o) => o.id === id);
    if (index < 0) return undefined;
    const [restored] = this.doc.archived.splice(index, 1);
    delete restored!.removedBy;
    delete restored!.removedAt;
    this.doc.observations.push(restored!);
    return restored;
  }

  /** Add a user-authored observation. recordedAtSeq = observer cursor so no gate sees it as new. */
  addManual(item: { text: string; priority: Priority; pinned?: boolean }, now: number): Observation {
    const observation: Observation = {
      id: newId(),
      timestamp: now,
      priority: item.priority,
      text: item.text,
      sourceSeqs: [],
      recordedAtSeq: this.cursors.observer?.seq ?? 0,
      source: "manual",
    };
    if (item.pinned) observation.pinned = true;
    this.doc.observations.push(observation);
    return observation;
  }

  /** Change text and/or priority of an active observation, keeping its id. */
  editObservation(id: string, patch: { text?: string; priority?: Priority }): Observation | undefined {
    const o = this.observationById(id);
    if (!o) return undefined;
    if (patch.text !== undefined) o.text = patch.text;
    if (patch.priority !== undefined) o.priority = patch.priority;
    return o;
  }

  /** Heuristic tokens of the active observation pool. */
  activePoolTokens(): number {
    let total = 0;
    for (const o of this.doc.observations) total += estimateTextTokens(o.text);
    return total;
  }

  /** Insert new observations (assigning ids/timestamps); returns the added items. */
  addObservations(items: Omit<Observation, "id" | "timestamp">[]): Observation[] {
    const now = Date.now();
    const added: Observation[] = [];
    for (const item of items) {
      const observation: Observation = {
        ...item,
        id: newId(),
        timestamp: now,
      };
      this.doc.observations.push(observation);
      added.push(observation);
    }
    return added;
  }

  /** Insert new reflections; returns the added items. */
  addReflections(items: Omit<Reflection, "id" | "timestamp">[]): Reflection[] {
    const now = Date.now();
    const added: Reflection[] = [];
    for (const item of items) {
      const reflection: Reflection = {
        ...item,
        id: newId(),
        timestamp: now,
      };
      this.doc.reflections.push(reflection);
      added.push(reflection);
    }
    return added;
  }

  /**
   * Move one active observation to the archived pool (dropper tombstone).
   * Archived observations stay available to recall but leave the active pool.
   * Returns the archived observation, or undefined when the id is not active.
   */
  archiveObservation(id: string): Observation | undefined {
    const index = this.doc.observations.findIndex((o) => o.id === id);
    if (index < 0) return undefined;
    const [removed] = this.doc.observations.splice(index, 1);
    removed.sourceSeqs = [...removed.sourceSeqs];
    this.doc.archived.push(removed);
    return removed;
  }

  /**
   * The lowest-value active observation for deterministic pruning: lowest
   * priority first (low < medium < high), then oldest insertion order. Pinned are never victims.
   */
  lowestValueActive(): Observation | undefined {
    let victim: Observation | undefined;
    for (const o of this.doc.observations) {
      if (o.pinned) continue;
      if (!victim) {
        victim = o;
        continue;
      }
      const rank = (p: Priority): number =>
        p === "low" ? 0 : p === "medium" ? 1 : 2;
      const vrank = rank(victim.priority);
      const orank = rank(o.priority);
      if (orank < vrank) victim = o;
      else if (orank === vrank && o.timestamp < victim.timestamp) victim = o;
    }
    return victim;
  }

  /**
   * Persist the document + cursors atomically (temp file then rename).
   * Best-effort: a failed write leaves the previous document intact.
   */
  commit(): void {
    const path = ledgerPath(this.sessionId);
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch {
      return;
    }
    const doc: LedgerDocument = {
      version: 1,
      observations: this.doc.observations,
      archived: this.doc.archived,
      reflections: this.doc.reflections,
      cursors: { ...this.cursors },
    };
    const tmp = `${path}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(doc)}\n`, "utf-8");
      renameSync(tmp, path);
      this.sig = fileSig(path);
    } catch {
      try {
        // Clean up a homeless temp file on failure; the ledger stays intact.
        if (existsSync(tmp)) renameSync(tmp, path);
      } catch {
        /* best-effort */
      }
    }
  }
}