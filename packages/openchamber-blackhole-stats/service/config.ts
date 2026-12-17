/**
 * Blackhole settings store - the extension's only writer.
 *
 * Reads/writes `<root>/config.json` (`{"version":1, ...only keys the user set}`)
 * and reads the plugin's `<root>/effective-config.json` (defaults, effective
 * values, env overrides). The plugin hot-reloads config.json; precedence there
 * is env > config.json > plugin options > defaults.
 *
 * Everything is validated here; the panel is never trusted.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import {
    BUILTIN_DEFAULTS,
    CONFIG_KEYS,
    FIELD_BY_KEY,
    validateField,
} from "./config-schema"
import type { ConfigPayload, ConfigValue } from "./config-schema"

export const CONFIG_FILE = "config.json"
export const EFFECTIVE_FILE = "effective-config.json"

export class ConfigError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly fields?: Record<string, string>,
    ) {
        super(message)
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Keep only known keys whose values validate. Returns normalized values. */
function pickValid(source: unknown): Record<string, ConfigValue> {
    const out: Record<string, ConfigValue> = {}
    if (!isRecord(source)) return out
    for (const key of CONFIG_KEYS) {
        if (!(key in source)) continue
        const result = validateField(key, source[key])
        if (result.ok) out[key] = result.value
    }
    return out
}

interface FileRead {
    /** Whole parsed document (unknown keys included), null when missing. */
    doc: Record<string, unknown> | null
    error: string | null
}

export class ConfigStore {
    readonly file: string
    readonly effectiveFile: string

    constructor(readonly root: string) {
        this.file = path.join(root, CONFIG_FILE)
        this.effectiveFile = path.join(root, EFFECTIVE_FILE)
    }

    private readDoc(): FileRead {
        let text: string
        try {
            text = fs.readFileSync(this.file, "utf-8")
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return { doc: null, error: null }
            return { doc: null, error: `cannot read ${CONFIG_FILE}: ${(error as Error).message}` }
        }
        try {
            const parsed: unknown = JSON.parse(text)
            if (!isRecord(parsed)) return { doc: null, error: `${CONFIG_FILE} is not a JSON object` }
            return { doc: parsed, error: null }
        } catch {
            return { doc: null, error: `${CONFIG_FILE} is not valid JSON` }
        }
    }

    private readEffective(): {
        defaults: Record<string, ConfigValue>
        effective: Record<string, ConfigValue>
        envOverrides: Record<string, string>
        updatedAt: number | null
        compactionConflict: boolean
        compactionAutoUnknown: boolean
        hostCompactionAuto: boolean | null
    } | null {
        let parsed: unknown
        try {
            parsed = JSON.parse(fs.readFileSync(this.effectiveFile, "utf-8"))
        } catch {
            return null
        }
        if (!isRecord(parsed) || !isRecord(parsed.effective) || !isRecord(parsed.defaults)) return null
        const envOverrides: Record<string, string> = {}
        if (isRecord(parsed.envOverrides)) {
            for (const [key, name] of Object.entries(parsed.envOverrides)) {
                if (FIELD_BY_KEY.has(key) && typeof name === "string") envOverrides[key] = name.slice(0, 80)
            }
        }
        return {
            defaults: { ...BUILTIN_DEFAULTS, ...pickValid(parsed.defaults) },
            effective: pickValid(parsed.effective),
            envOverrides,
            updatedAt:
                typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
            compactionConflict: parsed.compactionConflict === true,
            compactionAutoUnknown: parsed.compactionAutoUnknown === true,
            hostCompactionAuto: typeof parsed.hostCompactionAuto === "boolean" ? parsed.hostCompactionAuto : null,
        }
    }

    getConfig(): ConfigPayload {
        const { doc, error } = this.readDoc()
        const file = pickValid(doc)
        const reported = this.readEffective()
        const defaults = reported?.defaults ?? { ...BUILTIN_DEFAULTS }
        const effective = reported ? { ...defaults, ...reported.effective } : { ...defaults, ...file }
        return {
            ok: true,
            root: this.root,
            defaults,
            file,
            effective,
            envOverrides: reported?.envOverrides ?? {},
            pluginReported: reported !== null,
            pluginUpdatedAt: reported?.updatedAt ?? null,
            fileError: error,
            compactionConflict: reported?.compactionConflict ?? false,
            compactionAutoUnknown: reported?.compactionAutoUnknown ?? false,
            hostCompactionAuto: reported?.hostCompactionAuto ?? null,
        }
    }

