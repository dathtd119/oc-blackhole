/**
 * Searchable model picker, modeled on the composer's model chooser: grouped by
 * provider, type-to-filter, keyboard navigation (Up/Down/Home/End, Enter, Esc),
 * connected providers only by default, current effective models highlighted and
 * a custom "provider/model" entry for ids that are not in the catalog.
 * Rendered inline (the iframe has no popover layer); the owner mounts and disposes it.
 */

import type { ModelsPayload } from "../service/models"
import { filterCatalog, formatCount, isModelId, modelKey } from "./chain"
import { icon } from "./icons"
import { el } from "./util"

export interface PickerOptions {
    catalog: ModelsPayload | null
    loading: boolean
    /** Entries already in the chain being edited (cannot be added twice). */
    chain: readonly string[]
    /** Effective models of this field (highlighted). */
    effective: readonly string[]
    onPick: (id: string) => void
    onClose: () => void
    onReload: () => void
    /** "decision": list only decision-type models (chat pickers hide them). */
    kind?: "decision"
}

interface Entry {
    id: string
    custom: boolean
    node: HTMLElement
}

let pickerSeq = 0
/** Remembered for the session so the choice survives re-opening the picker. */
let showUnconnectedPref = false

export interface ModelPicker {
    node: HTMLElement
    focus: () => void
}

