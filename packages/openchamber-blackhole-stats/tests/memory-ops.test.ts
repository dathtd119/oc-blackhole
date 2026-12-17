import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { ConfigError } from "../service/config"
import {
    COMPACT_MODE_DEFAULT,
    normalizeCompactMode,
    normalizeRecentLimit,
    validateCompactMode,
    validateRecentLimit,
} from "../service/config-schema"
import { Inbox, OPS_MAX, validateOps } from "../service/memory-ops"
import { StatsStore } from "../service/stats"

let dir: string

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bh-ops-"))
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

const rejects = (body: unknown): void => {
    assert.throws(
        () => validateOps(body),
        (error) => error instanceof ConfigError && error.status === 400,
    )
}

describe("validateOps", () => {
    it("accepts every op kind", () => {
        const out = validateOps({
            sessionId: "ses_abc123",
            ops: [
                { op: "pin", targetId: "a" },
                { op: "unpin", targetId: "a" },
                { op: "remove", targetId: "a" },
                { op: "restore", targetId: "a" },
                { op: "edit", targetId: "a", text: "  new  ", priority: "high" },
                { op: "add", text: "hello", priority: "low", pinned: true },
            ],
        })
        assert.equal(out.ops.length, 6)
        assert.equal(out.ops[4]?.text, "new")
        assert.equal(out.ops[5]?.pinned, true)
    })

    it("rejects bad session ids", () => {
        for (const sessionId of ["", "abc", "ses_", "ses_a-b", "ses_a/../b", "../ses_a", 5, undefined]) {
            rejects({ sessionId, ops: [{ op: "pin", targetId: "a" }] })
        }
    })

    it("rejects bad ops arrays", () => {
        rejects(null)
        rejects([])
        rejects({ sessionId: "ses_a" })
        rejects({ sessionId: "ses_a", ops: [] })
        rejects({ sessionId: "ses_a", ops: "pin" })
        rejects({
            sessionId: "ses_a",
            ops: Array.from({ length: OPS_MAX + 1 }, () => ({ op: "pin", targetId: "a" })),
        })
    })

    it("rejects invalid op fields", () => {
        const run = (op: unknown): void => rejects({ sessionId: "ses_a", ops: [op] })
        run(null)
        run({ op: "nuke", targetId: "a" })
        run({ op: "pin" })
        run({ op: "pin", targetId: "" })
        run({ op: "pin", targetId: "  " })
        run({ op: "pin", targetId: 4 })
        run({ op: "remove" })
        run({ op: "restore" })
        run({ op: "add" })
        run({ op: "add", text: "" })
        run({ op: "add", text: "   " })
        run({ op: "add", text: "x".repeat(2001) })
        run({ op: "add", text: 5 })
        run({ op: "add", text: "ok", priority: "urgent" })
        run({ op: "add", text: "ok", pinned: "yes" })
        run({ op: "edit", targetId: "a" })
        run({ op: "edit", targetId: "a", text: "" })
        run({ op: "edit", text: "no target" })
    })

    it("accepts text of exactly 2000 characters", () => {
        assert.equal(validateOps({ sessionId: "ses_a", ops: [{ op: "add", text: "x".repeat(2000) }] }).ops.length, 1)
    })
})

