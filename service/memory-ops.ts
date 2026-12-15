/**
 * Curation ops: the extension never edits ledger.json / state.json. Each user
 * action becomes one small op file in `<root>/inbox/`; the oc-blackhole plugin
 * polls the inbox, applies the op and deletes the file (invalid ops are moved
 * to `<root>/inbox/failed/` with an "error" field).
 *
 * Files are written atomically: `<name>.tmp` first, then renamed to
 * `<name>.json`, so the plugin never reads a half-written op and ignores `.tmp`.
 */

import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { ConfigError } from "./config"

export const OPS_MAX = 20
export const TEXT_MAX = 2000
export const FAILED_MAX = 20
const ID_MAX = 200
const SCAN_MAX = 500
const FILE_READ_MAX = 128 * 1024
const OPS_SESSION_ID = /^ses_[A-Za-z0-9]+$/
const INBOX_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.json$/

export type OpName = "pin" | "unpin" | "remove" | "restore" | "add" | "edit"
const OPS: readonly OpName[] = ["pin", "unpin", "remove", "restore", "add", "edit"]
const PRIORITIES = ["high", "medium", "low"] as const

export interface MemoryOp {
    op: OpName
    targetId?: string
    text?: string
    priority?: (typeof PRIORITIES)[number]
    pinned?: boolean
}

export interface FailedOp {
    file: string
    error: string
    op: string
    targetId: string
}

export interface InboxState {
    pendingOps: number
    failedOps: FailedOp[]
}

export function isOpsSessionId(value: unknown): value is string {
    return typeof value === "string" && OPS_SESSION_ID.test(value)
}

function bad(message: string): never {
    throw new ConfigError(400, message)
}

function validateOp(raw: unknown, index: number): MemoryOp {
    const at = `ops[${index}]`
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) bad(`${at} must be an object`)
    const r = raw as Record<string, unknown>
    const op = OPS.find((name) => name === r.op)
    if (!op) bad(`${at}.op must be one of: ${OPS.join(", ")}`)
    const out: MemoryOp = { op }

    if (r.targetId !== undefined) {
        if (typeof r.targetId !== "string" || r.targetId.trim() === "" || r.targetId.length > ID_MAX) {
            bad(`${at}.targetId must be a non-empty string`)
        }
        out.targetId = r.targetId
    }
    if (r.text !== undefined) {
        if (typeof r.text !== "string") bad(`${at}.text must be a string`)
        const text = r.text.trim()
        if (text.length < 1 || text.length > TEXT_MAX) bad(`${at}.text must be 1-${TEXT_MAX} characters`)
        out.text = text
    }
    if (r.priority !== undefined) {
        const priority = PRIORITIES.find((p) => p === r.priority)
        if (!priority) bad(`${at}.priority must be high, medium or low`)
        out.priority = priority
    }
    if (r.pinned !== undefined) {
        if (typeof r.pinned !== "boolean") bad(`${at}.pinned must be true or false`)
        out.pinned = r.pinned
    }

    if (op !== "add" && out.targetId === undefined) bad(`${at}.targetId is required for ${op}`)
    if (op === "add" && out.text === undefined) bad(`${at}.text is required for add`)
    if (op === "edit" && out.text === undefined && out.priority === undefined) {
        bad(`${at} edit needs text and/or priority`)
    }
    return out
}

/** Validate a POST /memory/ops body. Throws ConfigError(400) on the first problem. */
export function validateOps(body: unknown): { sessionId: string; ops: MemoryOp[] } {
    if (typeof body !== "object" || body === null || Array.isArray(body)) bad("body must be an object")
    const { sessionId, ops } = body as Record<string, unknown>
    if (!isOpsSessionId(sessionId)) bad("sessionId must look like ses_XXXX")
    if (!Array.isArray(ops) || ops.length === 0) bad("ops must be a non-empty array")
    if (ops.length > OPS_MAX) bad(`at most ${OPS_MAX} ops per request`)
    return { sessionId, ops: ops.map((op, i) => validateOp(op, i)) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readSmallJson(file: string): Record<string, unknown> | null {
    try {
        const stat = fs.statSync(file)
        if (!stat.isFile() || stat.size > FILE_READ_MAX) return null
        const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"))
        return isRecord(parsed) ? parsed : null
    } catch {
        return null
    }
}

export class Inbox {
    private seq = 0

    constructor(readonly root: string) {}

    get dir(): string {
        return path.join(this.root, "inbox")
    }

    get failedDir(): string {
        return path.join(this.dir, "failed")
    }

    /** Write one atomic op file per op. Returns the op ids. */
    write(sessionId: string, ops: MemoryOp[]): string[] {
        fs.mkdirSync(this.dir, { recursive: true })
        const ids: string[] = []
        const written: string[] = []
        try {
            for (const op of ops) {
                const id = randomUUID()
                const name = `${Date.now()}-${String(++this.seq).padStart(6, "0")}-${id}.json`
                const final = path.join(this.dir, name)
                const temp = `${final}.tmp`
                const content = { version: 1, id, sessionId, ...op }
                fs.writeFileSync(temp, JSON.stringify(content), { flag: "wx" })
                fs.renameSync(temp, final)
                written.push(final)
                ids.push(id)
            }
        } catch (error) {
            // all-or-nothing as far as we can: take back what the plugin has not picked up yet
            for (const file of written) fs.rmSync(file, { force: true })
            throw new ConfigError(500, `could not write inbox: ${error instanceof Error ? error.message : String(error)}`)
        }
        return ids
    }

    /** Pending op count and failed ops for one session. Never throws. */
    state(sessionId: string): InboxState {
        const out: InboxState = { pendingOps: 0, failedOps: [] }
        let names: string[] = []
        try {
            names = fs.readdirSync(this.dir)
        } catch {
            return out
        }
        for (const name of names.slice(0, SCAN_MAX)) {
            if (!name.endsWith(".json")) continue // .tmp and the failed/ directory
            const content = readSmallJson(path.join(this.dir, name))
            if (content && content.sessionId === sessionId) out.pendingOps++
        }
        let failed: string[] = []
        try {
            failed = fs.readdirSync(this.failedDir).filter((n) => n.endsWith(".json")).sort().reverse()
        } catch {
            return out
        }
        for (const name of failed.slice(0, SCAN_MAX)) {
            if (out.failedOps.length >= FAILED_MAX) break
            const content = readSmallJson(path.join(this.failedDir, name))
            if (!content || content.sessionId !== sessionId) continue
            out.failedOps.push({
                file: name,
                error: typeof content.error === "string" ? content.error.slice(0, 500) : "unknown error",
                op: typeof content.op === "string" ? content.op.slice(0, 20) : "",
                targetId: typeof content.targetId === "string" ? content.targetId.slice(0, ID_MAX) : "",
            })
        }
        return out
    }

    /** Delete one file from inbox/failed. The name is validated: no separators, no traversal. */
    dismiss(file: unknown): boolean {
        if (typeof file !== "string" || !INBOX_FILE.test(file) || file.includes("..") || path.basename(file) !== file) {
            bad("file must be a plain inbox/failed file name")
        }
        const target = path.join(this.failedDir, file)
        try {
            if (!fs.lstatSync(target).isFile()) return false
        } catch {
            return false
        }
        fs.rmSync(target, { force: true })
        return true
    }
}
