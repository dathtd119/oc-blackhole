/**
 * Blackhole stats aggregation.
 *
 * Reads the oc-blackhole memory plugin's on-disk state (read-only):
 *   <root>/<sessionID>/ledger.json   observations, archived, reflections, cursors
 *   <root>/<sessionID>/state.json    memory override, compaction info, injectedHash
 *   <root>/cooldowns.json            per-model cooldowns
 *
 * Everything on disk is untrusted: every field is validated, malformed files
 * are skipped, and nothing here throws.
 */

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Inbox } from "./memory-ops"
import type { FailedOp } from "./memory-ops"

export const PREVIEW_LIMIT = 20
/** Newest observations / reflections / archived returned in `session.items` (detail=1). */
export const DETAIL_LIMIT = 200
/** Sessions listed in `allTime.sessionList`. */
export const SESSION_LIST_LIMIT = 50
const TEXT_LIMIT = 400
const DETAIL_TEXT_LIMIT = 1000
const SOURCE_LIMIT = 100

export type Priority = "high" | "medium" | "low"
export type Stage = "observer" | "reflector" | "dropper"
export type RunStage = Stage | "triage"

export interface ObservationItem {
    id: string
    timestamp: number
    priority: Priority
    text: string
    /** Session message seqs that support this observation. */
    sourceSeqs: number[]
    /** Pinned by the user (absent in old plugin versions -> false). */
    pinned: boolean
    /** "manual" = added by the user (absent in old plugin versions -> "auto"). */
    source: "auto" | "manual"
    /** Archived items only: who removed it ("user" when removed from the UI) and when. */
    removedBy?: string
    removedAt?: number
}

export interface ReflectionItem {
    id: string
    timestamp: number
    text: string
    /** Observation ids this reflection preserves. */
    sourceIds: string[]
}

/** One entry of state.json `lastRuns` (additive, written by newer plugin versions). */
export interface RunInfo {
    stage: RunStage
    at: number
    reason: string
    model: string
    ok: boolean
    /** Observer only: what decided to fire ("decision:<model>" | "chat:<model>" | "heuristic"); absent for threshold runs. */
    engine?: string
    /** Decision-model P(true) when engine is decision:*. */
    probability?: number
}

export interface SessionItems {
    observations: ObservationItem[]
    reflections: ReflectionItem[]
    archived: ObservationItem[]
}

export interface SessionListEntry {
    id: string
    observations: number
    reflections: number
    archived: number
    /** Ledger mtime (epoch ms). */
    updatedAt: number
}

export interface CursorInfo {
    stage: Stage
    seq: number
    state: string
}

export interface Ledger {
    observations: ObservationItem[]
    archived: number
    archivedItems: ObservationItem[]
    reflections: ReflectionItem[]
    cursors: CursorInfo[]
}

/**
 * Auto-compaction snapshot the plugin publishes in state.json (`autoCompaction`; absent in old plugin versions -> null).
 * The plugin computes everything (same helpers as `/blackhole-memory status`); the panel only formats it.
 */
export interface AutoCompaction {
    /** Epoch ms the plugin took the snapshot (the context numbers are as of this time). */
    at: number
    mode: "blackhole" | "native"
    thresholdPct: number
    /** Blackhole owns triggering (blackhole mode and no host auto-compaction conflict). */
    owned: boolean
    /** `dueAt` = absolute epoch ms the idle timer fires; null with `off` = the reason it will not fire. */
    idle: { dueAt: number | null; off: string | null }
    /** Measured usage at `at`; null = unknown (or not Blackhole's trigger). */
    context: { measured: number; limit: number } | null
}

export interface SessionState {
    autoCompaction: AutoCompaction | null
    memory: boolean | null
    lastCompactionAt: number | null
    lastFreedTokens: number | null
    injected: boolean
    idleCompactedAt: number | null
    /** Last failed/cancelled compaction (state.json lastCompactionFailure); null when none. */
    lastCompactionFailure: { at: number; error: string } | null
    lastRuns: RunInfo[]
}

