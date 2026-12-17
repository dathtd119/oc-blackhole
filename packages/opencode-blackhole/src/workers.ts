// Observer / Reflector / Dropper stages (ported from DSH om/{observer,reflector,dropper,models}.ts).
// Differences: model calls go through an injected `generate(candidate, prompt)` (backed by
// ctx.experimental.generate.text, which takes only {model, prompt}: system text is prepended to the
// prompt), history comes from SQLite (history.ts), each candidate is tried at most once per run.

import type { BlackholeConfig, ModelRef } from "./config.ts";
import { getCooldown, recordCooldown } from "./cooldown.ts";
import { type HistoryDb, latestSeq, listMessages, renderMessages, serializeAfter } from "./history.ts";
import { estimateTextTokens, SessionLedger } from "./ledger.ts";
import { DROPPER_SYSTEM, OBSERVER_SYSTEM, REFLECTOR_SYSTEM } from "./prompts.ts";
import { detectSignals } from "./signals.ts";
import type { MemoryStage, ModelCandidate, Priority, RunRecord } from "./types.ts";

/** What a failed model call means for the candidate: transient cooldown, long (quota/auth) cooldown, or just skip it for this stage. */
export type ErrorClass = "transient" | "quota" | "skip";

/** Explicit rate-limit wording; checked before SKIP so "request would exceed your rate limit" is quota, not skip. */
const RATE_LIMIT_RE = /rate.?limit|too many requests|\b429\b|quota/i;
/** Request-specific rejections: another model may accept the same input, so no cooldown. */
const SKIP_ERROR_RE =
  /content.?(?:filter|policy|management)|\brefusal\b|\brefused to\b|safety (?:system|filter|policy)|\b413\b|request.?too.?(?:large|big)|payload too large|(?:prompt|input|context|request)\b.{0,40}\b(?:too (?:long|large|big)|exceeds?|exceeded)|context.?(?:length|window)|maximum context|too many tokens|token limit/i;
/** Rate limit, quota, billing and auth failures: the model stays unusable for a while (cooldownHours). */
const QUOTA_ERROR_RE =
  /rate.?limit|too many requests|\b429\b|quota|insufficient.?(?:credit|fund|balance)|credit balance|billing|\b40[123](?![a-z0-9])|unauthori[sz]ed|forbidden|authenticat|invalid.?api.?key|api.?key|permission denied|retry delay/i;
/** Network / overload / 5xx / timeouts (including our own generateTimeoutMs): short cooldown. */
const TRANSIENT_ERROR_RE =
  /overloaded|provider.?returned.?error|\b(?:500|502|503|504|529)\b|service.?unavailable|server.?error|internal.?error|network.?error|connection.?error|connection.?refused|connection.?lost|websocket.?closed|websocket.?error|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|ended without|http2 request did not get a response|timed? out|timeout|terminated|econnreset|etimedout/i;

export function classifyError(error: unknown): ErrorClass {
  const message = error instanceof Error ? error.message : String(error || "");
  if (RATE_LIMIT_RE.test(message)) return "quota";
  if (SKIP_ERROR_RE.test(message)) return "skip";
  if (QUOTA_ERROR_RE.test(message)) return "quota";
  if (TRANSIENT_ERROR_RE.test(message)) return "transient";
  return "skip";
}

/** Cooldown length in hours for a failure class (0 = none: skip the model for this stage only). */
export function cooldownHoursFor(config: Pick<BlackholeConfig, "cooldownHours" | "cooldownMinutesTransient">, cls: ErrorClass): number {
  return cls === "quota" ? config.cooldownHours : cls === "transient" ? config.cooldownMinutesTransient / 60 : 0;
}

/** Cool a failed non-session candidate according to the error class; never shortens an active longer cooldown. */
function coolDown(config: BlackholeConfig, stage: MemoryStage, candidate: ModelCandidate, error: unknown): void {
  if (candidate.isSessionModel) return;
  const hours = cooldownHoursFor(config, classifyError(error));
  if (hours > 0) recordCooldown(stage, candidate.provider, candidate.model, hours, error instanceof Error ? error.message : String(error));
}

