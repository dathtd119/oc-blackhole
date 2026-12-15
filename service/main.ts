/**
 * Blackhole - local service.
 *
 * Runs as the extension's local process (manifest `contributes.service`) on
 * 127.0.0.1, reachable only through the OpenChamber host proxy. It reads the
 * oc-blackhole memory files and answers the panel's `serviceRequest` calls.
 * Reads are free of side effects. Writes: `<root>/config.json` (settings) and
 * op files in `<root>/inbox/` (memory curation, applied by the plugin), both
 * written atomically. ledger.json / state.json are never touched.
 *
 * Endpoints (bearer token required on every request, including `/health`):
 *   GET  /health                       -> { ok: true }
 *   GET  /stats?session=ID[&detail=1]  -> StatsPayload (see service/stats.ts)
 *   GET  /models                       -> ModelsPayload (catalog published by the plugin; never takes a path)
 *   GET  /config                       -> ConfigPayload (defaults, file, effective, envOverrides, pluginReported)
 *   POST /config        {set?:{key:value}, unset?:[key]}  -> ConfigPayload
 *   POST /config/reset  {keys?:[key]} (no keys = all)      -> ConfigPayload
 *   POST /memory/ops    {sessionId, ops:[{op,targetId?,text?,priority?,pinned?}]} -> {ok, ids}
 *   POST /memory/ops/dismiss {file}                        -> {ok, removed}
 */

import http from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { ConfigError, ConfigStore } from "./config"
import { Inbox, validateOps } from "./memory-ops"
import { readModelsCatalog } from "./models"
import { StatsStore, resolveRoot } from "./stats"

const BODY_MAX = 64 * 1024

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT || process.env.OPENCHAMBER_AGENT_PORT)
const token = process.env.OPENCHAMBER_SERVICE_TOKEN || process.env.OPENCHAMBER_AGENT_TOKEN || ""

if (!Number.isInteger(port) || port <= 0 || !token) {
    console.error("[oc-blackhole] OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required")
    process.exit(1)
}

const root = resolveRoot()
const store = new StatsStore(root)
const configStore = new ConfigStore(root)
const inbox = new Inbox(root)

function readBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = []
        let size = 0
        req.on("data", (chunk: Buffer) => {
            size += chunk.length
            if (size > BODY_MAX) {
                reject(new ConfigError(413, "request body too large"))
                req.destroy()
                return
            }
            chunks.push(chunk)
        })
        req.on("error", reject)
        req.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf-8")
            if (!text.trim()) {
                resolve({})
                return
            }
            try {
                resolve(JSON.parse(text))
            } catch {
                reject(new ConfigError(400, "body is not valid JSON"))
            }
        })
    })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
    })
    res.end(payload)
}

const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
        sendJson(res, 401, { error: "unauthorized" })
        return
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1")

    try {
        if (req.method === "GET" && url.pathname === "/health") {
            sendJson(res, 200, { ok: true })
            return
        }

        if (req.method === "GET" && url.pathname === "/stats") {
            const session = (url.searchParams.get("session") ?? "").trim() || null
            const detail = url.searchParams.get("detail") === "1"
            sendJson(res, 200, store.getStats(session, Date.now(), detail))
            return
        }

        if (req.method === "GET" && url.pathname === "/models") {
            sendJson(res, 200, readModelsCatalog(root))
            return
        }

        if (req.method === "GET" && url.pathname === "/config") {
            sendJson(res, 200, configStore.getConfig())
            return
        }

        if (req.method === "POST" && url.pathname === "/config") {
            sendJson(res, 200, configStore.update(await readBody(req)))
            return
        }

        if (req.method === "POST" && url.pathname === "/config/reset") {
            sendJson(res, 200, configStore.reset(await readBody(req)))
            return
        }

        if (req.method === "POST" && url.pathname === "/memory/ops") {
            const { sessionId, ops } = validateOps(await readBody(req))
            sendJson(res, 200, { ok: true, ids: inbox.write(sessionId, ops) })
            return
        }

        if (req.method === "POST" && url.pathname === "/memory/ops/dismiss") {
            const body = await readBody(req)
            const file = typeof body === "object" && body !== null ? (body as Record<string, unknown>).file : undefined
            sendJson(res, 200, { ok: true, removed: inbox.dismiss(file) })
            return
        }

        sendJson(res, 404, { error: "not found" })
    } catch (error) {
        if (error instanceof ConfigError) {
            sendJson(res, error.status, { error: error.message, ...(error.fields ? { fields: error.fields } : {}) })
            return
        }
        sendJson(res, 500, {
            error: error instanceof Error ? error.message : String(error),
        })
    }
})

server.listen(port, "127.0.0.1", () => {
    console.log(`[oc-blackhole] listening on 127.0.0.1:${port} (root: ${store.root})`)
})
