/**
 * Shared renderers for observations, reflections and runs.
 * Used by the status card (compact) and the full page (Memory / Activity).
 * Cards are click-to-expand; expanded ids live in a Set owned by the caller.
 */

import type { ObservationItem, Priority, ReflectionItem, RunInfo } from "../service/stats"
import { icon } from "./icons"
import type { IconName } from "./icons"
import { describeReason, el, formatAge, shortId } from "./util"

/** One curation op as sent to POST /memory/ops. */
export interface OpInput {
    op: "pin" | "unpin" | "remove" | "restore" | "add" | "edit"
    targetId?: string
    text?: string
    priority?: Priority
    pinned?: boolean
}

export interface EditDraft {
    id: string
    text: string
    priority: Priority
}

/** Curation state + actions, owned by the page / status card and passed to the row renderers. */
export interface CurateOptions {
    /** Icons only (status card) instead of text buttons. */
    compact: boolean
    /** targetId -> optimistic label ("pending...") while the plugin has not applied the op. */
    pending: ReadonlyMap<string, string>
    /** Row id whose "Remove" is waiting for inline confirmation. */
    confirming: string | null
    editing: EditDraft | null
    setConfirming: (id: string | null) => void
    startEdit: (item: ObservationItem) => void
    cancelEdit: () => void
    send: (op: OpInput) => void
}

export interface CardOptions {
    expanded: Set<string>
    onToggle: (id: string) => void
    /** Page only: filter the list to one reflection's observations. */
    onLinkFilter?: (reflectionId: string) => void
    /** Pin / remove / edit / restore controls on observation rows. */
    curate?: CurateOptions
}

/** observation id -> ids of reflections that cite it. */
export function reflectionLinks(reflections: ReflectionItem[]): Map<string, string[]> {
    const map = new Map<string, string[]>()
    for (const reflection of reflections) {
        for (const sourceId of reflection.sourceIds) {
            const list = map.get(sourceId)
            if (list) list.push(reflection.id)
            else map.set(sourceId, [reflection.id])
        }
    }
    return map
}

function cardShell(id: string, opts: CardOptions): { card: HTMLElement; open: boolean } {
    const open = opts.expanded.has(id)
    const card = el("div", open ? "bh-item bh-card is-open" : "bh-item bh-card")
    card.tabIndex = 0
    card.setAttribute("role", "button")
    card.setAttribute("aria-expanded", String(open))
    const toggle = (): void => opts.onToggle(id)
    card.addEventListener("click", (event) => {
        if ((event.target as HTMLElement).closest("button, textarea, select, input, .bh-edit")) return
        toggle()
    })
    card.addEventListener("keydown", (event) => {
        if (event.target !== card) return
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            toggle()
        }
    })
    return { card, open }
}

const PRIO_LETTER: Record<string, string> = { high: "H", medium: "M", low: "L", reflection: "R" }

/** Priority / reflection marker: color from the host theme + a letter (H/M/L/R) as the second cue. */
export function prioMarker(tone: string, label: string): HTMLElement {
    const node = el("span", "bh-prio")
    node.dataset.tone = tone
    node.setAttribute("role", "img")
    node.setAttribute("aria-label", label)
    node.title = label
    node.append(el("span", "bh-prio-letter", PRIO_LETTER[tone] ?? "?"))
    if (tone !== "reflection") node.append(el("span", "bh-prio-word", tone))
    else node.append(el("span", "bh-prio-word", "reflection"))
    return node
}

/** Legend for the markers; shown once above the Memory lists. */
export function priorityLegend(): HTMLElement {
    const legend = el("div", "bh-legend")
    legend.setAttribute("aria-label", "Legend")
    for (const [tone, label] of [["high", "high"], ["medium", "medium"], ["low", "low"], ["reflection", "reflection"]] as const) {
        const item = el("span")
        const marker = prioMarker(tone, `${label}${tone === "reflection" ? "" : " priority"}`)
        marker.querySelector(".bh-prio-word")?.remove()
        item.append(marker, el("span", undefined, label))
        legend.append(item)
    }
    const manual = el("span")
    manual.append(badge("manual", "added by you", "manual", "user"), el("span", undefined, "added by you"))
    legend.append(manual)
    return legend
}

function badge(text: string, title: string, tone?: string, glyph?: IconName): HTMLElement {
    const node = el("span", "bh-badge bh-badge-xs")
    if (glyph) node.append(icon(glyph, 11))
    if (text) node.append(el("span", undefined, text))
    node.setAttribute("aria-label", title)
    node.title = title
    if (tone) node.dataset.tone = tone
    return node
}

/** Touch-only "...": reveals the row (details + actions) where hover does not exist. */
function kebab(open: boolean, onToggle: () => void): HTMLButtonElement {
    const button = el("button", "bh-kebab")
    button.append(icon("more", 16))
    button.type = "button"
    button.title = open ? "Hide details" : "Show details and actions"
    button.setAttribute("aria-label", button.title)
    button.setAttribute("aria-expanded", String(open))
    button.addEventListener("click", (event) => {
        event.stopPropagation()
        onToggle()
    })
    return button
}

