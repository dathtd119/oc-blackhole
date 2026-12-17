// Orchestration (host-independent, unit-testable): pipeline triggering with per-session mutex and
// 30s retry gate, memory injection (cache-stable), idle-TTL compaction, manual-compaction guard.

import type { BlackholeConfig, ModelRef } from "./config.ts";
import { type HistoryDb, latestUserSeq, tokensSince } from "./history.ts";
import { deleteOpFile, failOpFile, type InboxOp, listInbox, parseOp, readOpFile } from "./inbox.ts";
import { budgetTokens, ENTRY_KEY, hashText, renderMemory } from "./injection.ts";
import { estimateTextTokens } from "./ledger.ts";
import { acquireShared, type CatalogLike, type Runtime, type SharedRuntime } from "./shared.ts";
import { type AutoCompactionInfo, appendRun, patchState, readState } from "./state.ts";
import { buildDeterministicSummary, MIN_SUMMARY_CHARS } from "./summarize.ts";
import type { LlmMessage } from "./prune.ts";
import type { RunRecord } from "./types.ts";
import type { ConfigProvider } from "./settings.ts";
import { observerGate, reflectorGate, runPipeline, WorkerAbortedError, type Decide, type Generate, type PipelineOutcome } from "./workers.ts";

export interface Host {
  db: HistoryDb;
  generate: Generate;
  /** Decision-model predicate call (absent when the host lacks generate.decisions). */
  decide?: Decide;
  putEntry(sessionID: string, key: string, value: string): Promise<void>;
  removeEntry(sessionID: string, key: string): Promise<void>;
  compact(sessionID: string): Promise<void>;
  sessionModel(sessionID: string): Promise<ModelRef | undefined>;
  /** Provider-measured context usage (tokens in the window / window size); undefined when unknown. */
  contextUsage?(sessionID: string): Promise<{ measured: number; limit: number } | undefined>;
  log(message: string): void;
}

/** setTimeout delay ceiling (2^31-1 ms); larger values overflow and fire after 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** A requested compaction that never ended/failed stops blocking new requests after this long. */
export const COMPACT_INFLIGHT_EXPIRY_MS = 10 * 60_000;
const NATIVE_BYPASS_EXPIRY_MS = 60_000;

/** After a failed compaction, Blackhole-initiated triggers (threshold, idle TTL) wait this long. */
export const COMPACT_FAILURE_BACKOFF_MS = 5 * 60_000;

/** Stable dedupe key for an event: its id, else type + session + the best discriminator it carries (else a 2 s bucket). */
export function eventKey(ev: any, now: number = Date.now()): string | undefined {
  if (ev?.id) return String(ev.id);
  const type = ev?.type;
  if (typeof type !== "string") return undefined;
  const d = ev?.data ?? {};
  const disc = d.inputID ?? d.timestamp ?? d.time ?? ev.timestamp ?? ev.time ?? `b${Math.floor(now / 2000)}`;
  return `${type}|${d.sessionID ?? ""}|${typeof disc === "object" ? JSON.stringify(disc) : String(disc)}`;
}

export class BlackholeManager {
  /** Per-process state (ledgers, mutex, applied ops, poller, catalog) shared by all instances. */
  readonly shared: SharedRuntime = acquireShared();
  private disposed = false;

  private readonly provider: ConfigProvider;

  /** A fixed config or a hot-reloading provider (ConfigStore); resolved per access. */
  constructor(
    config: BlackholeConfig | ConfigProvider,
    private readonly host: Host,
    private readonly now: () => number = Date.now,
  ) {
    this.provider = typeof (config as ConfigProvider).get === "function" ? (config as ConfigProvider) : { get: () => config as BlackholeConfig };
  }

  get config(): BlackholeConfig {
    return this.provider.get();
  }

  private runtime(sessionID: string): Runtime {
    return this.shared.runtime(sessionID);
  }

  /** Pipeline slot key: one mutex entry per (storage root, session) per process. */
  private mkey(sessionID: string): string {
    return this.shared.key(sessionID);
  }

  /** Runtime whose ledger reflects the file unless a run/op holds the session (then memory is authoritative). */
  private freshRuntime(sessionID: string): Runtime {
    const rt = this.runtime(sessionID);
    if (!this.shared.mutex.isActive(this.mkey(sessionID))) rt.ledger.reloadIfChanged();
    return rt;
  }

