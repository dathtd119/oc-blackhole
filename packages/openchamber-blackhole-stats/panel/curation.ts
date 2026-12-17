/**
 * Curation controller: optimistic "pending..." state for memory ops, ack
 * tracking against /stats (`pendingOps`), failed-op banners and Dismiss.
 *
 * The extension never edits the ledger. Ops go to POST /memory/ops (inbox
 * files); the plugin applies them within ~1.5s. While ops are pending the
 * owner polls /stats fast (`awaiting()`); after ACK_TIMEOUT_MS without the
 * inbox draining we say the plugin did not apply them.
 */

import type { FailedOp } from "../service/memory-ops"
import type { ObservationItem, StatsPayload } from "../service/stats"
import type { CurateOptions, EditDraft, OpInput } from "./memory-view"
import { el } from "./util"

export const ACK_TIMEOUT_MS = 15_000
export const FAST_POLL_MS = 1500
const OPS_SESSION_ID = /^ses_[A-Za-z0-9]+$/

export interface CurationDeps {
    getSessionId: () => string | null
    postOps: (sessionId: string, ops: OpInput[]) => Promise<void>
    dismiss: (file: string) => Promise<void>
    /** Re-render everything that shows curation state. */
    rerender: () => void
    /** Fetch /stats now. */
    refresh: () => void
    toast: (message: string, tone: "success" | "error") => void
}

export interface Curation {
    options: (compact: boolean) => CurateOptions
    /** Placeholder rows for adds the plugin has not applied yet. */
    addPlaceholders: () => HTMLElement[]
    /** Failed-ops + stale-plugin banners; null when there is nothing to show. */
    banners: (stats: StatsPayload | null) => HTMLElement | null
    send: (op: OpInput) => void
    /** Call after every successful /stats fetch with the time the fetch started. */
    noteStats: (stats: StatsPayload, fetchStartedAt: number) => void
    awaiting: () => boolean
    /** True while a field inside an edit form has focus (skip poll re-renders). */
    isEditingFocused: () => boolean
}

const LABELS: Record<OpInput["op"], string> = {
    pin: "pinning...",
    unpin: "unpinning...",
    remove: "removing...",
    restore: "restoring...",
    add: "pending...",
    edit: "saving...",
}

export function createCuration(deps: CurationDeps): Curation {
    const pending = new Map<string, string>()
    const adds: { text: string; priority: string }[] = []
    let awaitingSince: number | null = null
    let lastPostDoneAt = 0
    let stale = false
    let confirming: string | null = null
    let editing: EditDraft | null = null
    const dismissing = new Set<string>()

    function clearOptimistic(): void {
        pending.clear()
        adds.length = 0
    }

    function send(op: OpInput): void {
        const sessionId = deps.getSessionId()
        if (!sessionId || !OPS_SESSION_ID.test(sessionId)) {
            deps.toast("No valid session selected for this change.", "error")
            return
        }
        if (op.targetId) pending.set(op.targetId, LABELS[op.op])
        if (op.op === "add") adds.push({ text: op.text ?? "", priority: op.priority ?? "medium" })
        awaitingSince = Date.now()
        lastPostDoneAt = 0
        stale = false
        deps.rerender()
        deps
            .postOps(sessionId, [op])
            .then(() => {
                lastPostDoneAt = Date.now()
                deps.refresh()
            })
            .catch((error: unknown) => {
                if (op.targetId) pending.delete(op.targetId)
                if (op.op === "add") adds.pop()
                if (pending.size === 0 && adds.length === 0) awaitingSince = null
                deps.toast(error instanceof Error ? error.message : String(error), "error")
                deps.rerender()
            })
    }

    function options(compact: boolean): CurateOptions {
        return {
            compact,
            pending,
            confirming,
            editing,
            setConfirming: (id) => {
                confirming = id
                deps.rerender()
            },
            startEdit: (item: ObservationItem) => {
                confirming = null
                editing = { id: item.id, text: item.text, priority: item.priority }
                deps.rerender()
            },
            cancelEdit: () => {
                editing = null
                deps.rerender()
            },
            send,
        }
    }

    function noteStats(stats: StatsPayload, fetchStartedAt: number): void {
        const inbox = typeof stats.pendingOps === "number" ? stats.pendingOps : 0
        if (awaitingSince !== null) {
            if (inbox === 0 && lastPostDoneAt > 0 && fetchStartedAt >= lastPostDoneAt) {
                clearOptimistic()
                awaitingSince = null
                stale = false
            } else if (Date.now() - awaitingSince > ACK_TIMEOUT_MS) {
                clearOptimistic()
                awaitingSince = null
                stale = inbox > 0
            }
        } else if (stale && inbox === 0) {
            stale = false
        }
    }

    function banners(stats: StatsPayload | null): HTMLElement | null {
        const failed: FailedOp[] = Array.isArray(stats?.failedOps) ? stats.failedOps : []
        if (!stale && failed.length === 0) return null
        const box = el("div", "bh-curation-banners")
        if (stale) {
            box.append(
                el(
                    "div",
                    "bh-banner bh-banner-error",
                    "Plugin did not apply your changes yet - is oc2-server running the new plugin?",
                ),
            )
        }
        for (const entry of failed) {
            const row = el("div", "bh-banner bh-banner-error bh-failed")
            const what = [entry.op, entry.targetId ? entry.targetId.slice(0, 8) : ""].filter(Boolean).join(" ")
            row.append(el("span", "bh-failed-text", `${what ? `${what}: ` : ""}${entry.error}`))
            const button = el("button", "bh-mini", "Dismiss")
            button.type = "button"
            button.disabled = dismissing.has(entry.file)
            button.addEventListener("click", () => {
                dismissing.add(entry.file)
                button.disabled = true
                deps
                    .dismiss(entry.file)
                    .then(() => deps.refresh())
                    .catch((error: unknown) =>
                        deps.toast(error instanceof Error ? error.message : String(error), "error"),
                    )
                    .finally(() => {
                        dismissing.delete(entry.file)
                    })
            })
            row.append(button)
            box.append(row)
        }
        return box
    }

    function addPlaceholders(): HTMLElement[] {
        return adds.map((add) => {
            const card = el("div", "bh-item is-pending")
            const top = el("div", "bh-item-top")
            const tag = el("span", "bh-tag", add.priority)
            tag.dataset.tone = add.priority
            const badge = el("span", "bh-badge", "pending...")
            badge.dataset.tone = "info"
            top.append(tag, el("span", "bh-badge", "manual"), badge)
            card.append(top, el("div", "bh-item-text", add.text))
            return card
        })
    }

    return {
        options,
        addPlaceholders,
        banners,
        send,
        noteStats,
        awaiting: () => awaitingSince !== null,
        isEditingFocused: () => {
            const active = document.activeElement
            return active instanceof HTMLElement && active.closest(".bh-edit") !== null
        },
    }
}
