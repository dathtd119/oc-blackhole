/**
 * Model catalog reader. The oc-blackhole plugin publishes
 * `<root>/models.json` = {"version":1,"updatedAt":ms,"providers":[{id,name,connected,
 * models:[{id,name,context?,output?,enabled?,variants?:[ids]}]}]}.
 * This module only reads that file (path derived from the root, never from a
 * client), treats it as untrusted and never throws.
 */

import * as fs from "node:fs"
import * as path from "node:path"

export interface CatalogModel {
    id: string
    name: string
    context?: number
    output?: number
    enabled?: boolean
    variants?: string[]
    /** Present only for decision-type models; absent = chat. */
    kind?: "decision"
}

export interface CatalogProvider {
    id: string
    name: string
    connected: boolean
    models: CatalogModel[]
}

export interface ModelsPayload {
    available: boolean
    updatedAt: number | null
    providers: CatalogProvider[]
    /** Why the catalog is unavailable (absent when available). */
    reason?: string
}

export const MODELS_FILE = "models.json"
export const MODELS_FILE_MAX_BYTES = 4 * 1024 * 1024
export const PROVIDERS_MAX = 300
export const MODELS_PER_PROVIDER_MAX = 3000
const ID_MAX = 300
const VARIANTS_MAX = 50

function unavailable(reason: string): ModelsPayload {
    return { available: false, updatedAt: null, providers: [], reason }
}

function text(raw: unknown, max = ID_MAX): string | null {
    if (typeof raw !== "string") return null
    const value = raw.trim()
    return value.length > 0 && value.length <= max ? value : null
}

function count(raw: unknown): number | undefined {
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : undefined
}

function sanitizeModel(raw: unknown): CatalogModel | null {
    if (typeof raw !== "object" || raw === null) return null
    const record = raw as Record<string, unknown>
    const id = text(record.id)
    if (!id) return null
    const model: CatalogModel = { id, name: text(record.name) ?? id }
    const context = count(record.context)
    const output = count(record.output)
    if (context !== undefined) model.context = context
    if (output !== undefined) model.output = output
    if (typeof record.enabled === "boolean") model.enabled = record.enabled
    if (record.kind === "decision") model.kind = "decision"
    if (Array.isArray(record.variants)) {
        const variants = record.variants.map((v) => text(v)).filter((v): v is string => v !== null)
        if (variants.length > 0) model.variants = [...new Set(variants)].slice(0, VARIANTS_MAX)
    }
    return model
}

function sanitizeProvider(raw: unknown): CatalogProvider | null {
    if (typeof raw !== "object" || raw === null) return null
    const record = raw as Record<string, unknown>
    const id = text(record.id)
    if (!id || !Array.isArray(record.models)) return null
    const seen = new Set<string>()
    const models: CatalogModel[] = []
    for (const item of record.models.slice(0, MODELS_PER_PROVIDER_MAX)) {
        const model = sanitizeModel(item)
        if (!model || seen.has(model.id)) continue
        seen.add(model.id)
        models.push(model)
    }
    return { id, name: text(record.name) ?? id, connected: record.connected === true, models }
}

/** Parse the contents of models.json; exported for tests. */
export function parseModelsCatalog(textContent: string): ModelsPayload {
    let parsed: unknown
    try {
        parsed = JSON.parse(textContent)
    } catch {
        return unavailable("models.json is not valid JSON")
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return unavailable("models.json is malformed")
    }
    const record = parsed as Record<string, unknown>
    if (record.version !== 1 || !Array.isArray(record.providers)) return unavailable("models.json is malformed")
    const seen = new Set<string>()
    const providers: CatalogProvider[] = []
    for (const item of record.providers.slice(0, PROVIDERS_MAX)) {
        const provider = sanitizeProvider(item)
        if (!provider || seen.has(provider.id)) continue
        seen.add(provider.id)
        providers.push(provider)
    }
    const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : null
    return { available: true, updatedAt, providers }
}

export function readModelsCatalog(root: string): ModelsPayload {
    const file = path.join(root, MODELS_FILE)
    let size: number
    try {
        size = fs.statSync(file).size
    } catch {
        return unavailable("models.json has not been published yet")
    }
    if (size > MODELS_FILE_MAX_BYTES) return unavailable("models.json is too large")
    try {
        return parseModelsCatalog(fs.readFileSync(file, "utf-8"))
    } catch {
        return unavailable("models.json could not be read")
    }
}