  /** Dedupe by event id (the plugin can be instantiated once per location -> duplicated events). */
  firstSeen(eventID: string | undefined): boolean {
    if (!eventID) return true;
    const seen = this.shared.seenEvents;
    if (seen.has(eventID)) return false;
    seen.add(eventID);
    if (seen.size > 2000) seen.delete(seen.values().next().value as string);
    return true;
  }

  /** firstSeen() for a raw event, deriving a stable key when the event has no id. */
  firstSeenEvent(ev: unknown): boolean {
    return this.firstSeen(eventKey(ev, this.now()));
  }

  memoryEnabled(sessionID: string): boolean {
    return readState(sessionID).memory ?? this.config.memory;
  }

  ledger(sessionID: string): SessionLedger {
    return this.freshRuntime(sessionID).ledger;
  }

  private retryGated(rt: Runtime): boolean {
    return rt.lastFailureAt !== undefined && this.now() - rt.lastFailureAt < this.config.retryGateMs;
  }

  /** Run the pipeline once for a session (awaitable; used by tests and by the detached trigger). */
  async runOnce(sessionID: string, opts: { observerMinTokens?: number; ignoreGate?: boolean } = {}): Promise<PipelineOutcome | undefined> {
    if (this.disposed || !this.memoryEnabled(sessionID)) return undefined;
    const rt = this.runtime(sessionID);
    if (!opts.ignoreGate && this.retryGated(rt)) return undefined;
    if (!this.shared.mutex.tryAcquire(this.mkey(sessionID))) {
      this.shared.mutex.markRecheck(this.mkey(sessionID));
      return undefined;
    }
    let firedWithoutAdvance = false;
    try {
      rt.ledger.reloadIfChanged();
      const env = {
        db: this.host.db,
        sessionID,
        config: this.config,
        generate: this.host.generate,
        decide: this.host.decide,
        signal: rt.controller.signal,
        now: this.now,
        record: (r: Omit<RunRecord, "at">) => {
          if (!r.ok) firedWithoutAdvance = true;
          appendRun(sessionID, { ...r, at: this.now() });
        },
        sessionModel: await this.host.sessionModel(sessionID),
      };
      const outcome = await runPipeline(env, rt.ledger, { observerMinTokens: opts.observerMinTokens });
      rt.lastRun = outcome;
      rt.lastError = undefined;
      // A stage that fired but did not advance (unparsable output) would re-fire every turn end: arm the gate.
      rt.lastFailureAt = firedWithoutAdvance ? this.now() : undefined;
      if (outcome.reflector.advanced || outcome.dropper.advanced) await this.refreshInjection(sessionID);
      return outcome;
    } catch (error) {
      if (error instanceof WorkerAbortedError || rt.controller.signal.aborted) return undefined;
      rt.lastError = error instanceof Error ? error.message : String(error);
      rt.lastFailureAt = this.now();
      this.host.log(`pipeline failed for ${sessionID}: ${rt.lastError}`);
      return undefined;
    } finally {
      this.shared.mutex.release(this.mkey(sessionID));
      // a trigger was skipped while this run held the slot: re-evaluate the gate once (never forces a run)
      if (this.shared.mutex.takeRecheck(this.mkey(sessionID))) this.onTurnEnd(sessionID);
    }
  }

  /** Turn end (session.execution.succeeded / session.idle): cheap gate, detached run. */
  onTurnEnd(sessionID: string): void {
    if (this.disposed || !this.memoryEnabled(sessionID)) return;
    if (this.shared.mutex.isActive(this.mkey(sessionID))) {
      this.shared.mutex.markRecheck(this.mkey(sessionID));
      return;
    }
    const rt = this.freshRuntime(sessionID);
    if (this.retryGated(rt)) return;
    const c = this.config;
    let due = false;
    try {
      const g = { db: this.host.db, sessionID, config: c, now: this.now };
      const obs = observerGate(g, rt.ledger);
      due = obs.fire || obs.band || reflectorGate(g, rt.ledger).fire || rt.ledger.activePoolTokens() > c.observationsPoolMaxTokens;
    } catch (error) {
      this.host.log(`gate check failed for ${sessionID}: ${String(error)}`);
      return;
    }
    if (due) void this.runOnce(sessionID);
  }