export class WorkerAbortedError extends Error {
  constructor() {
    super("worker aborted");
    this.name = "WorkerAbortedError";
  }
}

export class WorkerExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerExhaustedError";
  }
}

/** `timeoutMs` overrides config.generateTimeoutMs for this call (triage uses a short one). */
export type Generate = (candidate: ModelCandidate, prompt: string, signal: AbortSignal, timeoutMs?: number) => Promise<string>;

/** Asks a decision model the triage predicate; resolves P(true) in [0,1] or throws. */
export type Decide = (candidate: ModelCandidate, text: string, signal: AbortSignal) => Promise<number>;

export interface WorkerEnv {
  db: HistoryDb;
  sessionID: string;
  config: BlackholeConfig;
  generate: Generate;
  signal: AbortSignal;
  /** Session model, appended as never-cooled last resort when known. */
  sessionModel?: ModelRef;
  /** Decision-model call: P(true) of one predicate question about `text`. Absent = decision triage unavailable. */
  decide?: Decide;
  /** Test hook: overrides TRIAGE_TIMEOUT_MS for the decision call. */
  triageTimeoutMs?: number;
  /** Test hook / clock. */
  now?: () => number;
  /** Receives one record per stage run (why it fired, which model, outcome); the manager persists it. */
  record?: (run: Omit<RunRecord, "at">) => void;
}

function rec(env: WorkerEnv, stage: MemoryStage, reason: string, model: string, ok: boolean, extra: { engine?: string; probability?: number } = {}): void {
  try {
    const engine = extra.engine ?? (reason.startsWith("signal:") ? "heuristic" : undefined);
    env.record?.({
      stage,
      reason,
      model,
      ok,
      ...(engine ? { engine } : {}),
      ...(extra.probability !== undefined ? { probability: extra.probability } : {}),
    });
  } catch {
    /* bookkeeping must never break a stage */
  }
}

const modelId = (c: ModelCandidate) => `${c.provider}/${c.model}`;

/** Strong chain is tried first when configured and the stage input is big (or `force`). */
export function strongWanted(config: BlackholeConfig, inputTokens: number, force = false): boolean {
  return config.strongModels.length > 0 && (force || inputTokens >= config.tierStrongAboveTokens);
}

export const TRIAGE_TIMEOUT_MS = 20_000;
/** Min ms between triage model calls per session. */
export const TRIAGE_MIN_INTERVAL_MS = 60_000;
const lastTriageAt = new Map<string, number>();

const TRIAGE_SYSTEM =
  'You triage a chunk of an AI coding session. Answer whether it contains durable facts worth recording in long-term memory (user preferences, decisions, corrections, constraints, project facts, important outcomes). Routine chatter, plain file reads and transient output are not. Reply with ONLY strict JSON: {"observe":true} or {"observe":false}.';

/** Strict parse of the triage reply: bare JSON (an optional ```json fence is tolerated). undefined = invalid. */
export function parseTriage(output: string): boolean | undefined {
  let t = output.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fence) t = fence[1]!.trim();
  try {
    const v = JSON.parse(t);
    if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as any).observe === "boolean" && Object.keys(v).length === 1) return (v as any).observe;
  } catch {
    /* invalid */
  }
  return undefined;
}

function triageAllowed(env: Pick<WorkerEnv, "sessionID" | "now">): boolean {
  const last = lastTriageAt.get(env.sessionID);
  return last === undefined || (env.now?.() ?? Date.now()) - last >= TRIAGE_MIN_INTERVAL_MS;
}

/** Ordered candidate chain for a stage; duplicates collapsed, session model last (never cooled). */
export function candidateChain(refs: ModelRef[], sessionModel?: ModelRef): ModelCandidate[] {
  const seen = new Set<string>();
  const chain: ModelCandidate[] = [];
  const push = (ref: ModelRef, isSessionModel: boolean) => {
    const key = `${ref.provider}/${ref.model}`;
    if (seen.has(key)) return;
    seen.add(key);
    chain.push({ provider: ref.provider, model: ref.model, isSessionModel });
  };
  for (const r of refs) push(r, false);
  if (sessionModel) push(sessionModel, true);
  return chain;
}

