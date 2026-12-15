/**
 * Smoke test for the built service.
 *
 * Starts `service/main.js` against a temporary blackhole directory, then checks
 * the auth gate, `/health`, `/stats` (+detail) and the `/config` round trip
 * (fixture config.json, validation, unknown-key rejection, reset), memory ops
 * (inbox files, validation, failed-op dismiss) and that ledger.json / state.json
 * are never modified.
 *
 * Run after `bun run build`:  node scripts/smoke.mjs
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import * as fs from "node:fs/promises"
import { createServer } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const serviceEntry = path.join(root, "service", "main.js")

async function freePort() {
    const server = createServer()
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()
    await new Promise((resolve) => server.close(resolve))
    return port
}

const sessionId = "ses_smoke"
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bh-smoke-"))
await fs.mkdir(path.join(dir, sessionId))
await fs.writeFile(
    path.join(dir, sessionId, "ledger.json"),
    JSON.stringify({
        version: 1,
        observations: [
            { id: "a", timestamp: 1, priority: "high", text: "older", sourceSeqs: [1], recordedAtSeq: 1 },
            { id: "b", timestamp: 2, priority: "low", text: "newer", sourceSeqs: [2], recordedAtSeq: 2 },
        ],
        archived: [],
        reflections: [{ id: "r", timestamp: 3, text: "reflect", sourceIds: ["a"] }],
        cursors: { observer: { seq: 2, state: "recorded" } },
    }),
)
await fs.writeFile(
    path.join(dir, sessionId, "state.json"),
    JSON.stringify({ memory: true, lastFreedTokens: 1500, injectedHash: "h" }),
)
await fs.writeFile(
    path.join(dir, "cooldowns.json"),
    JSON.stringify({
        "observer/p/live": { until: new Date(Date.now() + 3_600_000).toISOString(), reason: "429", stage: "observer" },
        "observer/p/dead": { until: new Date(Date.now() - 3_600_000).toISOString(), reason: "429", stage: "observer" },
    }),
)

const ledgerBefore = await fs.readFile(path.join(dir, sessionId, "ledger.json"), "utf-8")
const stateBefore = await fs.readFile(path.join(dir, sessionId, "state.json"), "utf-8")

const token = "smoke-token"
const port = await freePort()
const child = spawn(process.execPath, [serviceEntry], {
    env: {
        ...process.env,
        OPENCHAMBER_SERVICE_PORT: String(port),
        OPENCHAMBER_SERVICE_TOKEN: token,
        OPENCHAMBER_BLACKHOLE_HOME: dir,
    },
    stdio: ["ignore", "pipe", "pipe"],
})

let stderr = ""
child.stderr.on("data", (chunk) => {
    stderr += String(chunk)
})

const base = `http://127.0.0.1:${port}`
const auth = { authorization: `Bearer ${token}` }

async function waitForHealth() {
    for (let attempt = 0; attempt < 50; attempt++) {
        try {
            const response = await fetch(`${base}/health`, { headers: auth })
            if (response.ok) return
        } catch {
            // not up yet
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`service did not become healthy; stderr: ${stderr}`)
}

try {
    await waitForHealth()

    assert.equal((await fetch(`${base}/health`)).status, 401)
    assert.equal((await fetch(`${base}/stats`, { headers: { authorization: "Bearer wrong" } })).status, 401)

    const health = await fetch(`${base}/health`, { headers: auth })
    assert.deepEqual(await health.json(), { ok: true })

    const response = await fetch(`${base}/stats?session=${sessionId}`, { headers: auth })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.root, dir)
    assert.equal(body.session.observationCount, 2)
    assert.equal(body.session.observations[0].id, "b")
    assert.equal(body.session.reflectionCount, 1)
    assert.equal(body.session.memory, true)
    assert.equal(body.session.lastFreedTokens, 1500)
    assert.equal(body.session.injected, true)
    assert.equal(body.allTime.sessions, 1)
    assert.equal(body.allTime.cooldowns.length, 1)
    assert.equal(body.allTime.cooldowns[0].key, "observer/p/live")

    const noSession = await fetch(`${base}/stats`, { headers: auth })
    assert.equal(noSession.status, 200)
    assert.equal((await noSession.json()).session, null)

    const detail = await (await fetch(`${base}/stats?session=${sessionId}&detail=1`, { headers: auth })).json()
    assert.equal(detail.session.items.observations.length, 2)
    assert.deepEqual(detail.session.items.reflections[0].sourceIds, ["a"])
    assert.equal(detail.allTime.sessionList[0].id, sessionId)

    // ---- config round trip
    const json = { ...auth, "content-type": "application/json" }
    const post_ = (route, payload) => fetch(`${base}${route}`, { method: "POST", headers: json, body: JSON.stringify(payload) })
    const cfgFile = path.join(dir, "config.json")
    await fs.writeFile(cfgFile, JSON.stringify({ version: 1, cooldownHours: 2, future: true }))
    let cfg = await (await fetch(`${base}/config`, { headers: auth })).json()
    assert.equal(cfg.pluginReported, false)
    assert.equal(cfg.file.cooldownHours, 2)
    assert.equal(cfg.defaults.observeAfterTokens, 15000)

    let res = await post_("/config", { set: { observeAfterTokens: 2000, observerModels: ["a/b"] }, unset: ["cooldownHours"] })
    assert.equal(res.status, 200)
    cfg = await res.json()
    assert.deepEqual(cfg.file, { observeAfterTokens: 2000, observerModels: ["a/b"] })
    assert.deepEqual(JSON.parse(await fs.readFile(cfgFile, "utf-8")), {
        version: 1,
        future: true,
        observeAfterTokens: 2000,
        observerModels: ["a/b"],
    })

    res = await post_("/config", { set: { nope: 1 } })
    assert.equal(res.status, 400)
    res = await post_("/config", { set: { smartEarlyRatio: 2 } })
    assert.equal(res.status, 400)
    assert.equal((await fetch(`${base}/config`, { method: "POST", headers: json, body: "{bad" })).status, 400)

    await fs.writeFile(
        path.join(dir, "effective-config.json"),
        JSON.stringify({ version: 1, updatedAt: 1, defaults: {}, file: {}, effective: { memory: false }, envOverrides: { memory: "BLACKHOLE_MEMORY" } }),
    )
    cfg = await (await fetch(`${base}/config`, { headers: auth })).json()
    assert.equal(cfg.pluginReported, true)
    assert.equal(cfg.envOverrides.memory, "BLACKHOLE_MEMORY")
    assert.equal((await post_("/config", { set: { memory: true } })).status, 409)

    res = await post_("/config/reset", { keys: ["observeAfterTokens"] })
    assert.equal(res.status, 200)
    assert.deepEqual((await res.json()).file, { observerModels: ["a/b"] })
    res = await post_("/config/reset", {})
    assert.deepEqual((await res.json()).file, {})
    assert.equal(JSON.parse(await fs.readFile(cfgFile, "utf-8")).future, true)

    const post = await fetch(`${base}/stats`, { method: "POST", headers: auth, body: "{}" })
    assert.equal(post.status, 404)

    // ---- memory ops: inbox files only, ledger/state never modified
    res = await post_("/memory/ops", { sessionId, ops: [{ op: "pin", targetId: "a" }, { op: "add", text: "manual note", priority: "high", pinned: true }] })
    assert.equal(res.status, 200)
    const opsBody = await res.json()
    assert.equal(opsBody.ok, true)
    assert.equal(opsBody.ids.length, 2)
    const inboxFiles = await fs.readdir(path.join(dir, "inbox"))
    assert.equal(inboxFiles.filter((f) => f.endsWith(".json")).length, 2)
    assert.equal(inboxFiles.filter((f) => f.endsWith(".tmp")).length, 0)
    const opFile = JSON.parse(await fs.readFile(path.join(dir, "inbox", inboxFiles.sort()[0]), "utf-8"))
    assert.equal(opFile.version, 1)
    assert.equal(opFile.sessionId, sessionId)
    assert.ok(opsBody.ids.includes(opFile.id))
    assert.equal((await post_("/memory/ops", { sessionId: "../x", ops: [{ op: "pin", targetId: "a" }] })).status, 400)
    assert.equal((await post_("/memory/ops", { sessionId, ops: [{ op: "add", text: "" }] })).status, 400)
    assert.equal((await post_("/memory/ops", { sessionId, ops: [] })).status, 400)
    assert.equal((await fs.readdir(path.join(dir, "inbox"))).length, 2)

    let stats = await (await fetch(`${base}/stats?session=${sessionId}`, { headers: auth })).json()
    assert.equal(stats.session.pendingOps, 2)
    assert.equal(stats.pendingOps, 2)
    assert.equal(stats.session.observations[0].pinned, false)
    assert.equal(stats.session.observations[0].source, "auto")

    // failed ops + dismiss (plugin's job to create them; we only read and delete)
    await fs.mkdir(path.join(dir, "inbox", "failed"), { recursive: true })
    await fs.writeFile(path.join(dir, "inbox", "failed", "1-000001-x.json"), JSON.stringify({ sessionId, op: "edit", targetId: "zz", error: "target not found" }))
    stats = await (await fetch(`${base}/stats?session=${sessionId}`, { headers: auth })).json()
    assert.deepEqual(stats.session.failedOps, [{ file: "1-000001-x.json", error: "target not found", op: "edit", targetId: "zz" }])
    assert.equal((await post_("/memory/ops/dismiss", { file: "../ops.json" })).status, 400)
    assert.equal((await post_("/memory/ops/dismiss", { file: "a/b.json" })).status, 400)
    res = await post_("/memory/ops/dismiss", { file: "1-000001-x.json" })
    assert.deepEqual(await res.json(), { ok: true, removed: true })
    stats = await (await fetch(`${base}/stats?session=${sessionId}`, { headers: auth })).json()
    assert.deepEqual(stats.session.failedOps, [])

    // the extension never writes ledger.json / state.json
    assert.deepEqual((await fs.readdir(path.join(dir, sessionId))).sort(), ["ledger.json", "state.json"])
    assert.equal(await fs.readFile(path.join(dir, sessionId, "ledger.json"), "utf-8"), ledgerBefore)
    assert.equal(await fs.readFile(path.join(dir, sessionId, "state.json"), "utf-8"), stateBefore)

    // model catalog: requires auth, missing -> unavailable, malformed -> unavailable, valid -> sanitized; no client paths
    assert.equal((await fetch(`${base}/models`)).status, 401)
    let models = await (await fetch(`${base}/models`, { headers: auth })).json()
    assert.equal(models.available, false)
    assert.deepEqual(models.providers, [])
    await fs.writeFile(path.join(dir, "models.json"), "{ nope")
    models = await (await fetch(`${base}/models`, { headers: auth })).json()
    assert.equal(models.available, false)
    await fs.writeFile(
        path.join(dir, "models.json"),
        JSON.stringify({
            version: 1,
            updatedAt: 42,
            providers: [{ id: "anthropic", name: "Anthropic", connected: true, models: [{ id: "claude-haiku-5-5", name: "Haiku", context: 200000, variants: ["high"] }] }],
        }),
    )
    models = await (await fetch(`${base}/models?path=/etc/passwd`, { headers: auth })).json()
    assert.equal(models.available, true)
    assert.equal(models.updatedAt, 42)
    assert.equal(models.providers[0].models[0].context, 200000)
    console.log("smoke ok: auth gate, health, stats, detail, cooldowns, config round trip, memory ops inbox, dismiss, models catalog")
} finally {
    child.kill()
    await fs.rm(dir, { recursive: true, force: true })
}
