import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { ConfigError, ConfigStore } from "../service/config"
import { BUILTIN_DEFAULTS, FIELDS, validateField } from "../service/config-schema"
import { StatsStore } from "../service/stats"

let dir: string
let store: ConfigStore

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bh-config-"))
    store = new ConfigStore(dir)
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

const readFile = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf-8"))

function status(fn: () => unknown): number {
    try {
        fn()
    } catch (error) {
        if (error instanceof ConfigError) return error.status
        throw error
    }
    return 0
}

describe("validateField", () => {
    it("accepts valid values", () => {
        assert.deepEqual(validateField("memory", false), { ok: true, value: false })
        assert.deepEqual(validateField("observeAfterTokens", 0), { ok: true, value: 0 })
        assert.deepEqual(validateField("idleCompactMinutes", 35791), { ok: true, value: 35791 })
        assert.deepEqual(validateField("smartEarlyRatio", 0.25), { ok: true, value: 0.25 })
        assert.deepEqual(validateField("smartEarlyRatio", 0.2), { ok: true, value: 0.2 })
        assert.deepEqual(validateField("dropperMode", "prune"), { ok: true, value: "prune" })
        assert.deepEqual(validateField("models", [" anthropic/claude-haiku-5-5 "]), {
            ok: true,
            value: ["anthropic/claude-haiku-5-5"],
        })
    })

    it("rejects invalid values", () => {
        for (const [key, value] of [
            ["observeAfterTokens", -1],
            ["observeAfterTokens", 1.5],
            ["observeAfterTokens", "10"],
            ["cooldownHours", Number.NaN],
            ["smartEarlyRatio", 1.1],
            ["smartEarlyRatio", 0.1],
            ["injectionBudgetRatio", -0.1],
            ["smartTriggers", "always"],
            ["dropperMode", "x"],
            ["memory", "true"],
            ["models", "a/b"],
            ["models", ["nomodel"]],
            ["models", ["a/b", "a/b"]],
            ["observerModels", ["bad model/x"]],
            ["observerModels", [1]],
            ["nope", 1],
            ["idleCompactMinutes", 35792],
            ["idleCompactMinutes", 1e9],
        ] as const) {
            assert.equal(validateField(key, value).ok, false, `${key}=${JSON.stringify(value)}`)
        }
    })

    it("has a unique key per field and a default that validates", () => {
        assert.equal(new Set(FIELDS.map((f) => f.key)).size, FIELDS.length)
        for (const f of FIELDS) assert.equal(validateField(f.key, BUILTIN_DEFAULTS[f.key]).ok, true, f.key)
    })
})