function stageRefs(config: BlackholeConfig, stage: MemoryStage): ModelRef[] {
  return stage === "observer" ? config.observerModels : stage === "reflector" ? config.reflectorModels : config.dropperModels;
}

export interface FallbackOpts {
  /** Replaces the stage chain (triage). */
  refs?: ModelRef[];
  /** Try config.strongModels before the chain. */
  strong?: boolean;
  timeoutMs?: number;
}

/** Run one worker call through the chain: cooled-down models skipped, transient failures cooled for cooldownMinutesTransient, rate-limit/quota/auth for cooldownHours, refusals/too-large/local errors only skipped. */
export async function runWithFallback(
  env: WorkerEnv,
  stage: MemoryStage,
  system: string,
  user: string,
  opts: FallbackOpts = {},
): Promise<{ text: string; candidate: ModelCandidate }> {
  const base = opts.refs ?? stageRefs(env.config, stage);
  const chain = candidateChain(opts.strong ? [...env.config.strongModels, ...base] : base, env.sessionModel);
  const prompt = `${system}\n\n---\n\n${user}`;
  const errors: string[] = [];
  for (const candidate of chain) {
    if (env.signal.aborted) throw new WorkerAbortedError();
    if (!candidate.isSessionModel && getCooldown(stage, candidate.provider, candidate.model)) continue;
    try {
      const text = await env.generate(candidate, prompt, env.signal, opts.timeoutMs);
      return { text, candidate };
    } catch (error) {
      if (env.signal.aborted) throw new WorkerAbortedError();
      const reason = error instanceof Error ? error.message : String(error);
      errors.push(`${candidate.provider}/${candidate.model}: ${reason.slice(0, 160)}`);
      coolDown(env.config, stage, candidate, error);
    }
  }
  throw new WorkerExhaustedError(`${stage}: all model candidates failed or in cooldown (${errors.join(" | ") || "none tried"})`);
}

// ---------------------------------------------------------------- observer

/** Hard cap of observer calls per run when draining a backlog larger than one chunk. */
export const MAX_OBSERVER_ITERATIONS = 3;
const PRIOR_PREAMBLE_FRACTION = 0.3;
const MAX_TEXT = 2000;
const USER_REMOVED_MAX = 20;
const USER_REMOVED_MAX_CHARS = 1500;

export interface ParsedObservation {
  priority: Priority;
  text: string;
  sourceSeqs: number[];
}

export function buildObserverInput(ledger: SessionLedger, chunk: { text: string }, chunkMaxTokens: number): string {
  const parts: string[] = [];
  const reflections = ledger.newestReflections();
  if (reflections.length > 0) parts.push("Current reflections:\n" + reflections.map((r) => `- ${r.text}`).join("\n"));
  const budget = Math.max(1, Math.floor(chunkMaxTokens * PRIOR_PREAMBLE_FRACTION));
  const prior: string[] = [];
  let used = 0;
  for (const o of ledger.newestObservations()) {
    const line = `- [${o.id}] ${o.priority}: ${o.text}`;
    const tokens = estimateTextTokens(line);
    if (used + tokens > budget) break;
    prior.push(line);
    used += tokens;
  }
  if (prior.length > 0) parts.push(`Current observations (newest first):\n${prior.join("\n")}`);
  const removed: string[] = [];
  let removedChars = 0;
  for (const o of ledger.userRemoved(USER_REMOVED_MAX)) {
    const line = `- ${o.text}`;
    if (removedChars + line.length > USER_REMOVED_MAX_CHARS) break;
    removed.push(line);
    removedChars += line.length + 1;
  }
  if (removed.length > 0) parts.push(`User-removed (do not re-record):\n${removed.join("\n")}`);
  parts.push(`New conversation chunk (each line is labeled; #SEQ ids are source evidence):\n${chunk.text}`);
  return parts.join("\n\n");
}

/**
 * Strict parse of observer output. `valid` is false when the protocol block is missing, the JSON is broken, or a
 * non-empty array yielded no usable item (the cursor must not move). A well-formed `[]` is valid and empty.
 */
