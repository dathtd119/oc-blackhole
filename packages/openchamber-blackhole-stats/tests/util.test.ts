import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { AutoCompaction } from "../service/stats"
import { autoCompactionBrief, autoCompactionRows, contextLine, idleCountdown } from "../panel/util"

const NOW = 1_000_000
const base: AutoCompaction = {
    at: NOW,
    mode: "blackhole",
    thresholdPct: 70,
    owned: true,
    idle: { dueAt: NOW + 41 * 60_000 - 1000, off: null },
    context: { measured: 480, limit: 1000 },
}

describe("auto compaction formatting", () => {
    it("blackhole mode with armed idle timer", () => {
        assert.equal(contextLine(base), "48% of window, auto compaction at 70% (about 220 tokens left)")
        assert.equal(idleCountdown(base, NOW), "in 41m")
        assert.equal(autoCompactionBrief(base, NOW), "context 48%/70%, idle compaction in 41m")
        // countdown follows the clock between data refreshes
        assert.equal(idleCountdown(base, NOW + 10 * 60_000), "in 31m")
        assert.equal(idleCountdown(base, NOW + 42 * 60_000), "due")
    })

    it("idle off keeps the plugin's reason", () => {
        const off = { ...base, idle: { dueAt: null, off: "not armed: arms when the session goes idle" } }
        assert.equal(idleCountdown(off, NOW), "off (not armed: arms when the session goes idle)")
        assert.equal(autoCompactionBrief(off, NOW), "context 48%/70%, idle compaction off")
    })

    it("usage unknown, threshold reached, native, backed off, no snapshot", () => {
        assert.equal(contextLine({ ...base, context: null }), "unknown, auto compaction at 70%")
        assert.equal(contextLine({ ...base, context: { measured: 750, limit: 1000 } }), "75% of window, auto compaction at 70% (threshold reached)")
        assert.equal(contextLine({ ...base, mode: "native", owned: false, context: null }), "handled by OpenCode (native mode)")
        assert.match(contextLine({ ...base, owned: false, context: null }), /off \(backed off/)
        assert.deepEqual(autoCompactionRows(null), [{ label: "Auto compaction", value: "unknown (not published yet)" }])
        assert.equal(autoCompactionBrief(null), null)
        const rows = autoCompactionRows(base, NOW)
        assert.deepEqual(rows.map((r) => r.label), ["Auto compaction", "Next idle compaction"])
        assert.equal(rows[1]!.value, "in 41m")
    })
})