describe("Inbox.write", () => {
    it("writes one complete, atomic file per op and leaves no .tmp", () => {
        const inbox = new Inbox(dir)
        const ids = inbox.write("ses_a", [
            { op: "pin", targetId: "t1" },
            { op: "add", text: "hi", priority: "high", pinned: false },
        ])
        assert.equal(ids.length, 2)
        const files = fs.readdirSync(path.join(dir, "inbox")).sort()
        assert.equal(files.length, 2)
        for (const file of files) assert.match(file, /^\d+-\d{6}-[0-9a-f-]{36}\.json$/)
        const parsed = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, "inbox", f), "utf-8")))
        assert.deepEqual(
            parsed.map((p) => p.id).sort(),
            [...ids].sort(),
        )
        const pin = parsed.find((p) => p.op === "pin")
        assert.deepEqual({ ...pin, id: "x" }, { version: 1, id: "x", sessionId: "ses_a", op: "pin", targetId: "t1" })
        assert.equal(parsed.find((p) => p.op === "add")?.text, "hi")
    })

    it("never touches ledger.json or state.json", () => {
        fs.mkdirSync(path.join(dir, "ses_a"))
        fs.writeFileSync(path.join(dir, "ses_a", "ledger.json"), "{}")
        const before = fs.statSync(path.join(dir, "ses_a", "ledger.json")).mtimeMs
        new Inbox(dir).write("ses_a", [{ op: "remove", targetId: "x" }])
        assert.equal(fs.statSync(path.join(dir, "ses_a", "ledger.json")).mtimeMs, before)
        assert.deepEqual(fs.readdirSync(path.join(dir, "ses_a")), ["ledger.json"])
    })

    it("ignores .tmp files when counting pending ops", () => {
        const inbox = new Inbox(dir)
        inbox.write("ses_a", [{ op: "pin", targetId: "t" }])
        fs.writeFileSync(path.join(dir, "inbox", "1-000001-half.json.tmp"), '{"sessionId":"ses_a"')
        fs.writeFileSync(
            path.join(dir, "inbox", "2-000001-other.json"),
            JSON.stringify({ version: 1, id: "o", sessionId: "ses_b", op: "pin", targetId: "t" }),
        )
        assert.equal(inbox.state("ses_a").pendingOps, 1)
        assert.equal(inbox.state("ses_b").pendingOps, 1)
        assert.equal(inbox.state("ses_c").pendingOps, 0)
    })
})

describe("failed ops and dismiss", () => {
    const failedDir = (): string => path.join(dir, "inbox", "failed")
    const putFailed = (name: string, body: unknown): void => {
        fs.mkdirSync(failedDir(), { recursive: true })
        fs.writeFileSync(path.join(failedDir(), name), JSON.stringify(body))
    }

    it("lists failed ops of the session only, capped at 20", () => {
        for (let i = 0; i < 25; i++) {
            putFailed(`${1000 + i}-000001-u${i}.json`, { sessionId: "ses_a", op: "pin", targetId: `t${i}`, error: "unknown target" })
        }
        putFailed("9-000001-b.json", { sessionId: "ses_b", op: "edit", error: "nope" })
        putFailed("9-000002-bad.json", "not json at all")
        const inbox = new Inbox(dir)
        const failed = inbox.state("ses_a").failedOps
        assert.equal(failed.length, 20)
        assert.deepEqual(failed[0], { file: "1024-000001-u24.json", error: "unknown target", op: "pin", targetId: "t24" })
        assert.equal(inbox.state("ses_b").failedOps.length, 1)
    })

    it("dismiss deletes only a file inside inbox/failed", () => {
        putFailed("1-000001-a.json", { sessionId: "ses_a", op: "pin", error: "x" })
        fs.writeFileSync(path.join(dir, "inbox", "keep.json"), "{}")
        fs.writeFileSync(path.join(dir, "secret.json"), "{}")
        const inbox = new Inbox(dir)
        for (const bad of ["../keep.json", "../../secret.json", "a/b.json", "..", ".", "", "x.txt", "/etc/passwd", "..\\keep.json", "a\0.json", 5, null, undefined]) {
            assert.throws(
                () => inbox.dismiss(bad),
                (error) => error instanceof ConfigError && error.status === 400,
                String(bad),
            )
        }
        assert.ok(fs.existsSync(path.join(dir, "inbox", "keep.json")))
        assert.ok(fs.existsSync(path.join(dir, "secret.json")))
        assert.equal(inbox.dismiss("missing.json"), false)
        assert.equal(inbox.dismiss("1-000001-a.json"), true)
        assert.equal(fs.existsSync(path.join(failedDir(), "1-000001-a.json")), false)
    })
})