export function parseObservationsResult(output: string, allowedSeqs: Set<number>): { valid: boolean; items: ParsedObservation[] } {
  const match = /<blackhole-observations>([\s\S]*?)<\/blackhole-observations>/.exec(output);
  if (!match) return { valid: false, items: [] };
  let items: unknown;
  try {
    items = JSON.parse(match[1]!.trim());
  } catch {
    return { valid: false, items: [] };
  }
  if (!Array.isArray(items)) return { valid: false, items: [] };
  const seen = new Set<string>();
  const parsed: ParsedObservation[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const v = item as Record<string, unknown>;
    const text = typeof v.text === "string" ? v.text.trim() : "";
    if (v.priority !== "high" && v.priority !== "medium" && v.priority !== "low") continue;
    if (!text || text.length > MAX_TEXT) continue;
    const seqs = Array.isArray(v.sourceSeqs) ? v.sourceSeqs.filter((s): s is number => typeof s === "number") : [];
    const valid = seqs.filter((s) => allowedSeqs.has(s));
    if (valid.length === 0) continue;
    const key = text.slice(0, 200);
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ priority: v.priority, text, sourceSeqs: valid });
  }
  return { valid: items.length === 0 || parsed.length > 0, items: parsed };
}

export function parseObservations(output: string, allowedSeqs: Set<number>): ParsedObservation[] {
  return parseObservationsResult(output, allowedSeqs).items;
}

export interface StageResult {
  advanced: boolean;
  count: number;
}

export interface ObserverGate {
  fire: boolean;
  /** In the early band with heuristics inconclusive and a triage call allowed (model mode only). */
  band: boolean;
  reason?: string;
  pending: number;
}

/** Observer gate: threshold, else (smartTriggers) early-band signals / triage candidacy. No model calls. */
export function observerGate(env: Pick<WorkerEnv, "db" | "sessionID" | "config" | "now">, ledger: SessionLedger, minTokens?: number): ObserverGate {
  const c = env.config;
  const need = minTokens ?? c.observeAfterTokens;
  const lines = renderMessages(listMessages(env.db, env.sessionID, ledger.cursors.observer?.seq ?? 0));
  let pending = 0;
  for (const l of lines) pending += l.tokens;
  if (pending === 0) return { fire: false, band: false, pending };
  if (pending >= need) return { fire: true, band: false, reason: "threshold", pending };
  if (minTokens !== undefined || c.smartTriggers === "off" || pending < c.smartEarlyRatio * need) return { fire: false, band: false, pending };
  const signals = detectSignals(lines.map((l) => l.line));
  if (signals.length > 0) return { fire: true, band: false, reason: `signal:${signals[0]}`, pending };
  return { fire: false, band: c.smartTriggers === "model" && triageAllowed(env), pending };
}

/** Max chars of chunk text sent to a decision model. */
export const DECISION_INPUT_MAX_CHARS = 12_000;

/** Predicate for the decision model: should the observer run now. */
export const DECISION_QUESTION = {
  name: "observe_now",
  instructions: "Should the long-term memory observer run now on this conversation chunk?",
  criteria: {
    true: "The chunk contains a decision, a correction, an error resolution, or an explicit request to remember something.",
    false: "The chunk is routine chatter, plain file reads or transient output.",
  },
} as const;

/** Truncate (keep the newest tail) and redact obvious secrets before a decision call. Pure. */
export function prepareDecisionInput(text: string, maxChars = DECISION_INPUT_MAX_CHARS): string {
  let t = text.length > maxChars ? text.slice(text.length - maxChars) : text;
  t = t
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{12,}/g, "$1 [redacted]")
    .replace(/\b(sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}/g, "[redacted]")
    .replace(/\b(api[_-]?key|token|secret|password)\b(\s*[:=]\s*)("[^"]+"|'[^']+'|\S+)/gi, "$1$2[redacted]");
  return t;
}

/**
 * Extract P(true) from a generate.decisions result: `{answers:[{type:"predicate", name, probability}]}` (also
 * accepted wrapped as `{data:{answers}}`). `{type:"error"}`, a missing/duplicate name, a wrong type or a
 * non-finite probability throw.
 */
