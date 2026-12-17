/**
 * Settings tab: grouped form over the plugin's config contract.
 * Every field shows description, default, effective value, "env locked" state,
 * Save and "Reset to default". The service re-validates everything; the checks
 * here only give fast feedback.
 */

import { mountButton } from "@openchamber/sdk/ui"
import {
    DISPLAY_GROUP,
    FIELDS,
    GROUPS,
    COMPACT_MODE_DEFAULT,
    COMPACT_MODE_KEY,
    COMPACT_MODE_SPEC,
    RECENT_LIMIT_DEFAULT,
    RECENT_LIMIT_KEY,
    RECENT_LIMIT_SPEC,
    validateField,
    validateCompactMode,
    validateRecentLimit,
} from "../service/config-schema"
import type { ConfigPayload, ConfigValue, FieldSpec } from "../service/config-schema"
import type { ModelsPayload } from "../service/models"
import { CHAIN_MAX, OWN_ONLY_KEYS, addToChain, chainSavePlan, differsFromEffective, displayName, fallbackTail, hasDecisionModels, inCatalog, moveInChain, ownChain, removeFromChain, reorderChain, triageStatus } from "./chain"
import { icon } from "./icons"
import type { IconName } from "./icons"
import { mountModelPicker } from "./model-picker"
import { el } from "./util"

export interface SettingsDeps {
    save: (set: Record<string, ConfigValue>, unset: string[]) => Promise<ConfigPayload>
    reset: (keys?: string[]) => Promise<ConfigPayload>
    onSaved: (config: ConfigPayload) => void
    /** Retry loading /config after a failure. */
    retry: () => void
    /** UI-only preference (host storage), not part of config.json. */
    setRecentLimit: (value: number) => Promise<void>
    setCompactMode: (value: boolean) => Promise<void>
    /** Model catalog published by the plugin (never rejects: failures come back as available:false). */
    loadModels: (force?: boolean) => Promise<ModelsPayload>
    toast: (message: string, tone: "success" | "error") => void
}

type Draft = string | boolean | string[]

export interface SettingsExtra {
    /** /config failed: shown with Retry instead of hiding the form. */
    error: string | null
    recentLimit: number
    compactMode: boolean
}

/** Display preferences: edited with the same field component, stored by the host (not config.json). */
const LOCAL_SPECS: Record<string, FieldSpec> = {
    [RECENT_LIMIT_KEY]: RECENT_LIMIT_SPEC,
    [COMPACT_MODE_KEY]: COMPACT_MODE_SPEC,
}
const isLocal = (key: string): boolean => key in LOCAL_SPECS

export interface SettingsView {
    node: HTMLElement
    update: (config: ConfigPayload | null, extra: SettingsExtra) => void
}

export function formatConfigValue(spec: FieldSpec, value: ConfigValue | undefined): string {
    if (value === undefined) return " - "
    if (spec.kind === "models") {
        return Array.isArray(value) && value.length > 0 ? value.join(" -> ") : "plugin default chain"
    }
    if (spec.kind === "bool") return value ? "on" : "off"
    return spec.unit ? `${String(value)} ${spec.unit}` : String(value)
}

/** The value the form edits: the user's own setting when present, else the effective one. */
export function baselineFor(config: ConfigPayload, key: string): ConfigValue | undefined {
    if (OWN_ONLY_KEYS.includes(key)) return ownChain(config.file[key], config.effective[key], Boolean(config.envOverrides[key]))
    return key in config.file ? config.file[key] : config.effective[key]
}

/** Chat chains that get the Default models list appended as a fallback. */
const FALLBACK_STAGE_KEYS = ["observerModels", "reflectorModels", "dropperModels", "smartTriageModels"]

function toStringList(value: ConfigValue | undefined): string[] {
    return Array.isArray(value) ? [...value] : []
}

