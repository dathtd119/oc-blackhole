import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { PREVIEW_LIMIT, StatsStore, parseCooldowns, resolveRoot } from "../service/stats"

let dir: string

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bh-stats-"))
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

function write(rel: string, content: unknown): void {
    const file = path.join(dir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
}

const obs = (id: string, timestamp: unknown, priority: string, text: string) => ({
    id,
    timestamp,
    priority,
    text,
    sourceSeqs: [1],
    recordedAtSeq: 1,
})

describe("session report", () => {
    it("aggregates ledger and state", () => {
        write("ses_a/ledger.json", {
            version: 1,
            observations: [
                obs("a", 100, "high", "first"),
                obs("b", 300, "low", "third newest"),
                obs("c", 200, "medium", "second"),
            ],
            archived: [obs("d", 1, "low", "old")],
            reflections: [{ id: "r1", timestamp: 50, text: "x".repeat(40), sourceIds: ["a"] }],
            cursors: { observer: { seq: 17, state: "recorded" }, bogus: { seq: 1, state: "x" } },
        })
        write("ses_a/state.json", {
            memory: false,
            lastCompactionAt: 1000,
            lastFreedTokens: 1510,
            injectedHash: "abc",
        })
        const payload = new StatsStore(dir).getStats("ses_a")
        const s = payload.session
        assert.ok(s)
        assert.equal(s.observationCount, 3)
        assert.deepEqual(s.byPriority, { high: 1, medium: 1, low: 1 })
        assert.equal(s.archivedCount, 1)
        assert.equal(s.reflectionCount, 1)
        assert.equal(s.reflectionTokens, 10)
        assert.deepEqual(s.cursors, [{ stage: "observer", seq: 17, state: "recorded" }])
        assert.equal(s.memory, false)
        assert.equal(s.lastFreedTokens, 1510)
        assert.equal(s.injected, true)
        assert.deepEqual(
            s.observations.map((o) => o.id),
            ["b", "c", "a"],
        )
        assert.equal(payload.allTime.sessions, 1)
        assert.equal(payload.allTime.observations, 3)
        assert.equal(payload.allTime.archived, 1)
    })

    it("caps previews", () => {
        const many = Array.from({ length: 30 }, (_, i) => obs(`o${i}`, i, "low", `text ${i}`))
        write("ses_a/ledger.json", { version: 1, observations: many })
        const s = new StatsStore(dir).getStats("ses_a").session
        assert.ok(s)
        assert.equal(s.observationCount, 30)
        assert.equal(s.observations.length, PREVIEW_LIMIT)
        assert.equal(s.observations[0]?.id, "o29")
    })

    it("returns null for unknown, invalid or traversal session ids", () => {
        write("ses_a/ledger.json", { version: 1, observations: [] })
        const store = new StatsStore(dir)
        assert.equal(store.getStats("ses_missing").session, null)
        assert.equal(store.getStats("../ses_a").session, null)
        assert.equal(store.getStats(null).session, null)
    })

    it("state without ledger still reports", () => {
        write("ses_a/state.json", { memory: true })
        const s = new StatsStore(dir).getStats("ses_a").session
        assert.ok(s)
        assert.equal(s.hasLedger, false)
        assert.equal(s.memory, true)
        assert.equal(s.injected, false)
    })
})

describe("malformed input", () => {
    it("skips malformed files and entries without throwing", () => {
        write("ses_bad/ledger.json", "{not json")
        write("ses_arr/ledger.json", "[]")
        write("ses_ok/ledger.json", {
            observations: [null, 5, { text: 3 }, { text: "  " }, obs("g", "nan", "weird", "good")],
            reflections: "nope",
            archived: 7,
            cursors: { observer: { seq: "x" }, reflector: { seq: 2 } },
        })
        write("ses_ok/state.json", { memory: "yes", lastFreedTokens: "many", injectedHash: 5 })
        write("cooldowns.json", "garbage")
        const store = new StatsStore(dir)
        const payload = store.getStats("ses_ok")
        assert.equal(payload.allTime.sessions, 1)
        const s = payload.session
        assert.ok(s)
        assert.equal(s.observationCount, 1)
        assert.equal(s.observations[0]?.priority, "low")
        assert.equal(s.observations[0]?.timestamp, 0)
        assert.equal(s.reflectionCount, 0)
        assert.equal(s.archivedCount, 0)
        assert.deepEqual(s.cursors, [{ stage: "reflector", seq: 2, state: "unknown" }])
        assert.equal(s.memory, null)
        assert.equal(s.lastFreedTokens, null)
        assert.equal(s.injected, false)
        assert.deepEqual(payload.allTime.cooldowns, [])
        assert.equal(store.getStats("ses_bad").session, null)
    })

    it("reports a missing root", () => {
        const payload = new StatsStore(path.join(dir, "nope")).getStats("ses_a")
        assert.equal(payload.rootMissing, true)
        assert.equal(payload.session, null)
        assert.equal(payload.allTime.sessions, 0)
    })
})

describe("cache", () => {
    it("re-reads when the file changes", () => {
        write("ses_a/ledger.json", { observations: [obs("a", 1, "low", "one")] })
        const store = new StatsStore(dir)
        assert.equal(store.getStats("ses_a").session?.observationCount, 1)
        write("ses_a/ledger.json", { observations: [obs("a", 1, "low", "one"), obs("b", 2, "low", "two")] })
        assert.equal(store.getStats("ses_a").session?.observationCount, 2)
    })
})

describe("cooldowns", () => {
    const now = Date.parse("2026-12-14T12:00:00Z")

    it("keeps only future entries, soonest first", () => {
        const out = parseCooldowns(
            {
                "observer/p/old": { until: "2026-12-14T11:00:00Z", reason: "r", stage: "observer" },
                "dropper/p/b": { until: "2026-12-14T15:00:00Z", reason: "later", stage: "dropper" },
                "observer/p/a": { until: "2026-12-14T13:00:00Z", reason: "soon", stage: "observer" },
                "bad/1": { until: "not a date" },
                "bad/2": "x",
            },
            now,
        )
        assert.deepEqual(
            out.map((c) => c.key),
            ["observer/p/a", "dropper/p/b"],
        )
        assert.equal(out[0]?.reason, "soon")
        assert.equal(out[1]?.stage, "dropper")
    })

    it("flows through getStats", () => {
        write("cooldowns.json", { "reflector/p/m": { until: "2026-12-14T13:00:00Z", reason: "429", stage: "reflector" } })
        const payload = new StatsStore(dir).getStats(null, now)
        assert.equal(payload.allTime.cooldowns.length, 1)
        assert.equal(payload.allTime.cooldowns[0]?.stage, "reflector")
    })
})

describe("resolveRoot", () => {
    it("honours env precedence", () => {
        assert.equal(resolveRoot({ OPENCHAMBER_BLACKHOLE_HOME: "/a", BLACKHOLE_HOME: "/b" }), "/a")
        assert.equal(resolveRoot({ BLACKHOLE_HOME: "/b" }), "/b")
        assert.equal(resolveRoot({ XDG_DATA_HOME: "/x" }), path.join("/x", "opencode", "blackhole"))
    })
})

describe("lastCompactionFailure", () => {
    it("is surfaced from state.json and ignored when malformed", () => {
        write("ses_f/state.json", { lastCompactionAt: 5, lastCompactionFailure: { at: 10, error: "Compaction cancelled" } })
        write("ses_g/state.json", { lastCompactionFailure: { at: "x", error: 3 } })
        write("ses_h/state.json", { memory: true })
        const store = new StatsStore(dir)
        assert.deepEqual(store.getStats("ses_f").session?.lastCompactionFailure, { at: 10, error: "Compaction cancelled" })
        assert.equal(store.getStats("ses_g").session?.lastCompactionFailure, null)
        assert.equal(store.getStats("ses_h").session?.lastCompactionFailure, null)
    })
})

describe("autoCompaction snapshot", () => {
    it("is surfaced from state.json, null when absent or malformed", () => {
        const snap = {
            at: 1000,
            mode: "blackhole",
            thresholdPct: 70,
            owned: true,
            idle: { dueAt: 5000, off: null },
            context: { measured: 480, limit: 1000 },
        }
        write("ses_ac1/state.json", { autoCompaction: snap })
        write("ses_ac2/state.json", { memory: true })
        write("ses_ac3/state.json", { autoCompaction: { at: "x", mode: "blackhole", thresholdPct: 70, idle: {} } })
        write("ses_ac4/state.json", {
            autoCompaction: { ...snap, idle: { dueAt: null, off: "not armed" }, context: { measured: 5, limit: 0 } },
        })
        const store = new StatsStore(dir)
        assert.deepEqual(store.getStats("ses_ac1").session?.autoCompaction, snap)
        assert.equal(store.getStats("ses_ac2").session?.autoCompaction, null)
        assert.equal(store.getStats("ses_ac3").session?.autoCompaction, null)
        const four = store.getStats("ses_ac4").session?.autoCompaction
        assert.deepEqual(four?.idle, { dueAt: null, off: "not armed" })
        assert.equal(four?.context, null)
    })
})