    /** Apply `set` and `unset`. Validates everything first; writes nothing on any error. */
    update(body: unknown): ConfigPayload {
        if (!isRecord(body)) throw new ConfigError(400, "body must be a JSON object")
        const extra = Object.keys(body).filter((k) => k !== "set" && k !== "unset")
        if (extra.length > 0) throw new ConfigError(400, `unknown body fields: ${extra.join(", ")}`)
        const set = body.set === undefined ? {} : body.set
        const unset = body.unset === undefined ? [] : body.unset
        if (!isRecord(set)) throw new ConfigError(400, '"set" must be an object')
        if (!Array.isArray(unset) || unset.some((k) => typeof k !== "string")) {
            throw new ConfigError(400, '"unset" must be an array of keys')
        }
        const unsetKeys = unset as string[]

        const problems: Record<string, string> = {}
        for (const key of [...Object.keys(set), ...unsetKeys]) {
            if (!FIELD_BY_KEY.has(key)) problems[key] = "unknown key"
        }
        const normalized: Record<string, ConfigValue> = {}
        for (const [key, value] of Object.entries(set)) {
            if (problems[key]) continue
            const result = validateField(key, value)
            if (result.ok) normalized[key] = result.value
            else problems[key] = result.error
        }
        for (const key of unsetKeys) {
            if (key in set) problems[key] = "key is both set and unset"
        }
        if (Object.keys(problems).length > 0) {
            throw new ConfigError(400, `invalid config: ${Object.entries(problems).map(([k, v]) => `${k} ${v}`).join("; ")}`, problems)
        }
        if (Object.keys(normalized).length === 0 && unsetKeys.length === 0) {
            throw new ConfigError(400, "nothing to change: provide set and/or unset")
        }

        const locked = this.readEffective()?.envOverrides ?? {}
        const lockedHits = Object.keys(normalized).filter((k) => k in locked)
        if (lockedHits.length > 0) {
            const fields = Object.fromEntries(lockedHits.map((k) => [k, `locked by env ${locked[k]}`]))
            throw new ConfigError(409, `locked by environment: ${lockedHits.join(", ")}`, fields)
        }

        const { doc, error } = this.readDoc()
        if (error) throw new ConfigError(409, `${error}; reset all settings to repair`)
        const next: Record<string, unknown> = { ...(doc ?? {}), version: 1 }
        for (const key of unsetKeys) delete next[key]
        Object.assign(next, normalized)
        this.writeDoc(next)
        return this.getConfig()
    }

    /** Remove keys (all user-set keys when none given). Unknown keys in the file are preserved. */
    reset(body: unknown): ConfigPayload {
        if (!isRecord(body)) throw new ConfigError(400, "body must be a JSON object")
        const extra = Object.keys(body).filter((k) => k !== "keys")
        if (extra.length > 0) throw new ConfigError(400, `unknown body fields: ${extra.join(", ")}`)
        const keys = body.keys
        if (keys !== undefined && (!Array.isArray(keys) || keys.some((k) => typeof k !== "string"))) {
            throw new ConfigError(400, '"keys" must be an array of keys')
        }
        const targets = keys === undefined || (keys as string[]).length === 0 ? CONFIG_KEYS : (keys as string[])
        const unknown = targets.filter((k) => !FIELD_BY_KEY.has(k))
        if (unknown.length > 0) {
            throw new ConfigError(400, `unknown keys: ${unknown.join(", ")}`, Object.fromEntries(unknown.map((k) => [k, "unknown key"])))
        }

        const { doc, error } = this.readDoc()
        const resettingAll = keys === undefined || (keys as string[]).length === 0
        if (error && !resettingAll) throw new ConfigError(409, `${error}; reset all settings to repair`)
        const next: Record<string, unknown> = { ...(doc ?? {}), version: 1 }
        for (const key of targets) delete next[key]
        this.writeDoc(next)
        return this.getConfig()
    }

    /** Atomic write: temp file in the same directory, then rename. */
    private writeDoc(doc: Record<string, unknown>): void {
        const { version: _version, ...rest } = doc
        const body = `${JSON.stringify({ version: 1, ...rest }, null, 2)}\n`
        const tmp = path.join(this.root, `.${CONFIG_FILE}.${process.pid}.${Date.now()}.tmp`)
        try {
            fs.mkdirSync(this.root, { recursive: true })
            fs.writeFileSync(tmp, body, { encoding: "utf-8", mode: 0o644 })
            fs.renameSync(tmp, this.file)
        } catch (error) {
            try {
                fs.rmSync(tmp, { force: true })
            } catch {
                // best effort cleanup
            }
            throw new ConfigError(500, `could not write ${CONFIG_FILE}: ${(error as Error).message}`)
        }
    }
}