export function observationCard(
    item: ObservationItem,
    links: Map<string, string[]>,
    opts: CardOptions,
    archived = false,
): HTMLElement {
    const id = `o:${item.id || item.text.slice(0, 24)}`
    const { card, open } = cardShell(id, opts)
    const curate = item.id ? opts.curate : undefined
    const pendingLabel = curate?.pending.get(item.id)
    if (pendingLabel) card.classList.add("is-pending")
    const editing = curate?.editing?.id === item.id ? curate.editing : null
    const confirming = curate?.confirming === item.id
    card.classList.add("bh-row")

    const head = el("div", "bh-row-head")
    head.append(prioMarker(item.priority, `${item.priority} priority`))
    if (!editing) head.append(el("div", open ? "bh-row-text is-open" : "bh-row-text", item.text))
    else head.append(el("div", "bh-row-text", "Editing..."))
    const badges = el("span", "bh-row-badges")
    if (item.pinned) badges.append(badge("", "pinned", undefined, "pin"))
    if (item.source === "manual") badges.append(badge("manual", "added by you (manual)", "manual", "user"))
    if (archived && item.removedBy) {
        const mine = item.removedBy === "user" || item.removedBy === "manual" || item.removedBy === "ui"
        badges.append(
            badge(
                mine ? "removed | you" : "removed",
                `${mine ? "removed by you" : `removed by ${item.removedBy}`}${item.removedAt ? ` ${formatAge(item.removedAt)}` : ""}`,
                "warning",
            ),
        )
    }
    if (pendingLabel) badges.append(badge(pendingLabel, pendingLabel, "info"))
    head.append(badges, el("span", "bh-item-time", formatAge(item.timestamp)))
    if (!editing) head.append(kebab(open, () => opts.onToggle(id)))
    card.append(head)

    if (editing && curate) card.append(editForm(editing, curate))

    const refs = links.get(item.id) ?? []
    if (open && !editing) {
        const facts: string[] = [`${item.priority} priority`]
        if (item.sourceSeqs.length > 0) facts.push(`${item.sourceSeqs.length} source message${item.sourceSeqs.length === 1 ? "" : "s"}`)
        if (archived) facts.push("archived")
        const row = el("div", "bh-item-sub bh-chiprow")
        row.append(el("span", undefined, facts.join(" | ")))
        for (const reflectionId of refs) {
            const chip = el("button", "bh-chip")
            chip.append(icon("up", 11), el("span", undefined, ` reflection ${shortId(reflectionId)}`))
            chip.type = "button"
            chip.title = opts.onLinkFilter ? "Show only observations linked to this reflection" : "Reflection citing this observation"
            if (opts.onLinkFilter) chip.addEventListener("click", () => opts.onLinkFilter?.(reflectionId))
            else chip.disabled = true
            row.append(chip)
        }
        card.append(row)
        if (item.sourceSeqs.length > 0) card.append(el("div", "bh-item-sub bh-mono", `message seq ${item.sourceSeqs.join(", ")}`))
    }
    if (curate && !editing) {
        const actions = actionRow(item, archived, curate, Boolean(pendingLabel))
        // hover/focus reveals the icons over the row; open or confirming rows show them inline
        actions.classList.add(open || confirming ? "bh-actions-static" : "bh-actions-hover")
        card.append(actions)
    }
    return card
}

function actionButton(
    curate: CurateOptions,
    glyph: IconName,
    label: string,
    onClick: () => void,
    disabled: boolean,
    tone?: string,
): HTMLButtonElement {
    const button = el("button", "bh-mini bh-act")
    button.append(icon(glyph, 13), el("span", "bh-act-label", ` ${label}`))
    button.type = "button"
    button.title = label
    button.setAttribute("aria-label", label)
    button.disabled = disabled
    if (tone) button.dataset.tone = tone
    button.addEventListener("click", (event) => {
        event.stopPropagation()
        onClick()
    })
    return button
}

function actionRow(item: ObservationItem, archived: boolean, curate: CurateOptions, busy: boolean): HTMLElement {
    const row = el("div", "bh-actions-row")
    const id = item.id
    if (archived) {
        row.append(actionButton(curate, "restore", "Restore", () => curate.send({ op: "restore", targetId: id }), busy))
        return row
    }
    if (curate.confirming === id) {
        row.append(
            el("span", "bh-item-sub", "Remove this observation?"),
            actionButton(curate, "check", "Confirm remove", () => {
                curate.setConfirming(null)
                curate.send({ op: "remove", targetId: id })
            }, busy, "danger"),
            actionButton(curate, "close", "Cancel", () => curate.setConfirming(null), false),
        )
        return row
    }
    row.append(
        actionButton(
            curate,
            "pin",
            item.pinned ? "Unpin" : "Pin",
            () => curate.send({ op: item.pinned ? "unpin" : "pin", targetId: id }),
            busy,
        ),
        actionButton(curate, "edit", "Edit", () => curate.startEdit(item), busy),
        actionButton(curate, "trash", "Remove", () => curate.setConfirming(id), busy),
    )
    return row
}