export interface SessionReport {
    id: string
    hasLedger: boolean
    observationCount: number
    byPriority: Record<Priority, number>
    reflectionCount: number
    archivedCount: number
    observationTokens: number
    reflectionTokens: number
    cursors: CursorInfo[]
    memory: boolean | null
    lastCompactionAt: number | null
    lastFreedTokens: number | null
    injected: boolean
    idleCompactedAt: number | null
    autoCompaction: AutoCompaction | null
    lastCompactionFailure: { at: number; error: string } | null
    observations: ObservationItem[]
    reflections: ReflectionItem[]
    lastRuns: RunInfo[]
    /** Op files waiting in the inbox for this session. */
    pendingOps: number
    /** Ops the plugin rejected (inbox/failed), newest first, max 20. */
    failedOps: FailedOp[]
    /** Capped full lists; only present for `detail` requests. */
    items?: SessionItems
}

export interface CooldownInfo {
    key: string
    stage: Stage
    until: string
    reason: string
}

export interface AllTime {
    sessions: number
    observations: number
    reflections: number
    archived: number
    cooldowns: CooldownInfo[]
    sessionList: SessionListEntry[]
}

export interface StatsPayload {
    ok: true
    root: string
    rootMissing: boolean
    session: SessionReport | null
    /** Inbox state of the requested session; also present when it has no ledger yet. */
    pendingOps: number
    failedOps: FailedOp[]
    allTime: AllTime
}

const STAGES: readonly Stage[] = ["observer", "reflector", "dropper"]
const RUN_STAGES: readonly RunStage[] = ["observer", "reflector", "dropper", "triage"]
const LAST_RUNS_MAX = 10
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,124}$/

export function resolveRoot(env: NodeJS.ProcessEnv = process.env): string {
    for (const key of ["OPENCHAMBER_BLACKHOLE_HOME", "BLACKHOLE_HOME"]) {
        const value = env[key]
        if (value && value.trim()) return value
    }
    const xdg = env.XDG_DATA_HOME
    const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), ".local", "share")
    return path.join(base, "opencode", "blackhole")
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null
}