function toDraft(spec: FieldSpec, value: ConfigValue | undefined): Draft {
    if (spec.kind === "bool") return value === true
    if (spec.kind === "models") return Array.isArray(value) ? [...value] : []
    return value === undefined ? "" : String(value)
}

/** Convert a draft to a wire value (not yet validated). */
export function draftToValue(spec: FieldSpec, draft: Draft): unknown {
    if (spec.kind === "int" || spec.kind === "ratio") {
        if (typeof draft !== "string" || draft.trim() === "") return NaN
        return Number(draft.trim())
    }
    if (spec.kind === "models" && Array.isArray(draft)) {
        return draft.map((m) => m.trim()).filter((m) => m !== "")
    }
    return draft
}

function sameDraft(a: Draft, b: Draft): boolean {
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i])
    return a === b
}

function badge(text: string, tone?: string, title?: string): HTMLElement {
    const node = el("span", "bh-badge", text)
    if (tone) node.dataset.tone = tone
    if (title) node.title = title
    return node
}

export function createSettings(deps: SettingsDeps): SettingsView {
    const node = el("div", "bh-settings")
    const banners = el("div", "bh-settings-banners")
    const toolbar = el("div", "bh-settings-toolbar")
    const groupsEl = el("div", "bh-settings-groups")
    node.append(banners, toolbar, groupsEl)

    let config: ConfigPayload | null = null
    let recentLimit = RECENT_LIMIT_DEFAULT
    let compactMode = COMPACT_MODE_DEFAULT
    let catalog: ModelsPayload | null = null
    let catalogLoading = false
    let catalogRequested = false
    /** Chain fields whose model picker is open (kept across row rebuilds). */
    const openPickers = new Set<string>()
    let loadError: string | null = null
    const drafts = new Map<string, Draft>()
    const errors = new Map<string, string>()
    const busy = new Set<string>()
    const rows = new Map<string, { node: HTMLElement; signature: string }>()
    let resetAllArmed = false
    let resetAllTimer: number | null = null

    const resetAllHost = el("span")
    const resetAll = mountButton(resetAllHost, {
        label: "Reset all to defaults",
        variant: "outline",
        size: "xs",
        onClick: () => void onResetAll(),
    })
    toolbar.append(el("span", "bh-item-sub", "Changes are written to config.json; the plugin applies them within ~2s."), resetAllHost)

    function groupBody(groupId: string): HTMLElement {
        return groupsEl.querySelector<HTMLElement>(`[data-group="${groupId}"]`) as HTMLElement
    }

    /** Triage engine status + "Enable model triage" (rebuilt only when its inputs change). */
    const triageBox = el("div", "bh-triage")
    let triageSignature = ""

    function renderTriage(cfg: ConfigPayload): void {
        const smart = cfg.effective.smartTriggers
        const decision = Array.isArray(cfg.effective.smartTriageDecisionModels) ? (cfg.effective.smartTriageDecisionModels as string[]) : []
        const chat = Array.isArray(cfg.effective.smartTriageModels) ? (cfg.effective.smartTriageModels as string[]) : []
        const lock = cfg.envOverrides.smartTriggers
        const signature = JSON.stringify([smart, decision, chat, lock, busy.has("smartTriggers")])
        if (signature === triageSignature) return
        triageSignature = signature
        const status = triageStatus(smart, decision, chat)
        const line = el("div", "bh-triage-status")
        line.dataset.tone = status.tone
        line.append(el("span", "bh-triage-label", "Triage engine: "), el("span", "bh-mono", status.text))
        triageBox.replaceChildren(line)
        if (status.needsEnable) {
            const warn = el("div", "bh-banner bh-triage-warn")
            warn.append(
                icon("warning", 13),
                el(
                    "span",
                    undefined,
                    lock
                        ? ` Smart triggers is locked by ${lock}; decision models are ignored until it is "model".`
                        : ' Decision models are ignored because Smart triggers is not "model".',
                ),
            )
            if (!lock) {
                const host = el("span", "bh-triage-enable")
                mountButton(host, {
                    label: "Enable model triage",
                    size: "xs",
                    loading: busy.has("smartTriggers"),
                    onClick: () => void run(["smartTriggers"], () => deps.save({ smartTriggers: "model" }, []), "Model triage enabled"),
                })
                warn.append(host)
            }
            triageBox.append(warn)
        }
    }

    for (const group of [...GROUPS, DISPLAY_GROUP]) {
        const section = el("details", "bh-group")
        section.open = group.id === "memory" || group.id === "triggers" || group.id === "models" || group.id === DISPLAY_GROUP.id
        const summary = el("summary", "bh-group-title", group.label)
        const body = el("div", "bh-group-body")
        body.dataset.group = group.id
        body.append(el("div", "bh-item-sub bh-group-desc", group.description))
        if (group.id === "models") body.append(triageBox)
        section.append(summary, body)
        groupsEl.append(section)
    }

    /** The Display preference is edited with the same field component, minus env-lock / plugin defaults. */
    function localConfig(key: string): ConfigPayload {
        const value = key === COMPACT_MODE_KEY ? compactMode : recentLimit
        const fallback = key === COMPACT_MODE_KEY ? COMPACT_MODE_DEFAULT : RECENT_LIMIT_DEFAULT
        return {
            ok: true,
            root: "",
            defaults: { [key]: fallback },
            file: value !== fallback ? { [key]: value } : {},
            effective: { [key]: value },
            envOverrides: {},
            pluginReported: true,
            pluginUpdatedAt: null,
            fileError: null,
            compactionConflict: false,
            compactionAutoUnknown: false,
            hostCompactionAuto: null,
        }
    }

    async function saveLocal(key: string, value: number | boolean): Promise<ConfigPayload> {
        if (key === COMPACT_MODE_KEY) {
            await deps.setCompactMode(value as boolean)
            compactMode = value as boolean
        } else {
            await deps.setRecentLimit(value as number)
            recentLimit = value as number
        }
        return localConfig(key)
    }

    async function ensureCatalog(force: boolean): Promise<void> {
        if (catalogLoading || (catalog && !force)) return
        catalogLoading = true
        rerenderOpenPickers()
        try {
            catalog = await deps.loadModels(force)
        } finally {
            catalogLoading = false
            // chips show catalog names / warnings too: refresh every chain row
            rerender(FIELDS.filter((f) => f.kind === "models").map((f) => f.key))
        }
    }

    function rerenderOpenPickers(): void {
        rerender([...openPickers])
    }

    async function run(keys: string[], action: () => Promise<ConfigPayload>, okMessage: string): Promise<void> {
        for (const key of keys) {
            busy.add(key)
            errors.delete(key)
        }
        rerender(keys)
        try {
            const next = await action()
            for (const key of keys) drafts.delete(key)
            if (!keys.some(isLocal)) {
                deps.onSaved(next)
                update(next, { error: null, recentLimit, compactMode })
            }
            deps.toast(okMessage, "success")
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            for (const key of keys) errors.set(key, message)
            deps.toast(message, "error")
        } finally {
            for (const key of keys) busy.delete(key)
            rerender(keys)
        }
    }

    async function onResetAll(): Promise<void> {
        if (!resetAllArmed) {
            resetAllArmed = true
            resetAll.update({ label: "Confirm: reset ALL settings?", variant: "destructive" })
            resetAllTimer = window.setTimeout(disarm, 4000)
            return
        }
        disarm()
        await run(FIELDS.map((f) => f.key), () => deps.reset(), "All settings reset to defaults")
    }

    function disarm(): void {
        resetAllArmed = false
        if (resetAllTimer !== null) window.clearTimeout(resetAllTimer)
        resetAllTimer = null
        resetAll.update({ label: "Reset all to defaults", variant: "outline" })
    }

    function rerender(keys: string[]): void {
        for (const key of keys) {
            const spec = LOCAL_SPECS[key] ?? FIELDS.find((f) => f.key === key)
            const cfg = isLocal(key) ? localConfig(key) : config
            const existing = rows.get(key)
            if (!spec || !existing || !cfg) continue
            const fresh = buildRow(spec, cfg)
            existing.node.replaceWith(fresh)
            rows.set(key, { node: fresh, signature: existing.signature })
        }
    }

    function buildRow(spec: FieldSpec, cfg: ConfigPayload): HTMLElement {
        const key = spec.key
        const locked = cfg.envOverrides[key]
        const baseline = baselineFor(cfg, key)
        const baseDraft = toDraft(spec, baseline)
        const draft: Draft = drafts.has(key) ? (drafts.get(key) as Draft) : baseDraft
        const dirty = !sameDraft(draft, baseDraft)
        const isBusy = busy.has(key)
        const inFile = key in cfg.file

        const row = el("div", spec.kind === "models" ? "bh-field bh-field-wide" : "bh-field")
        const head = el("div", "bh-field-head")
        head.append(el("span", "bh-field-label", spec.label), el("span", "bh-field-key bh-mono", key))
        if (locked) head.append(badge("env locked", "warning", `Overridden by environment variable ${locked}`))
        else if (inFile) head.append(badge("customized", "primary"))
        const fileDefaults = toStringList(cfg.envOverrides.models ? cfg.effective.models : (cfg.file.models ?? cfg.effective.models))
        if (!locked && cfg.pluginReported && inFile && differsFromEffective(cfg.file[key], cfg.effective[key], FALLBACK_STAGE_KEYS.includes(key), fileDefaults)) {
            head.append(badge("pending reload", "info", "config.json differs from what the plugin reports; it reloads within ~2s"))
        }
        const desc = el("div", "bh-item-sub bh-field-desc", spec.description)
        desc.title = spec.description
        row.append(head, desc)

        const effectiveText = formatConfigValue(spec, cfg.effective[key])
        head.title = `${spec.description} Effective: ${effectiveText}`

        const disabled = Boolean(locked) || isBusy
        const syncButtons = (): void => {
            const current = drafts.has(key) ? (drafts.get(key) as Draft) : baseDraft
            saveHost.dataset.dirty = String(!sameDraft(current, baseDraft))
            save.update({ disabled: disabled || sameDraft(current, baseDraft) })
        }
        const setDraft = (next: Draft): void => {
            if (sameDraft(next, baseDraft)) drafts.delete(key)
            else drafts.set(key, next)
            errors.delete(key)
            errorEl.textContent = ""
            syncButtons()
        }

        const editor = el("div", "bh-field-editor")
        if (spec.kind === "bool") {
            const box = el("input")
            box.type = "checkbox"
            box.checked = draft === true
            box.disabled = disabled
            box.addEventListener("change", () => setDraft(box.checked))
            const label = el("label", "bh-check")
            label.append(box, el("span", undefined, "enabled"))
            editor.append(label)
        } else if (spec.kind === "enum") {
            const select = el("select", "bh-input")
            for (const option of spec.options ?? []) {
                const opt = el("option", undefined, option)
                opt.value = option
                select.append(opt)
            }
            select.value = String(draft)
            select.disabled = disabled
            select.addEventListener("change", () => setDraft(select.value))
            editor.append(select)
        } else if (spec.kind === "models") {
            const list = Array.isArray(draft) ? draft : []
            const update = (next: string[]): void => {
                setDraft(next)
                rerender(key === "models" ? ["models", ...FALLBACK_STAGE_KEYS] : [key])
            }
            const effective = Array.isArray(cfg.effective[key]) ? (cfg.effective[key] as string[]) : []
            const chips = el("ol", "bh-chain")
            chips.setAttribute("aria-label", `${spec.label}: tried in this order`)
            let dragFrom = -1
            list.forEach((value, index) => {
                const chip = el("li", "bh-chain-item")
                const label = displayName(catalog, value)
                const unknown = !inCatalog(catalog, value)
                chip.append(el("span", "bh-chain-index", String(index + 1)))
                const name = el("span", "bh-chain-name bh-mono", value)
                if (label) name.title = label
                chip.append(name)
                if (unknown) {
                    const warn = el("span", "bh-chain-warn")
                    warn.append(icon("warning", 12))
                    warn.title = "Not in the published model catalog (kept as typed)"
                    warn.setAttribute("role", "img")
                    warn.setAttribute("aria-label", "Not in the published model catalog")
                    chip.append(warn)
                }
                if (locked) {
                    chip.classList.add("is-locked")
                } else {
                    const small = (glyph: IconName, title: string, onClick: () => void, off: boolean): HTMLButtonElement => {
                        const b = el("button", "bh-mini bh-chain-btn")
                        b.append(icon(glyph, 13))
                        b.type = "button"
                        b.title = title
                        b.setAttribute("aria-label", `${title}: ${value}`)
                        b.disabled = disabled || off
                        b.addEventListener("click", onClick)
                        return b
                    }
                    chip.append(
                        small("up", "Move up (tried earlier)", () => update(moveInChain(list, index, -1)), index === 0),
                        small("down", "Move down (tried later)", () => update(moveInChain(list, index, 1)), index === list.length - 1),
                        small("close", "Remove", () => update(removeFromChain(list, index)), false),
                    )
                    chip.draggable = !disabled
                    chip.addEventListener("dragstart", (event) => {
                        dragFrom = index
                        event.dataTransfer?.setData("text/plain", value)
                        chip.classList.add("is-dragging")
                    })
                    chip.addEventListener("dragend", () => chip.classList.remove("is-dragging"))
                    chip.addEventListener("dragover", (event) => {
                        if (dragFrom >= 0) event.preventDefault()
                    })
                    chip.addEventListener("drop", (event) => {
                        event.preventDefault()
                        const from = dragFrom
                        dragFrom = -1
                        if (from >= 0 && from !== index) update(reorderChain(list, from, index))
                    })
                }
                chips.append(chip)
            })
            if (list.length === 0) {
                const empty = el("li", "bh-chain-empty", key === "strongModels" ? "Empty: strong tier off" : FALLBACK_STAGE_KEYS.includes(key) ? "Empty: uses Default models" : "Empty: the plugin's default chain is used.")
                chips.append(empty)
            }
            editor.append(chips)
            if (FALLBACK_STAGE_KEYS.includes(key) && list.length > 0) {
                const defaultsDraft = drafts.get("models")
                const defaults = Array.isArray(defaultsDraft) ? defaultsDraft : toStringList(cfg.envOverrides.models ? cfg.effective.models : baselineFor(cfg, "models"))
                const tail = fallbackTail(list, defaults)
                if (tail.length > 0) editor.append(el("div", "bh-item-sub bh-chain-hint", `Then falls back to: ${tail.join(" -> ")}`))
            }
            editor.append(el("div", "bh-item-sub bh-chain-hint", "First is tried first; the next ones are fallbacks when it fails or is rate limited."))
            if (spec.modelKind === "decision" && catalog?.available && !hasDecisionModels(catalog)) {
                editor.append(
                    el("div", "bh-banner bh-chain-hint", "No decision models listed. Enable the opencode provider or add a decision provider in opencode.jsonc (or type provider/model)."),
                )
            }
            if (!locked) {
                const addHost = el("div", "bh-chain-add")
                const add = el("button", "bh-mini bh-add")
                add.type = "button"
                add.append(icon("plus", 12), el("span", undefined, " Add model"))
                add.disabled = disabled || list.length >= CHAIN_MAX
                add.setAttribute("aria-expanded", String(openPickers.has(key)))
                add.addEventListener("click", () => {
                    if (openPickers.has(key)) openPickers.delete(key)
                    else {
                        openPickers.add(key)
                        void ensureCatalog(false)
                    }
                    rerender([key])
                })
                addHost.append(add)
                editor.append(addHost)
                if (openPickers.has(key)) {
                    const picker = mountModelPicker({
                        catalog,
                        loading: catalogLoading,
                        chain: list,
                        effective,
                        kind: spec.modelKind,
                        onPick: (id) => {
                            const result = addToChain(list, id)
                            openPickers.delete(key)
                            if (result.ok) update(result.list)
                            else {
                                errors.set(key, result.reason === "duplicate" ? "Already in the chain" : result.reason === "full" ? "Chain is full" : "Use the provider/model format")
                                rerender([key])
                            }
                        },
                        onClose: () => {
                            openPickers.delete(key)
                            rerender([key])
                        },
                        onReload: () => void ensureCatalog(true),
                    })
                    editor.append(picker.node)
                    queueMicrotask(() => picker.focus())
                }
            }
        } else {
            const input = el("input", "bh-input bh-mono")
            input.type = "text"
            input.inputMode = spec.kind === "int" ? "numeric" : "decimal"
            input.value = String(draft)
            input.disabled = disabled
            input.addEventListener("input", () => setDraft(input.value))
            input.addEventListener("keydown", (event) => {
                if (event.key === "Enter" && !save.isDisabled()) void doSave()
            })
            editor.append(input)
            if (spec.kind === "ratio" && spec.min !== undefined && spec.max !== undefined && spec.max <= 1) {
                const range = el("input", "bh-range")
                range.type = "range"
                range.min = String(spec.min)
                range.max = String(spec.max)
                range.step = "0.05"
                range.value = String(Number(input.value) || spec.min)
                range.disabled = disabled
                range.setAttribute("aria-label", spec.label)
                range.addEventListener("input", () => {
                    input.value = range.value
                    setDraft(range.value)
                })
                input.addEventListener("input", () => {
                    const n = Number(input.value)
                    if (Number.isFinite(n)) range.value = String(n)
                })
                editor.append(range)
            }
        }
        row.append(editor)

        const actions = el("div", "bh-field-actions")
        const saveHost = el("span")
        let saveDisabled = true
        const save = (() => {
            const handle = mountButton(saveHost, {
                label: "Save",
                size: "xs",
                disabled: true,
                loading: isBusy,
                onClick: () => void doSave(),
            })
            return {
                update: (next: { disabled: boolean }) => {
                    saveDisabled = next.disabled
                    handle.update({ disabled: next.disabled })
                },
                isDisabled: () => saveDisabled,
            }
        })()
        const resetHost = el("span")
        mountButton(resetHost, {
            label: "Reset",
            variant: "ghost",
            size: "xs",
            disabled: isBusy || !inFile,
            onClick: () =>
                void run(
                    [key],
                    () =>
                        isLocal(key)
                            ? saveLocal(key, key === COMPACT_MODE_KEY ? COMPACT_MODE_DEFAULT : RECENT_LIMIT_DEFAULT)
                            : deps.reset([key]),
                    `${spec.label} reset to default`,
                ),
        })
        resetHost.querySelector("button")?.setAttribute("title", "Reset to default")
        resetHost.querySelector("button")?.setAttribute("aria-label", `Reset ${spec.label} to default`)
        actions.append(saveHost, resetHost)
        row.append(actions)
        const errorEl = el("div", "bh-field-error", errors.get(key) ?? "")
        row.append(errorEl)
        syncButtons()

        async function doSave(): Promise<void> {
            const current = drafts.has(key) ? (drafts.get(key) as Draft) : baseDraft
            const value = draftToValue(spec, current)
            const checked =
                key === RECENT_LIMIT_KEY
                    ? validateRecentLimit(value)
                    : key === COMPACT_MODE_KEY
                      ? validateCompactMode(value)
                      : validateField(key, value)
            if (!checked.ok) {
                errors.set(key, checked.error)
                errorEl.textContent = checked.error
                return
            }
            const plan = Array.isArray(checked.value) ? chainSavePlan(key, checked.value as string[]) : null
            await run(
                [key],
                () =>
                    isLocal(key)
                        ? saveLocal(key, checked.value as number | boolean)
                        : plan?.action === "unset"
                          ? deps.reset([key])
                          : deps.save({ [key]: checked.value }, []),
                `${spec.label} saved`,
            )
        }

        return row
    }

    function updateLocalRows(): void {
        for (const [key, spec] of Object.entries(LOCAL_SPECS)) {
            const local = localConfig(key)
            const signature = JSON.stringify(local.effective)
            const existing = rows.get(key)
            if (existing && existing.signature === signature) continue
            const fresh = buildRow(spec, local)
            if (existing) existing.node.replaceWith(fresh)
            else groupBody(DISPLAY_GROUP.id).append(fresh)
            rows.set(key, { node: fresh, signature })
        }
    }

    function update(next: ConfigPayload | null, extra: SettingsExtra): void {
        config = next
        recentLimit = extra.recentLimit
        compactMode = extra.compactMode
        loadError = next ? null : extra.error
        updateLocalRows()
        banners.replaceChildren()
        resetAllHost.hidden = !next
        if (!next) {
            if (loadError) {
                const box = el("div", "bh-banner bh-banner-error bh-failed")
                box.append(el("span", "bh-failed-text", `Could not load plugin settings: ${loadError}`))
                const retry = el("button", "bh-mini", "Retry")
                retry.type = "button"
                retry.addEventListener("click", () => deps.retry())
                box.append(retry)
                banners.append(box)
            } else {
                banners.append(el("div", "bh-hint", "Loading settings..."))
            }
            return
        }
        if (!next.pluginReported) {
            banners.append(
                el(
                    "div",
                    "bh-banner",
                    "Plugin has not reported its effective config yet; restart oc2-server to load the new plugin version. Defaults shown are the built-in fallback table; env overrides are unknown.",
                ),
            )
        }
        if (next.compactionConflict) {
            banners.append(
                el(
                    "div",
                    "bh-banner bh-banner-error",
                    'Compaction owner is "blackhole" but OpenCode native auto compaction is still on, so Blackhole is NOT triggering compaction (it backs off to avoid double compaction). Set "compaction": { "auto": false, ... } in opencode.jsonc (keep your other compaction keys), then restart oc2-server. This extension never edits opencode.jsonc.',
                ),
            )
        }
        if (next.compactionAutoUnknown) {
            banners.append(
                el(
                    "div",
                    "bh-banner bh-banner-error",
                    'Compaction owner is "blackhole" but the plugin could not read compaction.auto from opencode.jsonc, so Blackhole is NOT triggering compaction (fail safe). Set "compaction": { "auto": false, ... } in opencode.jsonc, make sure the file is readable JSONC, then restart oc2-server.',
                ),
            )
        }
        if (next.fileError) {
            banners.append(el("div", "bh-banner bh-banner-error", `${next.fileError}. Use "Reset all" to rewrite it.`))
        }
        if (!catalog && !catalogLoading && !catalogRequested) {
            catalogRequested = true
            void ensureCatalog(false)
        }
        renderTriage(next)
        for (const spec of FIELDS) {
            const key = spec.key
            // Drop drafts that now equal the server baseline.
            const base = toDraft(spec, baselineFor(next, key))
            const draft = drafts.get(key)
            if (draft !== undefined && sameDraft(draft, base)) drafts.delete(key)

            const signature = JSON.stringify([next.file[key], next.effective[key], next.defaults[key], next.envOverrides[key], next.pluginReported])
            const existing = rows.get(key)
            if (existing && existing.signature === signature) continue
            const fresh = buildRow(spec, next)
            if (existing) existing.node.replaceWith(fresh)
            else groupBody(spec.group).append(fresh)
            rows.set(key, { node: fresh, signature })
        }
    }

    update(null, { error: null, recentLimit, compactMode })
    return { node, update }
}
