// Observational-memory types. Ledger shapes are identical to the DSH ledger (version 1).
// `seq` values are OpenCode `session_message.seq` here (DSH: session event seq).

export type MemoryStage = "observer" | "reflector" | "dropper";

export type Priority = "high" | "medium" | "low";

/** Why a stage's processed cursor was last written. */
export type CursorStateName =
  | "initial"
  | "recorded"
  | "not_due"
  | "empty"
  | "skipped"
  | "error";

/** One processed-point cursor; `seq` is a durable session message sequence number. */
export interface PipelineCursor {
  readonly seq: number;
  readonly state: CursorStateName;
}

export interface PipelineCursors {
  observer?: PipelineCursor;
  reflector?: PipelineCursor;
  dropper?: PipelineCursor;
}

/** A timestamped observation extracted by the observer worker. */
export interface Observation {
  /** 12-char hex identifier. */
  id: string;
  /** Epoch ms when the observation was recorded (sort key for newest-first). */
  timestamp: number;
  priority: Priority;
  /** Single-line plain-prose content. */
  text: string;
  /** Session message seqs that directly support this observation. */
  sourceSeqs: number[];
  /** Newest processed message seq of the observer run that created it. */
  recordedAtSeq: number;
  /** User-pinned: never archived by the dropper (deterministic or model), injected first. Absent = false. */
  pinned?: boolean;
  /** Absent = "auto" (observer). "manual" = added by the user via the inbox. */
  source?: "auto" | "manual";
  /** Archived entries only: set when the user removed the observation via the inbox. */
  removedBy?: "user";
  /** Epoch ms of the user removal. */
  removedAt?: number;
}

/** A durable reflection distilled by the reflector worker. */
export interface Reflection {
  /** 12-char hex identifier. */
  id: string;
  /** Epoch ms when the reflection was recorded (sort key for newest-first). */
  timestamp: number;
  /** Single-line plain-prose content. */
  text: string;
  /** Observation ids whose durable meaning this reflection preserves. */
  sourceIds: string[];
}

/** Why a stage fired: "threshold" | "signal:<name>" | "triage" | "auto-reflect" | "pool". */
export type RunReason = string;

/** One entry of state.json `lastRuns` (max 10, oldest first). */
export interface RunRecord {
  stage: MemoryStage;
  /** epoch ms */
  at: number;
  reason: RunReason;
  /** "provider/model", "deterministic" (no model call) or "" (every candidate failed / none tried). */
  model: string;
  /** Stage advanced its cursor / changed the ledger. */
  ok: boolean;
  /** Observer only: what decided to fire - "decision:<provider/model>" | "chat:<provider/model>" | "heuristic" (absent for threshold). */
  engine?: string;
  /** Decision-model P(true) when engine is decision:*. */
  probability?: number;
}

/** A model candidate in a stage's resolution chain. */
export interface ModelCandidate {
  provider: string;
  model: string;
  /** Reasoning effort forwarded to the adapter when the provider supports it. */
  thinking?: string;
  /** True for the session model last resort - never placed on cooldown. */
  isSessionModel: boolean;
}

/** The durable on-disk ledger document (one per session). */
export interface LedgerDocument {
  version: 1;
  /** Active observations (the pool the dropper prunes). */
  observations: Observation[];
  /** Dropped observations; still searchable by recall, out of the active pool. */
  archived: Observation[];
  /** Durable reflections; never pruned. */
  reflections: Reflection[];
  /** Per-stage processed cursors, committed atomically with the document. */
  cursors: PipelineCursors;
}