export function decisionProbability(result: unknown, name: string): number {
  const r: any = result;
  const answers = r?.answers ?? r?.data?.answers;
  if (!Array.isArray(answers)) throw new Error("decision: malformed response (no answers)");
  const hits = answers.filter((a: any) => a && typeof a === "object" && a.name === name);
  if (hits.length !== 1) throw new Error(`decision: expected one answer for "${name}", got ${hits.length}`);
  const a = hits[0];
  if (a.type === "error") throw new Error(`decision: host answer error: ${String(a.reason ?? "error")}`);
  if (a.type !== "predicate" || typeof a.probability !== "number" || !Number.isFinite(a.probability) || a.probability < 0 || a.probability > 1) {
    throw new Error("decision: malformed predicate answer");
  }
  return a.probability;
}

function withDeadline<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`decision triage timed out after ${ms}ms`)), ms);
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export interface TriageResult {
  fire: boolean;
  /** "decision:<model>" | "chat:<model>"; absent when no engine produced a verdict. */
  engine?: string;
  probability?: number;
}

/**
 * Decision-model triage: chain order, shared observer cooldown, fail closed (any error, timeout, or
 * non-finite/out-of-range probability moves to the next model; undefined = none answered).
 */
async function decisionTriage(env: WorkerEnv, text: string): Promise<TriageResult | undefined> {
  const decide = env.decide;
  const refs = env.config.smartTriageDecisionModels;
  if (!decide || !refs || refs.length === 0) return undefined;
  const input = prepareDecisionInput(text);
  for (const candidate of candidateChain(refs)) {
    if (env.signal.aborted) throw new WorkerAbortedError();
    if (getCooldown("observer", candidate.provider, candidate.model)) continue;
    try {
      const p = await withDeadline(decide(candidate, input, env.signal), env.triageTimeoutMs ?? TRIAGE_TIMEOUT_MS, env.signal);
      if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) throw new Error("malformed decision probability");
      return { fire: p >= env.config.smartTriageDecisionThreshold, engine: `decision:${modelId(candidate)}`, probability: p };
    } catch (error) {
      if (env.signal.aborted) throw new WorkerAbortedError();
      coolDown(env.config, "observer", candidate, error);
    }
  }
  return undefined;
}

/** Triage with engine detail: decision models first (when configured and available), else one cheap chat call. Never throws except on abort. */
export async function triage(env: WorkerEnv, ledger: SessionLedger): Promise<TriageResult> {
  if (!triageAllowed(env)) return { fire: false };
  lastTriageAt.set(env.sessionID, env.now?.() ?? Date.now());
  const window = serializeAfter(env.db, env.sessionID, ledger.cursors.observer?.seq, 3000);
  if (window.seqs.length === 0) return { fire: false };
  const body = `New conversation chunk:\n${window.text}`;
  try {
    const viaDecision = await decisionTriage(env, body);
    if (viaDecision) return viaDecision;
    const { text, candidate } = await runWithFallback(env, "observer", TRIAGE_SYSTEM, body, {
      refs: env.config.smartTriageModels,
      timeoutMs: TRIAGE_TIMEOUT_MS,
    });
    return { fire: parseTriage(text) === true, engine: `chat:${modelId(candidate)}` };
  } catch (error) {
    if (error instanceof WorkerAbortedError || env.signal.aborted) throw new WorkerAbortedError();
    return { fire: false };
  }
}

/** One cheap model call: does the new chunk hold durable facts? Any failure -> false. Rate-limited per session. */
export async function runTriage(env: WorkerEnv, ledger: SessionLedger): Promise<boolean> {
  return (await triage(env, ledger)).fire;
}