export function mountModelPicker(opts: PickerOptions): ModelPicker {
    const uid = `bh-picker-${++pickerSeq}`
    const node = el("div", "bh-picker")
    node.setAttribute("role", "dialog")
    node.setAttribute("aria-label", "Choose a model")

    const catalog = opts.catalog
    const banner = el("div", "bh-banner bh-picker-banner")
    if (opts.loading && !catalog) {
        banner.textContent = "Loading the model list..."
    } else if (!catalog?.available) {
        banner.textContent =
            "Model list not published yet; restart oc2-server to load the new plugin version, or type a model manually."
    } else {
        banner.hidden = true
    }

    const search = el("input", "bh-input bh-picker-search")
    search.type = "text"
    search.placeholder = catalog?.available ? "Search provider or model, or type provider/model" : "Type provider/model"
    search.spellcheck = false
    search.setAttribute("role", "combobox")
    search.setAttribute("aria-autocomplete", "list")
    search.setAttribute("aria-expanded", "true")
    search.setAttribute("aria-controls", `${uid}-list`)
    search.setAttribute("aria-label", "Search models")

    const toggleLabel = el("label", "bh-check bh-picker-toggle")
    const toggle = el("input")
    toggle.type = "checkbox"
    toggle.checked = showUnconnectedPref
    toggleLabel.append(toggle, el("span", undefined, "Show unconnected providers"))
    toggleLabel.hidden = !catalog?.available

    const reload = el("button", "bh-mini bh-picker-reload")
    reload.type = "button"
    reload.title = "Reload the model list"
    reload.setAttribute("aria-label", "Reload the model list")
    reload.append(icon("refresh", 13))
    reload.addEventListener("click", () => opts.onReload())

    const close = el("button", "bh-mini bh-picker-close")
    close.type = "button"
    close.title = "Close (Esc)"
    close.setAttribute("aria-label", "Close the model picker")
    close.append(icon("close", 13))
    close.addEventListener("click", () => opts.onClose())

    const top = el("div", "bh-picker-top")
    top.append(search, reload, close)
    const tools = el("div", "bh-picker-tools")
    tools.append(toggleLabel)
    const message = el("div", "bh-item-sub bh-picker-message")
    message.setAttribute("aria-live", "polite")
    const list = el("div", "bh-picker-list")
    list.id = `${uid}-list`
    list.setAttribute("role", "listbox")
    list.setAttribute("aria-label", "Models")
    if (opts.kind === "decision") {
        tools.append(
            el(
                "span",
                "bh-item-sub",
                "Configure the decision provider in opencode.jsonc first; external /systemone providers work. Unlisted ones: type provider/model.",
            ),
        )
    }
    node.append(banner, top, tools, message, list)

    let entries: Entry[] = []
    let active = -1

    function setActive(next: number, scroll = true): void {
        if (entries.length === 0) {
            active = -1
            search.removeAttribute("aria-activedescendant")
            return
        }
        active = (next + entries.length) % entries.length
        entries.forEach((entry, i) => {
            const on = i === active
            entry.node.classList.toggle("is-active", on)
            entry.node.setAttribute("aria-selected", String(on))
            if (on) {
                search.setAttribute("aria-activedescendant", entry.node.id)
                if (scroll) entry.node.scrollIntoView({ block: "nearest" })
            }
        })
    }

    function pick(id: string): void {
        if (opts.chain.includes(id)) return
        opts.onPick(id)
    }

    function option(id: string, custom: boolean, index: number): HTMLElement {
        const row = el("div", "bh-picker-option")
        row.id = `${uid}-opt-${index}`
        row.setAttribute("role", "option")
        row.setAttribute("aria-selected", "false")
        const already = opts.chain.includes(id)
        if (already) row.setAttribute("aria-disabled", "true")
        if (opts.effective.includes(id)) row.classList.add("is-effective")
        row.addEventListener("mousedown", (event) => event.preventDefault())
        row.addEventListener("click", () => pick(id))
        row.addEventListener("mousemove", () => {
            const at = entries.findIndex((entry) => entry.node === row)
            if (at >= 0 && at !== active) setActive(at, false)
        })
        return row
    }

    function render(): void {
        const query = search.value.trim()
        message.textContent = ""
        list.replaceChildren()
        entries = []
        const { groups, hiddenMatches } = filterCatalog(catalog, query, toggle.checked, opts.kind)
        const nodes: HTMLElement[] = []
        let index = 0

        const exact = groups.some((g) => g.models.some((m) => modelKey(g.provider.id, m.id).toLowerCase() === query.toLowerCase()))
        if (query && isModelId(query) && !exact) {
            const row = option(query, true, index++)
            row.classList.add("bh-picker-custom")
            row.append(icon("plus", 13), el("span", "bh-picker-name", "Use custom entry"), el("span", "bh-picker-id bh-mono", query))
            entries.push({ id: query, custom: true, node: row })
            nodes.push(row)
        }

        for (const group of groups) {
            const header = el("div", "bh-picker-group")
            header.setAttribute("role", "presentation")
            header.append(el("span", "bh-picker-group-name", group.provider.name), el("span", "bh-picker-group-id bh-mono", group.provider.id))
            if (!group.provider.connected) header.append(el("span", "bh-badge bh-badge-xs", "not connected"))
            nodes.push(header)
            for (const model of group.models) {
                const id = modelKey(group.provider.id, model.id)
                const row = option(id, false, index++)
                row.append(icon(opts.chain.includes(id) ? "check" : "chevron", 12))
                const text = el("span", "bh-picker-text")
                text.append(el("span", "bh-picker-name", model.name), el("span", "bh-picker-id bh-mono", id))
                row.append(text)
                const meta = el("span", "bh-picker-meta")
                if (opts.effective.includes(id)) meta.append(el("span", "bh-badge bh-badge-xs", "in use"))
                if (opts.chain.includes(id)) meta.append(el("span", "bh-badge bh-badge-xs", "added"))
                if (model.enabled === false) meta.append(el("span", "bh-badge bh-badge-xs", "disabled"))
                if (model.context) meta.append(el("span", "bh-picker-fact", `${formatCount(model.context)} ctx`))
                if (model.variants?.length) {
                    const variants = el("span", "bh-picker-fact", `${model.variants.length} variant${model.variants.length === 1 ? "" : "s"}`)
                    variants.title = model.variants.join(", ")
                    meta.append(variants)
                }
                row.append(meta)
                entries.push({ id, custom: false, node: row })
                nodes.push(row)
            }
        }
        list.replaceChildren(...nodes)

        if (catalog?.available && groups.length === 0 && !entries.length) {
            message.textContent = query
                ? hiddenMatches > 0
                    ? `${hiddenMatches} match${hiddenMatches === 1 ? "" : "es"} in unconnected providers. Turn on "Show unconnected providers" to see them.`
                    : "No models match. Type provider/model and press Enter to add a custom entry."
                : "No connected providers. Turn on \"Show unconnected providers\" or type provider/model."
        } else if (hiddenMatches > 0) {
            message.textContent = `${hiddenMatches} more in unconnected providers (hidden).`
        } else if (query && !isModelId(query) && entries.length === 0) {
            message.textContent = "Custom entries use the provider/model format."
        }
        setActive(entries.length > 0 ? 0 : -1, false)
    }

    search.addEventListener("input", render)
    toggle.addEventListener("change", () => {
        showUnconnectedPref = toggle.checked
        render()
    })
    node.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            opts.onClose()
        }
    })
    search.addEventListener("keydown", (event) => {
        switch (event.key) {
            case "ArrowDown":
                event.preventDefault()
                setActive(active + 1)
                break
            case "ArrowUp":
                event.preventDefault()
                setActive(active - 1)
                break
            case "Home":
                if (entries.length > 0) {
                    event.preventDefault()
                    setActive(0)
                }
                break
            case "End":
                if (entries.length > 0) {
                    event.preventDefault()
                    setActive(entries.length - 1)
                }
                break
            case "Enter": {
                event.preventDefault()
                const entry = entries[active]
                if (entry) pick(entry.id)
                else if (isModelId(search.value)) pick(search.value.trim())
                else message.textContent = "Custom entries use the provider/model format."
                break
            }
        }
    })

    render()
    return { node, focus: () => search.focus() }
}