  // ----------------------------------------------------- user-curation inbox

  /** Apply one validated op to the session ledger. Returns an error string for an unknown/invalid target. */
  private applyOp(op: InboxOp): string | undefined {
    const l = this.runtime(op.sessionId).ledger;
    l.reloadIfChanged();
    const target = op.targetId ?? "";
    let ok: boolean;
    switch (op.op) {
      case "pin":
      case "unpin":
        ok = l.setPinned(target, op.op === "pin") !== undefined;
        break;
      case "remove":
        ok = l.removeByUser(target, this.now()) !== undefined;
        break;
      case "restore":
        ok = l.restoreObservation(target) !== undefined;
        break;
      case "edit":
        ok = l.editObservation(target, { text: op.text, priority: op.priority }) !== undefined;
        break;
      case "add":
        l.addManual({ text: op.text!, priority: op.priority ?? "medium", pinned: op.pinned }, this.now());
        ok = true;
        break;
    }
    if (!ok) return op.op === "restore" ? `unknown target: no archived observation ${target}` : `unknown target: no active observation ${target}`;
    l.commit();
    return undefined;
  }

  /**
   * Drain <root>/inbox/*.json in filename order. A session running a pipeline is skipped (its ops stay
   * for the next tick, order preserved). Bad ops move to inbox/failed/ with an "error" field; never throws.
   */
  async pollInbox(): Promise<number> {
    if (this.disposed || this.shared.polling) return 0;
    this.shared.polling = true;
    const { appliedOps, mutex } = this.shared;
    let handled = 0;
    try {
      const busy = new Set<string>();
      for (const name of listInbox()) {
        const raw = readOpFile(name);
        if (raw === undefined) continue;
        const parsed = parseOp(raw);
        if ("error" in parsed) {
          failOpFile(name, raw, parsed.error);
          this.host.log(`inbox op ${name} failed: ${parsed.error}`);
          handled++;
          continue;
        }
        const op = parsed.op;
        if (appliedOps.has(op.id)) {
          deleteOpFile(name);
          continue;
        }
        if (busy.has(op.sessionId)) continue;
        if (!mutex.tryAcquire(this.mkey(op.sessionId))) {
          busy.add(op.sessionId);
          continue;
        }
        try {
          let error: string | undefined;
          try {
            error = this.applyOp(op);
          } catch (e) {
            error = e instanceof Error ? e.message : String(e);
          }
          if (error) {
            failOpFile(name, raw, error);
            this.host.log(`inbox op ${op.op} ${op.id} for ${op.sessionId} failed: ${error}`);
          } else {
            appliedOps.add(op.id);
            if (appliedOps.size > 200) appliedOps.delete(appliedOps.values().next().value as string);
            deleteOpFile(name);
            this.host.log(`inbox op ${op.op} ${op.id} applied for ${op.sessionId}${op.targetId ? ` target ${op.targetId}` : ""}`);
            await this.refreshInjection(op.sessionId);
          }
          handled++;
        } finally {
          mutex.release(this.mkey(op.sessionId));
        }
      }
    } finally {
      this.shared.polling = false;
    }
    return handled;
  }

  /**
   * Start the inbox poller: ONE unref'd timer per process (safe when the inbox dir does not exist).
   * Each tick runs on the first live manager that asked for polling, so it survives the starter's dispose.
   */
  startInboxPolling(intervalMs = 1500): void {
    if (this.disposed) return;
    const s = this.shared;
    s.pollers.add(this);
    if (s.inboxTimer) return;
    s.pollerStarts++;
    s.inboxTimer = setInterval(() => {
      const owner = s.pollers.values().next().value as BlackholeManager | undefined;
      owner?.pollInbox().catch((e) => owner.host.log(`inbox poll error: ${String(e)}`));
    }, intervalMs);
    (s.inboxTimer as any).unref?.();
  }

  /** Register this instance's model-catalog writer factory; one writer runs per process. */
  startCatalog(make: () => CatalogLike): void {
    if (this.disposed) return;
    this.shared.catalogMakers.set(this, make);
    this.shared.ensureCatalog();
  }

