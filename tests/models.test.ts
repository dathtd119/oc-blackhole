import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { validateField } from "../service/config-schema"
import { MODELS_FILE, MODELS_FILE_MAX_BYTES, MODELS_PER_PROVIDER_MAX, PROVIDERS_MAX, parseModelsCatalog, readModelsCatalog } from "../service/models"
import { addToChain, filterCatalog, hasDecisionModels, inCatalog, isModelId, moveInChain, removeFromChain, reorderChain, triageStatus } from "../panel/chain"

let dir: string
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bh-models-"))
})
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

const valid = {
    version: 1,
    updatedAt: 1234,
    providers: [
        {
            id: "anthropic",
            name: "Anthropic",
            connected: true,
            models: [
                { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", context: 200000, output: 8192, variants: ["low", "high", "low"] },
                { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", enabled: false },
            ],
        },
        { id: "hosting", name: "Hosting", connected: false, models: [{ id: "combo-small", name: "Combo small" }] },
    ],
}

describe("readModelsCatalog", () => {
    it("is unavailable when models.json is missing", () => {
        const result = readModelsCatalog(dir)
        assert.equal(result.available, false)
        assert.deepEqual(result.providers, [])
        assert.match(result.reason ?? "", /not been published/)
    })

    it("is unavailable when malformed", () => {
        for (const text of ["not json", "[]", "null", JSON.stringify({ version: 2, providers: [] }), JSON.stringify({ version: 1, providers: "x" })]) {
            fs.writeFileSync(path.join(dir, MODELS_FILE), text)
            const result = readModelsCatalog(dir)
            assert.equal(result.available, false, text)
            assert.deepEqual(result.providers, [])
        }
    })

    it("returns the sanitized catalog when valid", () => {
        fs.writeFileSync(path.join(dir, MODELS_FILE), JSON.stringify(valid))
        const result = readModelsCatalog(dir)
        assert.equal(result.available, true)
        assert.equal(result.updatedAt, 1234)
        assert.equal(result.providers.length, 2)
        const haiku = result.providers[0]?.models[0]
        assert.deepEqual(haiku, { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", context: 200000, output: 8192, variants: ["low", "high"] })
        assert.equal(result.providers[0]?.models[1]?.enabled, false)
        assert.equal(result.providers[1]?.connected, false)
    })

    it("skips malformed providers/models and duplicates, defaults names", () => {
        const text = JSON.stringify({
            version: 1,
            providers: [
                null,
                { id: "", models: [] },
                { id: "p", models: [{ id: "a" }, { id: "a" }, { name: "no id" }, 5, { id: "b", context: -1, output: "x" }] },
                { id: "p", models: [] },
            ],
        })
        const result = parseModelsCatalog(text)
        assert.equal(result.available, true)
        assert.equal(result.updatedAt, null)
        assert.equal(result.providers.length, 1)
        assert.deepEqual(result.providers[0], {
            id: "p",
            name: "p",
            connected: false,
            models: [{ id: "a", name: "a" }, { id: "b", name: "b" }],
        })
    })

    it("caps file size, providers and models per provider", () => {
        fs.writeFileSync(path.join(dir, MODELS_FILE), " ".repeat(MODELS_FILE_MAX_BYTES + 1))
        const big = readModelsCatalog(dir)
        assert.equal(big.available, false)
        assert.match(big.reason ?? "", /too large/)

        const providers = Array.from({ length: PROVIDERS_MAX + 20 }, (_, i) => ({
            id: `p${i}`,
            models: Array.from({ length: i === 0 ? MODELS_PER_PROVIDER_MAX + 10 : 1 }, (_, j) => ({ id: `m${j}` })),
        }))
        const capped = parseModelsCatalog(JSON.stringify({ version: 1, providers }))
        assert.equal(capped.providers.length, PROVIDERS_MAX)
        assert.equal(capped.providers[0]?.models.length, MODELS_PER_PROVIDER_MAX)
    })
})

describe("model chain helpers", () => {
    it("adds to the end, dedupes and validates the provider/model format", () => {
        assert.deepEqual(addToChain(["a/b"], " c/d "), { ok: true, list: ["a/b", "c/d"] })
        assert.deepEqual(addToChain(["a/b"], "a/b"), { ok: false, reason: "duplicate" })
        assert.deepEqual(addToChain([], "nomodel"), { ok: false, reason: "invalid" })
        const full = Array.from({ length: 16 }, (_, i) => `p/m${i}`)
        assert.deepEqual(addToChain(full, "p/extra"), { ok: false, reason: "full" })
    })

    it("moves, reorders and removes without mutating", () => {
        const list = ["a/1", "b/2", "c/3"]
        assert.deepEqual(moveInChain(list, 1, -1), ["b/2", "a/1", "c/3"])
        assert.deepEqual(moveInChain(list, 1, 1), ["a/1", "c/3", "b/2"])
        assert.deepEqual(moveInChain(list, 0, -1), list)
        assert.deepEqual(moveInChain(list, 2, 1), list)
        assert.deepEqual(reorderChain(list, 0, 2), ["b/2", "c/3", "a/1"])
        assert.deepEqual(reorderChain(list, 2, 0), ["c/3", "a/1", "b/2"])
        assert.deepEqual(removeFromChain(list, 1), ["a/1", "c/3"])
        assert.deepEqual(list, ["a/1", "b/2", "c/3"])
    })

    it("filters by provider and model name, hides unconnected by default", () => {
        const catalog = parseModelsCatalog(JSON.stringify(valid))
        const connectedOnly = filterCatalog(catalog, "", false)
        assert.deepEqual(connectedOnly.groups.map((g) => g.provider.id), ["anthropic"])
        assert.equal(connectedOnly.hiddenMatches, 1)
        assert.deepEqual(filterCatalog(catalog, "", true).groups.map((g) => g.provider.id), ["anthropic", "hosting"])
        assert.deepEqual(filterCatalog(catalog, "haiku", false).groups[0]?.models.map((m) => m.id), ["claude-haiku-5-5"])
        assert.deepEqual(filterCatalog(catalog, "anthropic/sonnet", false).groups[0]?.models.map((m) => m.id), ["claude-sonnet-5-5"])
        const hidden = filterCatalog(catalog, "combo", false)
        assert.equal(hidden.groups.length, 0)
        assert.equal(hidden.hiddenMatches, 1)
    })

    it("only warns about ids missing from an available catalog", () => {
        const catalog = parseModelsCatalog(JSON.stringify(valid))
        assert.equal(inCatalog(catalog, "anthropic/claude-haiku-5-5"), true)
        assert.equal(inCatalog(catalog, "anthropic/unknown"), false)
        assert.equal(inCatalog(null, "x/y"), true)
        assert.equal(inCatalog({ available: false, updatedAt: null, providers: [] }, "x/y"), true)
        assert.equal(isModelId("a/b"), true)
        assert.equal(isModelId("ab"), false)
    })
})

describe("model validation is unchanged by the catalog", () => {
    it("accepts ids that are not in any catalog", () => {
        assert.deepEqual(validateField("models", ["whatever/not-in-catalog"]), { ok: true, value: ["whatever/not-in-catalog"] })
        assert.equal(validateField("models", ["nomodel"]).ok, false)
        assert.equal(validateField("models", ["a/b", "a/b"]).ok, false)
    })
})

describe("decision-kind models", () => {
    const withDecision = {
        version: 1,
        updatedAt: 1,
        providers: [
            {
                id: "anthropic",
                name: "Anthropic",
                connected: true,
                models: [{ id: "claude-haiku-5-5", name: "Haiku" }],
            },
            {
                id: "sysone",
                name: "System One",
                connected: true,
                models: [
                    { id: "jev", name: "Jev", kind: "decision" },
                    { id: "bogus", name: "Bogus", kind: "chatty" },
                ],
            },
        ],
    }

    it("keeps kind decision only and ignores other values", () => {
        const catalog = parseModelsCatalog(JSON.stringify(withDecision))
        const sys = catalog.providers.find((p) => p.id === "sysone")
        assert.equal(sys?.models.find((m) => m.id === "jev")?.kind, "decision")
        assert.equal("kind" in (sys?.models.find((m) => m.id === "bogus") ?? {}), false)
    })

    it("chat pickers hide decision models and decision pickers show only them", () => {
        const catalog = parseModelsCatalog(JSON.stringify(withDecision))
        const chat = filterCatalog(catalog, "", true)
        assert.deepEqual(chat.groups.flatMap((g) => g.models.map((m) => m.id)), ["claude-haiku-5-5", "bogus"])
        const decision = filterCatalog(catalog, "", true, "decision")
        assert.deepEqual(decision.groups.map((g) => g.provider.id), ["sysone"])
        assert.deepEqual(decision.groups[0]?.models.map((m) => m.id), ["jev"])
        assert.deepEqual(filterCatalog(catalog, "haiku", true, "decision").groups, [])
    })

    it("detects decision models in the catalog", () => {
        assert.equal(hasDecisionModels(parseModelsCatalog(JSON.stringify(withDecision))), true)
        assert.equal(hasDecisionModels(null), false)
    })

    it("derives the triage engine from smartTriggers and the chains", () => {
        const dec = ["opencode/jev-1.13-free"]
        assert.deepEqual(triageStatus("model", dec, []), { text: "decision model opencode/jev-1.13-free", tone: "success", needsEnable: false })
        assert.equal(triageStatus("model", [], ["a/b"]).text, "chat models (a/b first)")
        assert.equal(triageStatus("model", [], []).needsEnable, false)
        assert.equal(triageStatus("heuristic", dec, []).needsEnable, true)
        assert.match(triageStatus("off", dec, []).text, /^off/)
    })
})