/** Observer: `minTokens` overrides config.observeAfterTokens (used by the compaction flush). */
export async function runObserver(env: WorkerEnv, ledger: SessionLedger, minTokens?: number): Promise<StageResult> {
  const start = ledger.cursors.observer?.seq;
  const gate = observerGate(env, ledger, minTokens);
  let reason = gate.reason ?? "threshold";
  let extra: { engine?: string; probability?: number } = {};
  if (!gate.fire) {
    if (!gate.band) return { advanced: false, count: 0 };
    const t = await triage(env, ledger);
    if (!t.fire) return { advanced: false, count: 0 };
    reason = "triage";
    extra = { engine: t.engine, probability: t.probability };
  }
  const need = minTokens ?? env.config.observeAfterTokens;
  let advanced = false;
  let count = 0;
  let cursor = start;
  for (let iteration = 0; iteration < MAX_OBSERVER_ITERATIONS; iteration++) {
    const window = serializeAfter(env.db, env.sessionID, cursor, env.config.observerChunkMaxTokens);
    if (window.seqs.length === 0) break;
    const input = buildObserverInput(ledger, window, env.config.observerChunkMaxTokens);
    let res: { text: string; candidate: ModelCandidate };
    try {
      res = await runWithFallback(env, "observer", OBSERVER_SYSTEM, input, { strong: strongWanted(env.config, estimateTextTokens(input)) });
    } catch (error) {
      if (!(error instanceof WorkerAbortedError)) rec(env, "observer", reason, "", false, extra);
      if (advanced && !(error instanceof WorkerAbortedError)) break; // earlier chunks are recorded; retry the rest later
      throw error;
    }
    if (env.signal.aborted) throw new WorkerAbortedError();
    const result = parseObservationsResult(res.text, new Set(window.seqs));
    if (!result.valid) {
      rec(env, "observer", reason, modelId(res.candidate), false, extra);
      break;
    }
    if (result.items.length > 0) {
      const added = ledger.addObservations(
        result.items.map((p) => ({ priority: p.priority, text: p.text, sourceSeqs: p.sourceSeqs, recordedAtSeq: window.coversUpToSeq })),
      );
      count += added.length;
    }
    // valid output (even an empty list) means the chunk was looked at: the cursor moves to what was actually sent
    ledger.cursors.observer = { seq: window.coversUpToSeq, state: "recorded" };
    ledger.commit();
    cursor = window.coversUpToSeq;
    advanced = true;
    rec(env, "observer", reason, modelId(res.candidate), true, extra);
    if (window.remainingTokens < need) break;
  }
  return { advanced, count };
}

// --------------------------------------------------------------- reflector

export function buildReflectorInput(
  ledger: SessionLedger,
  newObservations: { id: string; priority: string; text: string }[],
  inputMaxTokens: number,
): string {
  const parts: string[] = [];
  const reflections = ledger.newestReflections();
  if (reflections.length > 0) parts.push(`Current reflections:\n${reflections.map((r) => `- ${r.text}`).join("\n")}`);
  const budget = Math.max(1, Math.floor(inputMaxTokens * 0.6));
  const existing: string[] = [];
  let used = 0;
  const newIds = new Set(newObservations.map((o) => o.id));
  for (const o of ledger.newestObservations()) {
    if (newIds.has(o.id)) continue;
    const line = `- [${o.id}] ${o.priority}: ${o.text}`;
    const tokens = estimateTextTokens(line);
    if (used + tokens > budget) break;
    existing.push(line);
    used += tokens;
  }
  if (existing.length > 0) parts.push(`Existing observations (newest first):\n${existing.join("\n")}`);
  parts.push(`New observations to consider:\n${newObservations.map((o) => `- [${o.id}] ${o.priority}: ${o.text}`).join("\n")}`);
  return parts.join("\n\n");
}

export function parseReflections(output: string, known: Set<string>): { text: string; sourceIds: string[] }[] {
  const match = /<blackhole-reflections>([\s\S]*?)<\/blackhole-reflections>/.exec(output);
  if (!match) return [];
  let items: unknown;
  try {
    items = JSON.parse(match[1]!.trim());
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const parsed: { text: string; sourceIds: string[] }[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const v = item as Record<string, unknown>;
    const text = typeof v.text === "string" ? v.text.trim() : "";
    if (!text || text.length > MAX_TEXT) continue;
    const sourceIds = Array.isArray(v.sourceIds) ? v.sourceIds.filter((s): s is string => typeof s === "string" && known.has(s)) : [];
    if (sourceIds.length === 0) continue;
    const key = text.slice(0, 200);
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ text, sourceIds });
  }
  return parsed;
}

