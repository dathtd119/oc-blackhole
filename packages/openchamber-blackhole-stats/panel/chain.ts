/**
 * Pure helpers for model chains (ordered provider/model lists) and for
 * filtering the published model catalog. No DOM: unit-tested.
 */

import { MODELS_MAX, MODEL_PATTERN } from "../service/config-schema"
import type { CatalogModel, CatalogProvider, ModelsPayload } from "../service/models"

export const CHAIN_MAX = MODELS_MAX

/** "provider/model": the format the plugin and the service validation require. */
export function isModelId(value: string): boolean {
    const text = value.trim()
    return text.length > 0 && text.length <= 200 && MODEL_PATTERN.test(text)
}

export function modelKey(providerId: string, modelId: string): string {
    return `${providerId}/${modelId}`
}

export type AddResult = { ok: true; list: string[] } | { ok: false; reason: "invalid" | "duplicate" | "full" }

/** Append a model to the end of a chain (fallback order). Never duplicates. */
export function addToChain(list: readonly string[], raw: string): AddResult {
    const id = raw.trim()
    if (!isModelId(id)) return { ok: false, reason: "invalid" }
    if (list.includes(id)) return { ok: false, reason: "duplicate" }
    if (list.length >= CHAIN_MAX) return { ok: false, reason: "full" }
    return { ok: true, list: [...list, id] }
}

export function removeFromChain(list: readonly string[], index: number): string[] {
    return list.filter((_, i) => i !== index)
}

/** Move one entry by `delta` positions (-1 up = tried earlier). Out-of-range moves return a copy. */
export function moveInChain(list: readonly string[], index: number, delta: number): string[] {
    const copy = [...list]
    const target = index + delta
    if (index < 0 || index >= copy.length || target < 0 || target >= copy.length) return copy
    const [item] = copy.splice(index, 1)
    copy.splice(target, 0, item as string)
    return copy
}

/** Drag-and-drop reorder: put the entry at `from` where the entry at `to` is. */
export function reorderChain(list: readonly string[], from: number, to: number): string[] {
    return moveInChain(list, from, to - from)
}

/**
 * Effective chain of a stage: its own list followed by every default model not
 * already present (first occurrence wins, order kept). Mirrors the plugin.
 */
export function mergedChain(own: readonly string[], defaults: readonly string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const id of [...own, ...defaults]) {
        if (seen.has(id)) continue
        seen.add(id)
        out.push(id)
    }
    return out
}

/** Default models that would be appended after `own` (empty = nothing falls back). */
export function fallbackTail(own: readonly string[], defaults: readonly string[]): string[] {
    return mergedChain(own, defaults).slice(new Set(own).size)
}

/**
 * True when the plugin-reported `effective` value differs from what config.json
 * implies. For the fallback stage chains the plugin reports the merged chain, so
 * the file's own list is merged with `defaults` before comparing; an unset own
 * list means effective == defaults.
 */
export function differsFromEffective(
    fileValue: unknown,
    effectiveValue: unknown,
    merged: boolean,
    defaults: readonly string[],
): boolean {
    const expected = merged ? mergedChain(Array.isArray(fileValue) ? (fileValue as string[]) : [], defaults) : fileValue
    return JSON.stringify(expected) !== JSON.stringify(effectiveValue)
}

/** Chains that show only their own config.json list (empty = inherits Default models / feature off). */
export const OWN_ONLY_KEYS: readonly string[] = ["observerModels", "reflectorModels", "dropperModels", "smartTriageModels", "strongModels"]

/**
 * What an own-only chain row edits and shows: the file's own list (empty when
 * unset). An env-locked value is in force, so it is shown as-is (read-only).
 */
export function ownChain(fileValue: unknown, effectiveValue: unknown, locked: boolean): string[] {
    const v = locked ? effectiveValue : fileValue
    return Array.isArray(v) ? [...(v as string[])] : []
}