function editForm(draft: EditDraft, curate: CurateOptions): HTMLElement {
    const form = el("div", "bh-edit")
    const area = el("textarea", "bh-input bh-textarea")
    area.value = draft.text
    area.maxLength = 2000
    area.rows = 3
    area.addEventListener("input", () => {
        draft.text = area.value
        save.disabled = !area.value.trim()
    })
    const select = el("select", "bh-input")
    for (const value of ["high", "medium", "low"] as const) {
        const option = el("option", undefined, value)
        option.value = value
        select.append(option)
    }
    select.value = draft.priority
    select.addEventListener("change", () => {
        draft.priority = select.value as Priority
    })
    const save = el("button", "bh-mini bh-act", "Save")
    save.type = "button"
    save.disabled = !draft.text.trim()
    save.addEventListener("click", () => {
        const text = draft.text.trim()
        if (!text) return
        curate.send({ op: "edit", targetId: draft.id, text, priority: draft.priority })
        curate.cancelEdit()
    })
    const cancel = el("button", "bh-mini bh-act", "Cancel")
    cancel.type = "button"
    cancel.addEventListener("click", () => curate.cancelEdit())
    const row = el("div", "bh-actions-row")
    row.append(select, save, cancel)
    form.append(area, row)
    queueMicrotask(() => {
        const active = document.activeElement
        if (!active || active === document.body) area.focus()
    })
    return form
}

export function reflectionCard(
    item: ReflectionItem,
    observationsById: Map<string, ObservationItem>,
    opts: CardOptions,
): HTMLElement {
    const id = `r:${item.id || item.text.slice(0, 24)}`
    const { card, open } = cardShell(id, opts)
    card.classList.add("bh-row")
    const head = el("div", "bh-row-head")
    head.append(prioMarker("reflection", "reflection"), el("div", open ? "bh-row-text is-open" : "bh-row-text", item.text))
    const badges = el("span", "bh-row-badges")
    if (item.sourceIds.length > 0) badges.append(badge(String(item.sourceIds.length), `${item.sourceIds.length} linked observations`, undefined, "link"))
    head.append(badges, el("span", "bh-item-time", formatAge(item.timestamp)), kebab(open, () => opts.onToggle(id)))
    card.append(head)
    if (!open) return card
    const known = item.sourceIds.filter((sid) => observationsById.has(sid)).length
    const row = el("div", "bh-item-sub bh-chiprow")
    row.append(
        el(
            "span",
            undefined,
            item.sourceIds.length === 0
                ? "no linked observations"
                : `${item.sourceIds.length} linked observation${item.sourceIds.length === 1 ? "" : "s"}` +
                      (known < item.sourceIds.length ? ` (${known} still in pool)` : ""),
        ),
    )
    if (opts.onLinkFilter && item.sourceIds.length > 0) {
        const chip = el("button", "bh-chip", "show linked")
        chip.type = "button"
        chip.addEventListener("click", () => opts.onLinkFilter?.(item.id))
        row.append(chip)
    }
    card.append(row)
    for (const sourceId of item.sourceIds) {
        const source = observationsById.get(sourceId)
        const line = el("div", "bh-link-line")
        if (source) line.append(prioMarker(source.priority, `${source.priority} priority`), el("span", "bh-link-text", source.text))
        else line.append(el("span", "bh-mono bh-item-sub", `${shortId(sourceId)} | no longer in pool`))
        card.append(line)
    }
    return card
}

/** "triage: decision:opencode/jev-1.13-free p=0.91" for runs the plugin attributed to a trigger engine. */
export function triageLabel(run: RunInfo): string {
    if (!run.engine) return ""
    const p = run.probability !== undefined ? ` p=${run.probability.toFixed(2)}` : ""
    return `triage: ${run.engine}${p}`
}

export function runCard(run: RunInfo): HTMLElement {
    const card = el("div", "bh-item bh-row")
    const head = el("div", "bh-row-head")
    const stage = el("span", "bh-tag", run.stage)
    if (!run.ok) stage.dataset.tone = "high"
    const text = el("div", "bh-row-text is-open", describeReason(run.reason))
    head.append(stage, text, el("span", "bh-item-time", `${run.ok ? "ok" : "failed"} | ${formatAge(run.at)}`))
    card.append(head)
    if (run.model) card.append(el("div", "bh-item-sub bh-mono", run.model))
    const triage = triageLabel(run)
    if (triage) card.append(el("div", "bh-item-sub bh-mono", triage))
    return card
}