export interface ReflectorGate {
  fire: boolean;
  reason?: string;
  fresh: ReturnType<SessionLedger["observationsSince"]>;
}

/**
 * Reflector gate: >= 1 observation recorded after the cursor AND either conversation tokens since the
 * cursor >= reflectAfterTokens (DSH semantics, "threshold") or, with autoReflect, enough unreflected
 * observations / high-priority ones ("auto-reflect").
 */
export function reflectorGate(env: Pick<WorkerEnv, "db" | "sessionID" | "config">, ledger: SessionLedger): ReflectorGate {
  const c = env.config;
  const start = ledger.cursors.reflector?.seq;
  const fresh = ledger.observationsSince(start ?? 0);
  if (fresh.length === 0) return { fire: false, fresh };
  let tokens = 0;
  for (const l of renderMessages(listMessages(env.db, env.sessionID, start ?? 0))) tokens += l.tokens;
  if (tokens >= c.reflectAfterTokens) return { fire: true, reason: "threshold", fresh };
  const auto = c.autoReflect && (fresh.length >= c.reflectMinObservations || fresh.filter((o) => o.priority === "high").length >= c.reflectMinHighPriority);
  return auto ? { fire: true, reason: "auto-reflect", fresh } : { fire: false, fresh };
}

export async function runReflector(env: WorkerEnv, ledger: SessionLedger): Promise<StageResult> {
  const gate = reflectorGate(env, ledger);
  if (!gate.fire) return { advanced: false, count: 0 };
  const reason = gate.reason!;
  const fresh = gate.fresh;
  const input = buildReflectorInput(ledger, fresh.map((o) => ({ id: o.id, priority: o.priority, text: o.text })), env.config.reflectorInputMaxTokens);
  let res: { text: string; candidate: ModelCandidate };
  try {
    res = await runWithFallback(env, "reflector", REFLECTOR_SYSTEM, input, {
      strong: strongWanted(env.config, estimateTextTokens(input), fresh.length >= env.config.reflectStrongMinObservations),
    });
  } catch (error) {
    if (!(error instanceof WorkerAbortedError)) rec(env, "reflector", reason, "", false);
    throw error;
  }
  if (env.signal.aborted) throw new WorkerAbortedError();
  const parsed = parseReflections(res.text, ledger.allObservationIds());
  if (parsed.length === 0) {
    rec(env, "reflector", reason, modelId(res.candidate), false);
    return { advanced: false, count: 0 };
  }
  const added = ledger.addReflections(parsed);
  ledger.cursors.reflector = { seq: latestSeq(env.db, env.sessionID), state: "recorded" };
  ledger.commit();
  rec(env, "reflector", reason, modelId(res.candidate), true);
  return { advanced: true, count: added.length };
}

// ----------------------------------------------------------------- dropper

export function buildDropperInput(ledger: SessionLedger, inputMaxTokens: number, pool: number, max: number, target: number): string {
  const coverage = new Map<string, number>();
  for (const r of ledger.reflections) for (const id of r.sourceIds) coverage.set(id, (coverage.get(id) ?? 0) + 1);
  const lines: string[] = [];
  let used = 0;
  for (const o of ledger.activeObservations) {
    if (o.pinned) continue; // user-pinned: never offered to the model
    const line = `- [${o.id}] ${o.priority} [coverage: ${coverage.get(o.id) ?? 0}] ${o.text}`;
    const tokens = estimateTextTokens(line);
    if (lines.length > 0 && used + tokens > Math.max(1, inputMaxTokens)) break;
    lines.push(line);
    used += tokens;
  }
  return [`Active observation pool (${pool} tokens, cap ${max}, target ${target}):`, ...lines].join("\n");
}