describe("stats exposes curation fields", () => {
    const write = (rel: string, content: unknown): void => {
        const file = path.join(dir, rel)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify(content))
    }

    it("surfaces pinned, source, removedBy/At, pendingOps and failedOps; pinned sorts first", () => {
        write("ses_a/ledger.json", {
            observations: [
                { id: "new", timestamp: 300, priority: "low", text: "newest", sourceSeqs: [] },
                { id: "pin", timestamp: 100, priority: "high", text: "pinned old", pinned: true, source: "manual", sourceSeqs: [] },
            ],
            archived: [{ id: "gone", timestamp: 1, priority: "low", text: "bye", removedBy: "user", removedAt: 55 }],
        })
        new Inbox(dir).write("ses_a", [{ op: "pin", targetId: "new" }])
        fs.mkdirSync(path.join(dir, "inbox", "failed"), { recursive: true })
        fs.writeFileSync(
            path.join(dir, "inbox", "failed", "1-000001-f.json"),
            JSON.stringify({ sessionId: "ses_a", op: "edit", targetId: "zzz", error: "target not found" }),
        )
        const payload = new StatsStore(dir).getStats("ses_a", Date.now(), true)
        const s = payload.session
        assert.ok(s)
        assert.deepEqual(s.items?.observations.map((o) => o.id), ["pin", "new"])
        assert.equal(s.items?.observations[0]?.pinned, true)
        assert.equal(s.items?.observations[0]?.source, "manual")
        assert.equal(s.items?.observations[1]?.pinned, false)
        assert.equal(s.items?.observations[1]?.source, "auto")
        assert.equal(s.items?.archived[0]?.removedBy, "user")
        assert.equal(s.items?.archived[0]?.removedAt, 55)
        assert.equal(s.pendingOps, 1)
        assert.equal(payload.pendingOps, 1)
        assert.deepEqual(s.failedOps, [{ file: "1-000001-f.json", error: "target not found", op: "edit", targetId: "zzz" }])
    })

    it("tolerates old ledgers without the new fields", () => {
        write("ses_a/ledger.json", { observations: [{ id: "a", timestamp: 1, priority: "low", text: "old format" }] })
        const s = new StatsStore(dir).getStats("ses_a").session
        assert.ok(s)
        assert.equal(s.observations[0]?.pinned, false)
        assert.equal(s.observations[0]?.source, "auto")
        assert.equal(s.observations[0]?.removedBy, undefined)
        assert.equal(s.pendingOps, 0)
        assert.deepEqual(s.failedOps, [])
    })

    it("reports pending ops even for a session without a ledger yet", () => {
        new Inbox(dir).write("ses_new", [{ op: "add", text: "first" }])
        const payload = new StatsStore(dir).getStats("ses_new")
        assert.equal(payload.session, null)
        assert.equal(payload.pendingOps, 1)
    })
})

describe("recentLimit (UI preference)", () => {
    it("validates 3..200 integers", () => {
        for (const ok of [3, 10, 200]) assert.equal(validateRecentLimit(ok).ok, true)
        for (const bad of [2, 201, 0, -1, 10.5, NaN, "10", null, undefined, true]) {
            assert.equal(validateRecentLimit(bad).ok, false, String(bad))
        }
    })

    it("falls back to 10 for stored garbage", () => {
        assert.equal(normalizeRecentLimit(25), 25)
        assert.equal(normalizeRecentLimit(undefined), 10)
        assert.equal(normalizeRecentLimit("x"), 10)
        assert.equal(normalizeRecentLimit(1000), 10)
    })
})

describe("compactMode (UI preference)", () => {
    it("defaults to off and only a stored true turns it on", () => {
        assert.equal(COMPACT_MODE_DEFAULT, false)
        assert.equal(normalizeCompactMode(undefined), false)
        assert.equal(normalizeCompactMode(null), false)
        assert.equal(normalizeCompactMode("true"), false)
        assert.equal(normalizeCompactMode(1), false)
        assert.equal(normalizeCompactMode(true), true)
        assert.equal(normalizeCompactMode(false), false)
    })

    it("validates booleans only", () => {
        assert.equal(validateCompactMode(true).ok, true)
        assert.equal(validateCompactMode(false).ok, true)
        for (const bad of ["true", 0, 1, null, undefined, {}]) assert.equal(validateCompactMode(bad).ok, false, String(bad))
    })
})