describe("ConfigStore", () => {
    it("falls back to builtin defaults when the plugin has not reported", () => {
        const cfg = store.getConfig()
        assert.equal(cfg.pluginReported, false)
        assert.equal(cfg.defaults.observeAfterTokens, 15000)
        assert.equal(cfg.defaults.smartTriggers, "heuristic")
        assert.deepEqual(cfg.defaults.models, [])
        assert.deepEqual(cfg.file, {})
        assert.deepEqual(cfg.envOverrides, {})
        assert.deepEqual(cfg.effective, cfg.defaults)
    })

    it("derives file and effective from config.json without a plugin report", () => {
        fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ version: 1, cooldownHours: 3, bogus: 1, flushMinTokens: -5 }))
        const cfg = store.getConfig()
        assert.deepEqual(cfg.file, { cooldownHours: 3 })
        assert.equal(cfg.effective.cooldownHours, 3)
    })

    it("returns plugin-reported defaults, effective values and env locks", () => {
        fs.writeFileSync(
            path.join(dir, "effective-config.json"),
            JSON.stringify({
                version: 1,
                updatedAt: 123,
                defaults: { cooldownHours: 2 },
                file: {},
                effective: { cooldownHours: 9, memory: false },
                envOverrides: { cooldownHours: "BLACKHOLE_COOLDOWN_HOURS", nope: "X" },
            }),
        )
        const cfg = store.getConfig()
        assert.equal(cfg.pluginReported, true)
        assert.equal(cfg.pluginUpdatedAt, 123)
        assert.equal(cfg.defaults.cooldownHours, 2)
        assert.equal(cfg.defaults.retryGateMs, 30000)
        assert.equal(cfg.effective.cooldownHours, 9)
        assert.deepEqual(cfg.envOverrides, { cooldownHours: "BLACKHOLE_COOLDOWN_HOURS" })
        assert.equal(status(() => store.update({ set: { cooldownHours: 4 } })), 409)
        assert.equal(fs.existsSync(path.join(dir, "config.json")), false)
        // unsetting a locked key stays allowed (only the file entry is removed)
        assert.equal(status(() => store.update({ unset: ["cooldownHours"] })), 0)
    })

    it("writes atomically, preserves unknown keys, leaves no temp files", () => {
        fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ version: 1, futureKey: { a: 1 }, memory: false }))
        const cfg = store.update({ set: { observeAfterTokens: 1000, observerModels: ["a/b", "c/d"] } })
        assert.deepEqual(readFile(), {
            version: 1,
            futureKey: { a: 1 },
            memory: false,
            observeAfterTokens: 1000,
            observerModels: ["a/b", "c/d"],
        })
        assert.equal(cfg.file.observeAfterTokens, 1000)
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [])
        store.update({ unset: ["memory"] })
        assert.equal("memory" in readFile(), false)
        assert.deepEqual(readFile().futureKey, { a: 1 })
    })

    it("rejects unknown keys, bad values and bad bodies with 400 and writes nothing", () => {
        assert.equal(status(() => store.update({ set: { nope: 1 } })), 400)
        assert.equal(status(() => store.update({ unset: ["nope"] })), 400)
        assert.equal(status(() => store.update({ set: { smartEarlyRatio: 0.1 } })), 400)
        assert.equal(status(() => store.update({ set: { cooldownHours: -1, memory: true } })), 400)
        assert.equal(status(() => store.update({ set: {}, extra: 1 })), 400)
        assert.equal(status(() => store.update({})), 400)
        assert.equal(status(() => store.update([])), 400)
        assert.equal(status(() => store.update({ set: { memory: true }, unset: ["memory"] })), 400)
        assert.equal(status(() => store.reset({ keys: ["nope"] })), 400)
        assert.equal(status(() => store.reset({ foo: 1 })), 400)
        assert.equal(fs.existsSync(path.join(dir, "config.json")), false)
    })

    it("resets selected keys or everything, keeping unknown keys", () => {
        store.update({ set: { memory: false, cooldownHours: 5 } })
        fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ...readFile(), keep: true }))
        store.reset({ keys: ["memory"] })
        assert.deepEqual(readFile(), { version: 1, cooldownHours: 5, keep: true })
        store.reset({})
        assert.deepEqual(readFile(), { version: 1, keep: true })
    })

    it("refuses writes over a malformed config.json but allows reset all", () => {
        fs.writeFileSync(path.join(dir, "config.json"), "{not json")
        assert.equal(store.getConfig().fileError !== null, true)
        assert.equal(status(() => store.update({ set: { memory: true } })), 409)
        assert.equal(status(() => store.reset({ keys: ["memory"] })), 409)
        assert.equal(status(() => store.reset({})), 0)
        assert.deepEqual(readFile(), { version: 1 })
        assert.equal(store.getConfig().fileError, null)
    })
})

describe("stats detail shape", () => {
    it("exposes ids, sourceIds, lastRuns, session list and capped lists", () => {
        const sdir = path.join(dir, "ses_x")
        fs.mkdirSync(sdir)
        const observations = Array.from({ length: 230 }, (_, i) => ({
            id: `o${i}`,
            timestamp: i,
            priority: "low",
            text: `obs ${i}`,
            sourceSeqs: [i, i + 1],
            recordedAtSeq: 1,
        }))
        fs.writeFileSync(
            path.join(sdir, "ledger.json"),
            JSON.stringify({
                version: 1,
                observations,
                archived: [{ id: "z", timestamp: 5, priority: "high", text: "gone", sourceSeqs: [1], recordedAtSeq: 1 }],
                reflections: [{ id: "r1", timestamp: 9, text: "refl", sourceIds: ["o1", 7] }],
                cursors: {},
            }),
        )
        fs.writeFileSync(
            path.join(sdir, "state.json"),
            JSON.stringify({
                lastRuns: [
                    { stage: "observer", at: 10, reason: "triage", model: "a/b", ok: true, engine: "decision:opencode/jev-1.13-free", probability: 0.91 },
                    { stage: "reflector", at: 20, reason: "signal:topic-shift", model: "c/d", ok: false },
                    { stage: "bogus", at: 30, reason: "x", model: "x", ok: true },
                    "junk",
                ],
            }),
        )
        const stats = new StatsStore(dir)
        const plain = stats.getStats("ses_x")
        assert.equal(plain.session?.items, undefined)
        assert.equal(plain.session?.observations.length, 20)
        assert.deepEqual(plain.session?.lastRuns.map((r) => r.stage), ["reflector", "observer"])
        const observer = plain.session?.lastRuns.find((r) => r.stage === "observer")
        assert.equal(observer?.engine, "decision:opencode/jev-1.13-free")
        assert.equal(observer?.probability, 0.91)
        assert.equal(plain.session?.lastRuns.find((r) => r.stage === "reflector")?.engine, undefined)
        assert.equal(plain.allTime.sessionList[0]?.id, "ses_x")

        const full = stats.getStats("ses_x", Date.now(), true).session
        assert.equal(full?.items?.observations.length, 200)
        assert.equal(full?.items?.observations[0]?.id, "o229")
        assert.deepEqual(full?.items?.observations[0]?.sourceSeqs, [229, 230])
        assert.deepEqual(full?.items?.reflections[0]?.sourceIds, ["o1"])
        assert.equal(full?.items?.archived[0]?.id, "z")
        assert.equal(full?.observationCount, 230)
    })

    it("treats absent lastRuns as empty", () => {
        const sdir = path.join(dir, "ses_y")
        fs.mkdirSync(sdir)
        fs.writeFileSync(path.join(sdir, "state.json"), JSON.stringify({ memory: true }))
        assert.deepEqual(new StatsStore(dir).getStats("ses_y").session?.lastRuns, [])
    })
})

