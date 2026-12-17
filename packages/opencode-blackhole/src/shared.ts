// Per-process shared runtime. OpenCode runs setup() once per location in ONE process, so every plugin
// instance would otherwise own its own ledger cache / mutex / poller and overwrite the others' ledgers.
// One object lives on globalThis[Symbol.for("oc-blackhole.shared")], reference-counted: each
// BlackholeManager acquires it on construction and releases it on dispose; only the last release stops
// pollers/timers and drops the object. Runtimes are keyed by `<root>\0<sessionId>` (one SessionLedger and
// one mutex per session per storage root per process).

import { blackholeRoot, SessionLedger } from "./ledger.ts";
import { SessionMutex } from "./mutex.ts";
import type { PipelineOutcome } from "./workers.ts";

export const SHARED_KEY = Symbol.for("oc-blackhole.shared");

export interface Runtime {
  ledger: SessionLedger;
  controller: AbortController;
  lastFailureAt?: number;
  lastError?: string;
  lastRun?: PipelineOutcome;
  /** tokens of the transcript the compaction hook saw (summarized part). */
  pendingTranscriptTokens?: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** The manager that armed idleTimer (cleared when that manager is disposed). */
  idleOwner?: object;
  /** epoch ms idleTimer is due to fire (set with idleTimer; only meaningful while idleTimer is set). */
  idleDueAt?: number;
  injections: number;
  /** epoch ms a compaction was requested and has not yet ended/failed (in-flight guard; expires after 10 min). */
  compactRequestedAt?: number;
  /** compactedAtUserSeq before the in-flight request (restored when it fails). */
  compactPrevUserSeq?: number;
  /** epoch ms /compact-native asked for a compaction Blackhole must not adopt (consumed by the next manual `started` event). */
  nativeBypassAt?: number;
  /** epoch ms /compact-native asked for a model-written summary: the compaction hook leaves `event.result` unset (cleared when the compaction ends/fails or after 60 s). */
  nativeSummaryAt?: number;
}

export interface CatalogLike {
  start(): void;
  dispose(): void;
}

export class SharedRuntime {
  refs = 0;
  readonly runtimes = new Map<string, Runtime>();
  readonly mutex = new SessionMutex();
  readonly seenEvents = new Set<string>();
  /** Last 200 applied op ids (duplicates are deleted silently). */
  readonly appliedOps = new Set<string>();
  polling = false;
  inboxTimer?: ReturnType<typeof setInterval>;
  /** Number of times a poller was actually started in this process (test observable). */
  pollerStarts = 0;
  /** Managers that asked for polling, in request order; the first live one runs each tick. */
  readonly pollers = new Set<object>();
  catalog?: CatalogLike;
  catalogOwner?: object;
  readonly catalogMakers = new Map<object, () => CatalogLike>();

  key(sessionID: string): string {
    return `${blackholeRoot()}\0${sessionID}`;
  }

  runtime(sessionID: string): Runtime {
    const key = this.key(sessionID);
    let rt = this.runtimes.get(key);
    if (!rt) {
      rt = { ledger: new SessionLedger(sessionID), controller: new AbortController(), injections: 0 };
      this.runtimes.set(key, rt);
    }
    return rt;
  }

  peek(sessionID: string): Runtime | undefined {
    return this.runtimes.get(this.key(sessionID));
  }

  /** Start the shared catalog writer from the first registered maker (no-op when one runs). */
  ensureCatalog(): void {
    if (this.catalog) return;
    for (const [owner, make] of this.catalogMakers) {
      this.catalog = make();
      this.catalogOwner = owner;
      this.catalog.start();
      return;
    }
  }

  /** Drop everything a manager owns; stop shared timers when no manager remains. */
  release(owner: object): void {
    this.pollers.delete(owner);
    this.catalogMakers.delete(owner);
    for (const rt of this.runtimes.values()) {
      if (rt.idleOwner === owner && rt.idleTimer) {
        clearTimeout(rt.idleTimer);
        rt.idleTimer = undefined;
        rt.idleOwner = undefined;
      }
    }
    if (this.catalogOwner === owner) {
      this.catalog?.dispose();
      this.catalog = undefined;
      this.catalogOwner = undefined;
    }
    this.refs--;
    if (this.refs > 0) {
      this.ensureCatalog();
      return;
    }
    if (this.inboxTimer) clearInterval(this.inboxTimer);
    this.inboxTimer = undefined;
    this.catalog?.dispose();
    this.catalog = undefined;
    for (const rt of this.runtimes.values()) {
      rt.controller.abort();
      if (rt.idleTimer) clearTimeout(rt.idleTimer);
    }
    this.runtimes.clear();
    const g = globalThis as Record<symbol, unknown>;
    if (g[SHARED_KEY] === this) delete g[SHARED_KEY];
  }
}

/** Get (or create) the process-wide shared runtime and take a reference. */
export function acquireShared(): SharedRuntime {
  const g = globalThis as Record<symbol, unknown>;
  let s = g[SHARED_KEY] as SharedRuntime | undefined;
  if (!s) {
    s = new SharedRuntime();
    g[SHARED_KEY] = s;
  }
  s.refs++;
  return s;
}

/** Current shared runtime without taking a reference (tests/diagnostics). */
export function peekShared(): SharedRuntime | undefined {
  return (globalThis as Record<symbol, unknown>)[SHARED_KEY] as SharedRuntime | undefined;
}