function cleanText(value: unknown): string | null {
    if (typeof value !== "string") return null
    const text = value.replace(/\s+/g, " ").trim()
    if (!text) return null
    return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT - 3)}...` : text
}

/** Rough token estimate (chars / 4), same heuristic the plugin uses. */
function estimateTokens(text: string): number {
    return Math.ceil(text.length / 4)
}

function parseObservations(value: unknown): ObservationItem[] {
    if (!Array.isArray(value)) return []
    const out: ObservationItem[] = []
    for (const raw of value) {
        if (!isRecord(raw)) continue
        const text = typeof raw.text === "string" ? raw.text : null
        if (text === null || !text.trim()) continue
        const priority: Priority =
            raw.priority === "high" || raw.priority === "medium" || raw.priority === "low"
                ? raw.priority
                : "low"
        const removedAt = finiteNumber(raw.removedAt)
        const removedBy = typeof raw.removedBy === "string" && raw.removedBy ? raw.removedBy.slice(0, 40) : null
        out.push({
            id: typeof raw.id === "string" ? raw.id : "",
            timestamp: finiteNumber(raw.timestamp) ?? 0,
            priority,
            text,
            sourceSeqs: Array.isArray(raw.sourceSeqs)
                ? raw.sourceSeqs.filter((n): n is number => typeof n === "number" && Number.isFinite(n)).slice(0, SOURCE_LIMIT)
                : [],
            pinned: raw.pinned === true,
            source: raw.source === "manual" ? "manual" : "auto",
            ...(removedBy ? { removedBy } : {}),
            ...(removedAt !== null ? { removedAt } : {}),
        })
    }
    return out
}

function parseReflections(value: unknown): ReflectionItem[] {
    if (!Array.isArray(value)) return []
    const out: ReflectionItem[] = []
    for (const raw of value) {
        if (!isRecord(raw)) continue
        const text = typeof raw.text === "string" ? raw.text : null
        if (text === null || !text.trim()) continue
        out.push({
            id: typeof raw.id === "string" ? raw.id : "",
            timestamp: finiteNumber(raw.timestamp) ?? 0,
            text,
            sourceIds: Array.isArray(raw.sourceIds)
                ? raw.sourceIds.filter((v): v is string => typeof v === "string").slice(0, SOURCE_LIMIT)
                : [],
        })
    }
    return out
}

export function parseLedger(value: unknown): Ledger | null {
    if (!isRecord(value)) return null
    const cursors: CursorInfo[] = []
    if (isRecord(value.cursors)) {
        for (const stage of STAGES) {
            const raw = value.cursors[stage]
            if (!isRecord(raw)) continue
            const seq = finiteNumber(raw.seq)
            if (seq === null) continue
            cursors.push({ stage, seq, state: typeof raw.state === "string" ? raw.state : "unknown" })
        }
    }
    const archivedItems = parseObservations(value.archived)
    return {
        observations: parseObservations(value.observations),
        archived: archivedItems.length,
        archivedItems,
        reflections: parseReflections(value.reflections),
        cursors,
    }
}

/** Untrusted `autoCompaction` snapshot: anything malformed yields null (panel then shows "unknown"). */
export function parseAutoCompaction(value: unknown): AutoCompaction | null {
    if (!isRecord(value)) return null
    const at = finiteNumber(value.at)
    const thresholdPct = finiteNumber(value.thresholdPct)
    if (at === null || thresholdPct === null || !isRecord(value.idle)) return null
    const mode = value.mode === "blackhole" ? "blackhole" : value.mode === "native" ? "native" : null
    if (!mode) return null
    const dueAt = finiteNumber(value.idle.dueAt)
    const off = cleanText(value.idle.off)?.slice(0, 120) ?? null
    let context: AutoCompaction["context"] = null
    if (isRecord(value.context)) {
        const measured = finiteNumber(value.context.measured)
        const limit = finiteNumber(value.context.limit)
        if (measured !== null && limit !== null && limit > 0 && measured >= 0) context = { measured, limit }
    }
    return { at, mode, thresholdPct, owned: value.owned === true, idle: { dueAt, off: dueAt === null ? (off ?? "unknown") : null }, context }
}

export function parseState(value: unknown): SessionState {
    const state: SessionState = {
        autoCompaction: null,
        memory: null,
        lastCompactionAt: null,
        lastFreedTokens: null,
        injected: false,
        idleCompactedAt: null,
        lastCompactionFailure: null,
        lastRuns: [],
    }
    if (!isRecord(value)) return state
    if (typeof value.memory === "boolean") state.memory = value.memory
    state.lastCompactionAt = finiteNumber(value.lastCompactionAt)
    state.lastFreedTokens = finiteNumber(value.lastFreedTokens)
    state.injected = typeof value.injectedHash === "string" && value.injectedHash.length > 0
    state.idleCompactedAt = finiteNumber(value.idleCompactedAt)
    state.autoCompaction = parseAutoCompaction(value.autoCompaction)
    state.lastRuns = parseLastRuns(value.lastRuns)
    const failure = value.lastCompactionFailure
    if (isRecord(failure)) {
        const at = finiteNumber(failure.at)
        const error = cleanText(failure.error)
        if (at !== null && error) state.lastCompactionFailure = { at, error: error.slice(0, 300) }
    }
    return state
}

/** Additive field: absent, wrong-typed or partially malformed input yields what is valid. Newest first. */
export function parseLastRuns(value: unknown): RunInfo[] {
    if (!Array.isArray(value)) return []
    const out: RunInfo[] = []
    for (const raw of value) {
        if (!isRecord(raw)) continue
        const stage = RUN_STAGES.find((s) => s === raw.stage)
        const at = finiteNumber(raw.at)
        if (!stage || at === null) continue
        const run: RunInfo = {
            stage,
            at,
            reason: cleanText(raw.reason)?.slice(0, 80) ?? "",
            model: cleanText(raw.model)?.slice(0, 200) ?? "",
            ok: raw.ok === true,
        }
        const engine = cleanText(raw.engine)?.slice(0, 200)
        if (engine) run.engine = engine
        const probability = finiteNumber(raw.probability)
        if (probability !== null && probability >= 0 && probability <= 1) run.probability = probability
        out.push(run)
    }
    out.sort((a, b) => b.at - a.at)
    return out.slice(0, LAST_RUNS_MAX)
}

export function parseCooldowns(value: unknown, now: number): CooldownInfo[] {
    if (!isRecord(value)) return []
    const out: CooldownInfo[] = []
    for (const [key, raw] of Object.entries(value)) {
        if (!isRecord(raw) || typeof raw.until !== "string") continue
        const until = Date.parse(raw.until)
        if (!Number.isFinite(until) || until <= now) continue
        const stage: Stage = STAGES.find((s) => s === raw.stage) ?? "observer"
        out.push({
            key,
            stage,
            until: new Date(until).toISOString(),
            reason: cleanText(raw.reason) ?? "",
        })
    }
    out.sort((a, b) => Date.parse(a.until) - Date.parse(b.until))
    return out
}

interface CacheEntry<T> {
    mtimeMs: number
    size: number
    value: T
}

export class StatsStore {
    private readonly cache = new Map<string, CacheEntry<unknown>>()
    private readonly inbox: Inbox

    constructor(readonly root: string = resolveRoot()) {
        this.inbox = new Inbox(root)
    }

    /** Parse a JSON file, cached by mtime+size. Returns undefined when missing/malformed. */
    private readJson<T>(file: string, parse: (raw: unknown) => T): T | undefined {
        let stat: fs.Stats
        try {
            stat = fs.statSync(file)
        } catch {
            this.cache.delete(file)
            return undefined
        }
        if (!stat.isFile()) return undefined
        const cached = this.cache.get(file)
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            return cached.value as T
        }
        try {
            const value = parse(JSON.parse(fs.readFileSync(file, "utf-8")))
            this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value })
            return value
        } catch {
            this.cache.delete(file)
            return undefined
        }
    }

    private readLedger(sessionId: string): Ledger | undefined {
        const ledger = this.readJson(
            path.join(this.root, sessionId, "ledger.json"),
            (raw) => parseLedger(raw),
        )
        return ledger ?? undefined
    }

    private listSessionIds(): string[] {
        try {
            return fs
                .readdirSync(this.root, { withFileTypes: true })
                .filter((entry) => entry.isDirectory() && SESSION_ID.test(entry.name))
                .map((entry) => entry.name)
        } catch {
            return []
        }
    }

    private sessionReport(sessionId: string, detail: boolean): SessionReport | null {
        if (!SESSION_ID.test(sessionId)) return null
        const ledger = this.readLedger(sessionId)
        const state =
            this.readJson(path.join(this.root, sessionId, "state.json"), (raw) => parseState(raw)) ??
            parseState(null)
        if (!ledger && !fs.existsSync(path.join(this.root, sessionId, "state.json"))) return null

        const observations = ledger?.observations ?? []
        const reflections = ledger?.reflections ?? []
        const byPriority: Record<Priority, number> = { high: 0, medium: 0, low: 0 }
        let observationTokens = 0
        for (const o of observations) {
            byPriority[o.priority]++
            observationTokens += estimateTokens(o.text)
        }
        let reflectionTokens = 0
        for (const r of reflections) reflectionTokens += estimateTokens(r.text)

        // pinned first, then newest
        const sorted = <T extends { timestamp: number; pinned?: boolean }>(items: T[]): T[] =>
            [...items].sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.timestamp - a.timestamp)
        const newestFirst = <T extends { timestamp: number; pinned?: boolean }>(items: T[]): T[] =>
            sorted(items).slice(0, PREVIEW_LIMIT)
        const newest = <T extends { timestamp: number; pinned?: boolean }>(items: T[]): T[] =>
            sorted(items).slice(0, DETAIL_LIMIT)
        const inbox = this.inbox.state(sessionId)
        const detailText = (text: string): string => {
            const clean = text.replace(/\s+/g, " ").trim()
            return clean.length > DETAIL_TEXT_LIMIT ? `${clean.slice(0, DETAIL_TEXT_LIMIT - 3)}...` : clean
        }

        return {
            id: sessionId,
            hasLedger: Boolean(ledger),
            observationCount: observations.length,
            byPriority,
            reflectionCount: reflections.length,
            archivedCount: ledger?.archived ?? 0,
            observationTokens,
            reflectionTokens,
            cursors: ledger?.cursors ?? [],
            ...state,
            pendingOps: inbox.pendingOps,
            failedOps: inbox.failedOps,
            observations: newestFirst(observations).map((o) => ({ ...o, text: cleanText(o.text) ?? "" })),
            reflections: newestFirst(reflections).map((r) => ({ ...r, text: cleanText(r.text) ?? "" })),
            ...(detail
                ? {
                      items: {
                          observations: newest(observations).map((o) => ({ ...o, text: detailText(o.text) })),
                          reflections: newest(reflections).map((r) => ({ ...r, text: detailText(r.text) })),
                          archived: newest(ledger?.archivedItems ?? []).map((o) => ({ ...o, text: detailText(o.text) })),
                      },
                  }
                : {}),
        }
    }

    getStats(sessionId: string | null, now: number = Date.now(), detail = false): StatsPayload {
        let rootMissing = false
        try {
            rootMissing = !fs.statSync(this.root).isDirectory()
        } catch {
            rootMissing = true
        }

        const allTime: AllTime = { sessions: 0, observations: 0, reflections: 0, archived: 0, cooldowns: [], sessionList: [] }
        if (!rootMissing) {
            for (const id of this.listSessionIds()) {
                const ledger = this.readLedger(id)
                if (!ledger) continue
                let updatedAt = 0
                try {
                    updatedAt = Math.round(fs.statSync(path.join(this.root, id, "ledger.json")).mtimeMs)
                } catch {
                    // raced with deletion; keep 0
                }
                allTime.sessionList.push({
                    id,
                    observations: ledger.observations.length,
                    reflections: ledger.reflections.length,
                    archived: ledger.archived,
                    updatedAt,
                })
                allTime.sessions++
                allTime.observations += ledger.observations.length
                allTime.reflections += ledger.reflections.length
                allTime.archived += ledger.archived
            }
            const rawCooldowns = this.readJson<unknown>(path.join(this.root, "cooldowns.json"), (raw) => raw)
            allTime.cooldowns = rawCooldowns === undefined ? [] : parseCooldowns(rawCooldowns, now)
            allTime.sessionList.sort((a, b) => b.updatedAt - a.updatedAt)
            allTime.sessionList = allTime.sessionList.slice(0, SESSION_LIST_LIMIT)
        }

        const inbox =
            sessionId && SESSION_ID.test(sessionId) ? this.inbox.state(sessionId) : { pendingOps: 0, failedOps: [] }
        return {
            ok: true,
            root: this.root,
            rootMissing,
            session: sessionId && !rootMissing ? this.sessionReport(sessionId, detail) : null,
            pendingOps: inbox.pendingOps,
            failedOps: inbox.failedOps,
            allTime,
        }
    }
}