/** Save plan for a chain draft: an own-only chain emptied to [] unsets its key. */
export function chainSavePlan(key: string, list: readonly string[]): { action: "unset" } | { action: "set"; value: string[] } {
    return OWN_ONLY_KEYS.includes(key) && list.length === 0 ? { action: "unset" } : { action: "set", value: [...list] }
}

export interface CatalogGroup {
    provider: CatalogProvider
    models: CatalogModel[]
}

export interface FilterResult {
    groups: CatalogGroup[]
    /** Matches hidden because their provider is not connected. */
    hiddenMatches: number
}

/** Type-to-filter on provider id/name and model id/name; every token must match. */
export function filterCatalog(
    catalog: ModelsPayload | null,
    query: string,
    showUnconnected: boolean,
    kind?: "decision",
): FilterResult {
    const tokens = query
        .toLowerCase()
        .split(/[\s/]+/)
        .filter(Boolean)
    const groups: CatalogGroup[] = []
    let hiddenMatches = 0
    for (const provider of catalog?.providers ?? []) {
        const providerText = `${provider.id} ${provider.name}`.toLowerCase()
        const models = provider.models.filter((model) => {
            // decision pickers list only decision models; chat pickers hide them
            if ((model.kind === "decision") !== (kind === "decision")) return false
            const haystack = `${providerText} ${model.id} ${model.name}`.toLowerCase()
            return tokens.every((token) => haystack.includes(token))
        })
        if (models.length === 0) continue
        if (!provider.connected && !showUnconnected) {
            hiddenMatches += models.length
            continue
        }
        groups.push({ provider, models })
    }
    groups.sort((a, b) => Number(b.provider.connected) - Number(a.provider.connected) || a.provider.name.localeCompare(b.provider.name))
    return { groups, hiddenMatches }
}

/** True when the id is present in the catalog (provider/model). */
export function inCatalog(catalog: ModelsPayload | null, id: string): boolean {
    if (!catalog?.available) return true // nothing to compare with: never warn
    return catalog.providers.some((p) => p.models.some((m) => modelKey(p.id, m.id) === id))
}

/** Display name for a chain entry when the catalog knows it. */
export function displayName(catalog: ModelsPayload | null, id: string): string | null {
    for (const provider of catalog?.providers ?? []) {
        for (const model of provider.models) {
            if (modelKey(provider.id, model.id) === id) return `${provider.name} / ${model.name}`
        }
    }
    return null
}

export function formatCount(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`.replace(".0M", "M")
    if (value >= 1000) return `${Math.round(value / 1000)}K`
    return String(value)
}

/** True when the published catalog lists at least one decision-type model. */
export function hasDecisionModels(catalog: ModelsPayload | null): boolean {
    return catalog?.providers.some((p) => p.models.some((m) => m.kind === "decision")) ?? false
}

export interface TriageStatus {
    /** Text after "Triage engine: ". */
    text: string
    tone: "success" | "warning" | "muted"
    /** smartTriggers is not "model": decision/chat triage is inactive. */
    needsEnable: boolean
}

/** Which engine decides observer triggers, derived from smartTriggers + the decision chain. */
export function triageStatus(smartTriggers: unknown, decisionChain: readonly string[], chatChain: readonly string[]): TriageStatus {
    if (smartTriggers !== "model") {
        const mode = typeof smartTriggers === "string" ? smartTriggers : "off"
        return {
            text: mode === "heuristic" ? "off (Smart triggers = heuristic, models are not asked)" : "off (Smart triggers = off)",
            tone: "warning",
            needsEnable: true,
        }
    }
    if (decisionChain.length > 0) {
        return { text: `decision model ${decisionChain[0]}`, tone: "success", needsEnable: false }
    }
    return {
        text: chatChain.length > 0 ? `chat models (${chatChain[0]} first)` : "chat models (plugin default chain)",
        tone: "muted",
        needsEnable: false,
    }
}