describe("decision triage settings", () => {
    it("exposes the decision chain and threshold with strict validation", () => {
        const chain = FIELDS.find((f) => f.key === "smartTriageDecisionModels")
        assert.equal(chain?.kind, "models")
        assert.equal(chain?.modelKind, "decision")
        assert.equal(chain?.group, "models")
        assert.equal(FIELDS.find((f) => f.key === "smartTriageDecisionThreshold")?.group, "models")
        assert.deepEqual(BUILTIN_DEFAULTS.smartTriageDecisionModels, [])
        assert.equal(BUILTIN_DEFAULTS.smartTriageDecisionThreshold, 0.6)
        assert.equal(FIELDS.filter((f) => f.modelKind === "decision").length, 1)
        assert.equal(validateField("smartTriageDecisionModels", ["sysone/jev"]).ok, true)
        assert.equal(validateField("smartTriageDecisionModels", ["nomodel"]).ok, false)
        assert.equal(validateField("smartTriageDecisionThreshold", 0.5).ok, true)
        assert.equal(validateField("smartTriageDecisionThreshold", 0.95).ok, true)
        assert.equal(validateField("smartTriageDecisionThreshold", 0.49).ok, false)
        assert.equal(validateField("smartTriageDecisionThreshold", 0.96).ok, false)
        assert.equal(validateField("smartTriageDecisionThreshold", "0.7").ok, false)
    })
})

describe("compaction owner settings", () => {
    it("schema: compactionMode enum and compactThresholdPct 40-95", () => {
        assert.equal(BUILTIN_DEFAULTS.compactionMode, "native")
        assert.equal(BUILTIN_DEFAULTS.compactThresholdPct, 70)
        assert.equal(validateField("compactionMode", "blackhole").ok, true)
        assert.equal(validateField("compactionMode", "auto").ok, false)
        assert.equal(validateField("compactThresholdPct", 40).ok, true)
        assert.equal(validateField("compactThresholdPct", 95).ok, true)
        assert.equal(validateField("compactThresholdPct", 39).ok, false)
        assert.equal(validateField("compactThresholdPct", 96).ok, false)
        const owner = FIELDS.find((f) => f.key === "compactionMode")
        assert.match(owner?.description ?? "", /owns \/compact/)
        assert.match(owner?.description ?? "", /\/compact-native/)
        const idle = FIELDS.find((f) => f.key === "idleCompactMinutes")
        assert.match(idle?.description ?? "", /location_idle_timeout/)
    })

    it("payload carries the plugin's compactionConflict / hostCompactionAuto", () => {
        assert.equal(store.getConfig().compactionConflict, false)
        assert.equal(store.getConfig().compactionAutoUnknown, false)
        assert.equal(store.getConfig().hostCompactionAuto, null)
        fs.writeFileSync(
            path.join(dir, "effective-config.json"),
            JSON.stringify({
                version: 1,
                updatedAt: 1,
                defaults: {},
                file: {},
                effective: { compactionMode: "blackhole" },
                envOverrides: {},
                compactionConflict: true,
                compactionAutoUnknown: true,
                hostCompactionAuto: true,
            }),
        )
        const cfg = store.getConfig()
        assert.equal(cfg.compactionConflict, true)
        assert.equal(cfg.compactionAutoUnknown, true)
        assert.equal(cfg.hostCompactionAuto, true)
        assert.equal(cfg.effective.compactionMode, "blackhole")
    })
})