  // ------------------------------------------------------------ compaction

  /** session.hook("compaction"): remember the summarized transcript size; flush the observer first (bounded). */
  async onCompactionHook(sessionID: string, transcriptChars: number): Promise<void> {
    if (this.disposed) return;
    const rt = this.runtime(sessionID);
    rt.pendingTranscriptTokens = Math.ceil(transcriptChars / 4);
    if (!this.memoryEnabled(sessionID)) return;
    const flush = this.runOnce(sessionID, { observerMinTokens: this.config.flushMinTokens, ignoreGate: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.config.flushTimeoutMs);
    });
    try {
      await Promise.race([flush, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Summary for `session.hook("compaction")`: set `event.result = { summary, metadata }` to skip the model request. Returns
   * undefined (native model summary) for compactionMode=native, deterministicSummary=false, a /compact-native in flight, a
   * builder that throws and an empty/too-short result (logged). Pure and idempotent: the same transcript gives the same
   * summary on every plugin instance, nothing is counted here.
   */
  deterministicSummary(sessionID: string, messages: readonly LlmMessage[]): { summary: string; metadata: Record<string, unknown> } | undefined {
    if (this.disposed) return undefined;
    const c = this.config;
    if (c.compactionMode !== "blackhole" || !c.deterministicSummary) return undefined;
    const native = this.runtime(sessionID).nativeSummaryAt;
    if (native !== undefined && this.now() - native < NATIVE_BYPASS_EXPIRY_MS) return undefined;
    try {
      const r = buildDeterministicSummary(messages, { maxTokens: c.summaryMaxTokens, reflections: this.reflectionTexts(sessionID) });
      if (r.summary.trim().length < MIN_SUMMARY_CHARS) {
        this.host.log(`deterministic summary empty/too short for ${sessionID}; native summary used`);
        return undefined;
      }
      return r;
    } catch (error) {
      this.host.log(`deterministic summary failed for ${sessionID}, native summary used: ${String(error)}`);
      return undefined;
    }
  }

  /** Newest-first reflection texts of the session (for the summary's Decisions); empty when memory is off or unreadable. */
  private reflectionTexts(sessionID: string): string[] {
    try {
      if (!this.memoryEnabled(sessionID)) return [];
      return [...this.freshRuntime(sessionID).ledger.reflections].sort((x, y) => y.timestamp - x.timestamp).slice(0, 12).map((r) => r.text);
    } catch (error) {
      this.host.log(`reflections unavailable for ${sessionID}: ${String(error)}`);
      return [];
    }
  }

  /** session.compaction.ended: record freed tokens, refresh the injected memory. */
  async onCompactionEnded(sessionID: string, summaryText: string): Promise<void> {
    const rt = this.runtime(sessionID);
    const transcript = rt.pendingTranscriptTokens;
    rt.pendingTranscriptTokens = undefined;
    rt.nativeSummaryAt = undefined;
    const freed = transcript !== undefined ? Math.max(0, transcript - estimateTextTokens(summaryText)) : undefined;
    rt.compactRequestedAt = undefined;
    rt.compactPrevUserSeq = undefined;
    patchState(sessionID, { lastCompactionAt: this.now(), compactedAtUserSeq: latestUserSeq(this.host.db, sessionID), lastCompactionFailure: undefined, ...(freed !== undefined ? { lastFreedTokens: freed } : {}) });
    await this.refreshInjection(sessionID, true);
  }

  /** session.compaction.failed (incl. "Compaction cancelled"): clear the in-flight guard, record the failure. */
  onCompactionFailed(sessionID: string, error: string): void {
    const rt = this.runtime(sessionID);
    const prev = rt.compactPrevUserSeq;
    const hadRequest = rt.compactRequestedAt !== undefined;
    rt.compactRequestedAt = undefined;
    rt.compactPrevUserSeq = undefined;
    rt.pendingTranscriptTokens = undefined;
    rt.nativeSummaryAt = undefined;
    // our own request failed: let idle/threshold retry later for the same user message
    patchState(sessionID, { lastCompactionFailure: { at: this.now(), error: String(error || "unknown").slice(0, 300) }, ...(hadRequest ? { compactedAtUserSeq: prev ?? 0 } : {}) });
  }

  /** True while a requested compaction has neither ended nor failed (expires after COMPACT_INFLIGHT_EXPIRY_MS). */
  compactInFlight(sessionID: string): boolean {
    const rt = this.runtime(sessionID);
    if (rt.compactRequestedAt === undefined) return false;
    if (this.now() - rt.compactRequestedAt >= COMPACT_INFLIGHT_EXPIRY_MS) {
      rt.compactRequestedAt = undefined;
      rt.compactPrevUserSeq = undefined;
      return false;
    }
    return true;
  }

  /** Single entry for every Blackhole-initiated compaction request (idle TTL, /blackhole, threshold). */
  private async requestCompaction(sessionID: string): Promise<"requested" | "inflight"> {
    if (this.compactInFlight(sessionID)) return "inflight";
    const rt = this.runtime(sessionID);
    rt.compactRequestedAt = this.now();
    rt.compactPrevUserSeq = readState(sessionID).compactedAtUserSeq;
    patchState(sessionID, { compactedAtUserSeq: latestUserSeq(this.host.db, sessionID) });
    try {
      await this.host.compact(sessionID);
    } catch (error) {
      rt.compactRequestedAt = undefined;
      patchState(sessionID, { compactedAtUserSeq: rt.compactPrevUserSeq });
      rt.compactPrevUserSeq = undefined;
      throw error;
    }
    return "requested";
  }

  /**
   * /compact-native: run OpenCode's plain native compaction. Blackhole's bookkeeping (in-flight guard, manual guard)
   * is bypassed for this one request; the memory layer (compaction hook, ended event, injection) still runs.
   */
  async compactNative(sessionID: string): Promise<void> {
    const rt = this.runtime(sessionID);
    rt.nativeBypassAt = this.now();
    rt.nativeSummaryAt = this.now();
    try {
      await this.host.compact(sessionID);
    } catch (error) {
      rt.nativeBypassAt = undefined;
      rt.nativeSummaryAt = undefined;
      throw error;
    }
  }

  /**
   * The `/compact` server command. compactionMode=blackhole: manualCompact (guard, back-off, chip), returns the message to
   * show. Native mode: exactly the native compaction (bypass flag, no adoption), returns undefined (nothing to show).
   */
  async compactCommand(sessionID: string): Promise<string | undefined> {
    if (this.config.compactionMode === "blackhole") {
      const r = await this.manualCompact(sessionID);
      if (r.ok) {
        this.host.log(`/compact: ${r.message} (${sessionID})`);
        return undefined; // success posts nothing: a synthetic message would start a model turn
      }
      return `blackhole: ${r.message}`;
    }
    await this.compactNative(sessionID);
    return undefined;
  }

  /**
   * session.compaction.started (reason manual) that Blackhole did not request itself, e.g. the TUI's built-in /compact
   * (a client-side command a plugin cannot replace). In compactionMode=blackhole it is adopted: same in-flight guard,
   * failure back-off and manual guard as /blackhole. Returns what happened.
   */
  adoptManualCompaction(sessionID: string): "adopted" | "native" | "inflight" | "off" {
    if (this.disposed) return "off";
    const rt = this.runtime(sessionID);
    const bypass = rt.nativeBypassAt;
    rt.nativeBypassAt = undefined; // consumed in every mode so a native-mode /compact leaves no stale bypass
    if (this.config.compactionMode !== "blackhole") return "off";
    if (bypass !== undefined && this.now() - bypass < NATIVE_BYPASS_EXPIRY_MS) return "native";
    if (this.compactInFlight(sessionID)) return "inflight";
    const userSeq = latestUserSeq(this.host.db, sessionID);
    rt.compactRequestedAt = this.now();
    rt.compactPrevUserSeq = readState(sessionID).compactedAtUserSeq;
    patchState(sessionID, { compactedAtUserSeq: userSeq, manualCompactUserSeq: userSeq });
    this.host.log(`manual /compact adopted by blackhole for ${sessionID}`);
    return "adopted";
  }

  /** True when the last compaction failed less than COMPACT_FAILURE_BACKOFF_MS ago. */
  private recentCompactionFailure(sessionID: string): boolean {
    const f = readState(sessionID).lastCompactionFailure;
    return !!f && typeof f.at === "number" && this.now() - f.at < COMPACT_FAILURE_BACKOFF_MS;
  }

  /** Blackhole owns compaction triggering (mode=blackhole), native auto is known to be off (unknown = fail safe, no trigger). */
  compactionOwned(): boolean {
    return this.config.compactionMode === "blackhole" && !this.provider.conflict?.() && !this.provider.autoUnknown?.();
  }

  /**
   * blackhole mode, turn end: request compaction when measured context usage >= compactThresholdPct of the window.
   * Needs a new user message since the last compaction; unknown usage / window never triggers. Never throws.
   */
  async thresholdCompact(sessionID: string): Promise<"requested" | "off" | "backoff" | "below" | "unknown" | "inflight" | "nothing-new"> {
    if (this.disposed || this.config.compactionMode !== "blackhole") return "off";
    if (!this.compactionOwned()) return "backoff";
    if (this.recentCompactionFailure(sessionID)) return "backoff";
    if (this.compactInFlight(sessionID)) return "inflight";
    try {
      const userSeq = latestUserSeq(this.host.db, sessionID);
      if (userSeq === 0 || userSeq <= (readState(sessionID).compactedAtUserSeq ?? 0)) return "nothing-new";
      const u = await this.host.contextUsage?.(sessionID);
      if (!u || !(u.limit > 0) || !(u.measured >= 0)) return "unknown";
      if ((u.measured / u.limit) * 100 < this.config.compactThresholdPct) return "below";
      const r = await this.requestCompaction(sessionID);
      if (r === "requested") this.host.log(`threshold compaction requested for ${sessionID} (${Math.round((u.measured / u.limit) * 100)}% of window)`);
      return r;
    } catch (error) {
      this.host.log(`threshold compaction failed for ${sessionID}: ${String(error)}`);
      return "unknown";
    }
  }

  /**
   * Write/refresh/remove the instruction entry. Called ONLY after a compaction or a reflector/dropper
   * advance. Cache stability: when the rendered text is unchanged, nothing is written.
   * Before the first compaction nothing is injected (the raw conversation is still in context).
   */
  async refreshInjection(sessionID: string, afterCompaction = false): Promise<"put" | "removed" | "unchanged"> {
    const state = readState(sessionID);
    if (!afterCompaction && !state.lastCompactionAt) return "unchanged";
    let text = "";
    if (this.memoryEnabled(sessionID)) {
      const budget = budgetTokens(state.lastFreedTokens, this.config.injectionBudgetRatio, this.config.injectionFallbackTokens);
      text = renderMemory(this.freshRuntime(sessionID).ledger, budget);
    }
    const hash = text ? hashText(text) : "";
    if ((state.injectedHash ?? "") === hash) return "unchanged";
    try {
      if (text) await this.host.putEntry(sessionID, ENTRY_KEY, text);
      else await this.host.removeEntry(sessionID, ENTRY_KEY);
    } catch (error) {
      this.host.log(`instruction entry update failed for ${sessionID}: ${String(error)}`);
      return "unchanged";
    }
    patchState(sessionID, { injectedHash: hash });
    this.runtime(sessionID).injections++;
    return text ? "put" : "removed";
  }

  // ------------------------------------------------------- manual / idle

  /** /blackhole: manual compaction; refuse a second one until a new user message exists. */
  async manualCompact(sessionID: string, invokingUserSeq?: number): Promise<{ ok: boolean; message: string }> {
    const state = readState(sessionID);
    const userSeq = latestUserSeq(this.host.db, sessionID);
    const baseline = invokingUserSeq ?? userSeq;
    if (state.manualCompactUserSeq !== undefined && baseline <= state.manualCompactUserSeq) {
      return { ok: false, message: "Refused: a manual compaction already ran and no new user message has arrived since." };
    }
    if ((await this.requestCompaction(sessionID)) === "inflight") {
      return { ok: false, message: "Refused: a compaction is already in progress." };
    }
    patchState(sessionID, { manualCompactUserSeq: baseline });
    return { ok: true, message: "Compaction requested." };
  }

  /** Any activity in the session: cancel the idle timer. */
  onActivity(sessionID: string): void {
    const rt = this.shared.peek(sessionID);
    if (rt?.idleTimer) {
      clearTimeout(rt.idleTimer);
      rt.idleTimer = undefined;
    }
  }

  /** Session went idle: arm the idle-TTL compaction (one per idle period). */
  armIdleCompaction(sessionID: string): void {
    const minutes = this.config.idleCompactMinutes;
    if (this.disposed || !(minutes > 0)) return;
    const rt = this.runtime(sessionID);
    if (rt.idleTimer) clearTimeout(rt.idleTimer);
    rt.idleOwner = this;
    const delay = Math.min(minutes * 60_000, MAX_TIMER_MS);
    rt.idleDueAt = this.now() + delay;
    rt.idleTimer = setTimeout(() => void this.idleFire(sessionID), delay);
    (rt.idleTimer as any).unref?.();
  }

  async idleFire(sessionID: string): Promise<boolean> {
    try {
      return await this.idleFireRun(sessionID);
    } finally {
      void this.publishAutoCompaction(sessionID, false); // the timer is spent: the panel must not keep showing "due"
    }
  }

  private async idleFireRun(sessionID: string): Promise<boolean> {
    const rt = this.runtime(sessionID);
    rt.idleTimer = undefined;
    const state = readState(sessionID);
    // Nothing new since the last compaction (of any kind) -> nothing to compact.
    const userSeq = latestUserSeq(this.host.db, sessionID);
    if (userSeq === 0 || userSeq <= (state.compactedAtUserSeq ?? 0)) return false;
    if (this.recentCompactionFailure(sessionID)) return false;
    try {
      if ((await this.requestCompaction(sessionID)) === "inflight") return false;
      patchState(sessionID, { idleCompactedAt: this.now() });
      this.host.log(`idle-TTL compaction requested for ${sessionID}`);
      return true;
    } catch (error) {
      this.host.log(`idle compaction failed for ${sessionID}: ${String(error)}`);
      return false;
    }
  }

  // ---------------------------------------------------------------- status

  async setMemory(sessionID: string, on: boolean): Promise<void> {
    patchState(sessionID, { memory: on });
    if (!on) await this.refreshInjection(sessionID, true);
  }

  private static fmtDuration(ms: number): string {
    const m = Math.ceil(ms / 60_000);
    return m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${m}m`;
  }

  private static fmtTokens(n: number): string {
    return n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n));
  }

  /** Idle-TTL facts: same timer/conditions as armIdleCompaction/idleFire (idleDueAt is the timer's own due time). */
  private idleInfo(sessionID: string): AutoCompactionInfo["idle"] {
    const minutes = this.config.idleCompactMinutes;
    if (!(minutes > 0)) return { dueAt: null, off: "idleCompactMinutes=0" };
    const rt = this.shared.peek(sessionID);
    if (!rt?.idleTimer || rt.idleDueAt === undefined) return { dueAt: null, off: "not armed: arms when the session goes idle" };
    const state = readState(sessionID);
    const userSeq = latestUserSeq(this.host.db, sessionID);
    if (userSeq === 0 || userSeq <= (state.compactedAtUserSeq ?? 0)) return { dueAt: null, off: "nothing new since the last compaction" };
    const f = state.lastCompactionFailure;
    if (f && typeof f.at === "number" && rt.idleDueAt - f.at < COMPACT_FAILURE_BACKOFF_MS) return { dueAt: null, off: "will be skipped: last compaction failed, back-off" };
    return { dueAt: rt.idleDueAt, off: null };
  }

  /** Snapshot of both auto triggers: usage source and ownership are the ones thresholdCompact uses. Never throws. */
  async autoCompactionInfo(sessionID: string, fetchUsage = true): Promise<AutoCompactionInfo> {
    const c = this.config;
    const owned = this.compactionOwned();
    let context: AutoCompactionInfo["context"] = null;
    if (owned && !fetchUsage) {
      context = readState(sessionID).autoCompaction?.context ?? null; // keep the last published usage (no host call)
    } else if (owned) {
      try {
        const u = await this.host.contextUsage?.(sessionID);
        if (u && u.limit > 0 && u.measured >= 0) context = { measured: u.measured, limit: u.limit };
      } catch {
        context = null;
      }
    }
    return { at: this.now(), mode: c.compactionMode === "blackhole" ? "blackhole" : "native", thresholdPct: c.compactThresholdPct, owned, idle: this.idleInfo(sessionID), context };
  }

  /** Write the snapshot to state.json (read by the OpenChamber panel). Best-effort, never throws. */
  async publishAutoCompaction(sessionID: string, fetchUsage = true): Promise<void> {
    if (this.disposed) return;
    try {
      patchState(sessionID, { autoCompaction: await this.autoCompactionInfo(sessionID, fetchUsage) });
    } catch (error) {
      this.host.log(`auto-compaction snapshot failed for ${sessionID}: ${String(error)}`);
    }
  }

  private idleLine(i: AutoCompactionInfo["idle"], now: number): string {
    if (i.dueAt === null) return `idle compaction: off (${i.off})`;
    const left = i.dueAt - now;
    return left <= 0 ? "idle compaction: due" : `idle compaction in ${BlackholeManager.fmtDuration(left)}`;
  }

  private thresholdLine(a: AutoCompactionInfo): string {
    if (a.mode !== "blackhole") return "auto compaction: handled by OpenCode (native mode)";
    if (!a.owned) return `auto compaction at ${a.thresholdPct}%: off (backed off, native auto compaction owns it)`;
    const u = a.context;
    if (!u) return `context: unknown, auto compaction at ${a.thresholdPct}%`;
    const pct = Math.round((u.measured / u.limit) * 100);
    const left = Math.max(0, (u.limit * a.thresholdPct) / 100 - u.measured);
    const tail = (u.measured / u.limit) * 100 >= a.thresholdPct ? "threshold reached" : `about ${BlackholeManager.fmtTokens(left)} tokens left`;
    return `context ${pct}% of window, auto compaction at ${a.thresholdPct}% (${tail})`;
  }

  async status(sessionID: string): Promise<string> {
    const rt = this.freshRuntime(sessionID);
    const l = rt.ledger;
    const s = readState(sessionID);
    const obsPending = (() => {
      try {
        return tokensSince(this.host.db, sessionID, l.cursors.observer?.seq);
      } catch {
        return -1;
      }
    })();
    const auto = await this.autoCompactionInfo(sessionID);
    return [
      `blackhole memory: ${this.memoryEnabled(sessionID) ? "on" : "off"}${s.memory === undefined ? "" : " (session override)"}`,
      `observations: ${l.activeObservations.length} active (${l.activePoolTokens()} tokens), ${l.archivedObservations.length} archived; reflections: ${l.reflections.length}`,
      `cursors: observer=${l.cursors.observer?.seq ?? "-"} reflector=${l.cursors.reflector?.seq ?? "-"} dropper=${l.cursors.dropper?.seq ?? "-"}; new tokens for observer: ${obsPending} (threshold ${this.config.observeAfterTokens})`,
      `compaction mode: ${this.config.compactionMode}${this.config.compactionMode === "blackhole" ? ` (threshold ${this.config.compactThresholdPct}%${this.provider.conflict?.() ? ", BACKED OFF: set compaction.auto=false in opencode.jsonc" : ""})` : ""}${s.lastCompactionFailure ? `; last failure: ${s.lastCompactionFailure.error}` : ""}`,
      `${this.thresholdLine(auto)}; ${this.idleLine(auto.idle, auto.at)}`,
      `last compaction: ${s.lastCompactionAt ? new Date(s.lastCompactionAt).toISOString() : "none"}; freed tokens: ${s.lastFreedTokens ?? "unknown"}; injected: ${s.injectedHash ? "yes" : "no"} (${rt.injections} updates this run)`,
      `recent runs: ${(s.lastRuns ?? []).slice(-3).map((r) => `${r.stage}(${r.reason},${r.ok ? "ok" : "fail"})`).join(" ") || "none"}`,
      rt.lastError ? `last error: ${rt.lastError}` : "last error: none",
    ].join("\n");
  }

  /** Drop this instance's reference; only the last dispose in the process stops pollers/timers. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.shared.release(this);
  }
}