export function parseDrops(output: string, active: Set<string>): string[] {
  const match = /<blackhole-drops>([\s\S]*?)<\/blackhole-drops>/.exec(output);
  if (!match) return [];
  let items: unknown;
  try {
    items = JSON.parse(match[1]!.trim());
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];
  const ids: string[] = [];
  for (const item of items) {
    const id = item && typeof item === "object" && typeof (item as any).id === "string" ? (item as any).id : "";
    if (id && active.has(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Deterministic, zero-LLM archive: active observations already covered by a reflection (id in some
 * reflection.sourceIds) with low/medium priority, lowest priority then oldest first, until the pool
 * is <= target. High priority is never touched. Returns the number archived.
 */
export function archiveCovered(ledger: SessionLedger, targetTokens: number): number {
  const covered = new Set<string>();
  for (const r of ledger.reflections) for (const id of r.sourceIds) covered.add(id);
  const rank = (p: Priority) => (p === "low" ? 0 : 1);
  const victims = ledger.activeObservations
    .map((o, i) => ({ o, i }))
    .filter(({ o }) => covered.has(o.id) && o.priority !== "high" && !o.pinned)
    .sort((a, b) => rank(a.o.priority) - rank(b.o.priority) || a.o.timestamp - b.o.timestamp || a.i - b.i);
  let n = 0;
  for (const { o } of victims) {
    if (ledger.activePoolTokens() <= targetTokens) break;
    if (ledger.archiveObservation(o.id)) n++;
  }
  return n;
}

/**
 * Dropper: pool > max -> (auto mode) deterministic archive of reflected low/medium observations; if the pool
 * is still above target the model proposes drops; then deterministic prune to target (low priority, oldest).
 */
export async function runDropper(env: WorkerEnv, ledger: SessionLedger): Promise<StageResult> {
  const before = ledger.activePoolTokens();
  if (before <= env.config.observationsPoolMaxTokens) return { advanced: false, count: 0 };
  // Pinned observations are untouchable: nothing prunable means no model call and no loop.
  if (!ledger.activeObservations.some((o) => !o.pinned)) return { advanced: false, count: 0 };
  let dropped = env.config.dropperMode === "auto" ? archiveCovered(ledger, env.config.observationsPoolTargetTokens) : 0;
  let model = "deterministic";
  if (ledger.activePoolTokens() > env.config.observationsPoolTargetTokens) {
    let proposed: string[] = [];
    try {
      const input = buildDropperInput(ledger, env.config.dropperInputMaxTokens, ledger.activePoolTokens(), env.config.observationsPoolMaxTokens, env.config.observationsPoolTargetTokens);
      const { text, candidate } = await runWithFallback(env, "dropper", DROPPER_SYSTEM, input, { strong: strongWanted(env.config, estimateTextTokens(input)) });
      if (env.signal.aborted) throw new WorkerAbortedError();
      proposed = parseDrops(text, new Set(ledger.activeObservations.filter((o) => !o.pinned).map((o) => o.id)));
      model = modelId(candidate);
    } catch (error) {
      if (error instanceof WorkerAbortedError) throw error; // model failure: deterministic prune below still honors the cap
    }
    for (const id of proposed) if (ledger.archiveObservation(id)) dropped++;
    while (ledger.activePoolTokens() > env.config.observationsPoolTargetTokens) {
      const victim = ledger.lowestValueActive();
      if (!victim) break;
      ledger.archiveObservation(victim.id);
      dropped++;
    }
  }
  if (dropped === 0) {
    rec(env, "dropper", "pool", model, false);
    return { advanced: false, count: 0 };
  }
  ledger.cursors.dropper = { seq: latestSeq(env.db, env.sessionID), state: "recorded" };
  ledger.commit();
  rec(env, "dropper", "pool", model, true);
  return { advanced: true, count: dropped };
}

export interface PipelineOutcome {
  observer: StageResult;
  reflector: StageResult;
  dropper: StageResult;
}

/** observer -> reflector -> dropper, sequentially. Throws on model exhaustion (caller arms the retry gate). */
export async function runPipeline(env: WorkerEnv, ledger: SessionLedger, opts: { observerMinTokens?: number } = {}): Promise<PipelineOutcome> {
  const none: StageResult = { advanced: false, count: 0 };
  const out: PipelineOutcome = { observer: none, reflector: none, dropper: none };
  out.observer = await runObserver(env, ledger, opts.observerMinTokens);
  if (env.signal.aborted) throw new WorkerAbortedError();
  out.reflector = await runReflector(env, ledger);
  if (env.signal.aborted) throw new WorkerAbortedError();
  out.dropper = await runDropper(env, ledger);
  return out;
}
