/** Shared DOM + formatting helpers for the Blackhole panel, card and page. */

import type { AutoCompaction } from "../service/stats"

export function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
}

export function formatTokens(tokens: number): string {
    const value = Math.max(0, Math.round(tokens))
    if (value >= 1000) {
        return `${(value / 1000).toFixed(1)}`.replace(/\.0$/, "") + "K"
    }
    return String(value)
}

export function formatAge(timestamp: number): string {
    if (!timestamp || !Number.isFinite(timestamp)) return ""
    const delta = Date.now() - timestamp
    if (delta < 60_000) return "just now"
    const minutes = Math.floor(delta / 60_000)
    if (minutes < 60) return `${minutes}m ago`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours}h ago`
    return `${Math.floor(hours / 24)}d ago`
}

/** Remaining time until an ISO timestamp, "now" when past. */
export function formatUntil(iso: string): string {
    const delta = Date.parse(iso) - Date.now()
    if (!Number.isFinite(delta) || delta <= 0) return "now"
    const minutes = Math.ceil(delta / 60_000)
    if (minutes < 60) return `${minutes}m`
    const hours = Math.floor(minutes / 60)
    return `${hours}h ${minutes % 60}m`
}

/** "41m" / "1h 5m" for a remaining duration in ms (minutes rounded up, same as the plugin's text status). */
export function formatRemaining(ms: number): string {
    const m = Math.ceil(ms / 60_000)
    return m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${m}m`
}

/** Next idle compaction from the plugin's absolute `dueAt` against `now` (so it never goes stale between polls). */
export function idleCountdown(auto: AutoCompaction, now: number = Date.now()): string {
    if (auto.idle.dueAt === null) return `off (${auto.idle.off ?? "unknown"})`
    const left = auto.idle.dueAt - now
    return left <= 0 ? "due" : `in ${formatRemaining(left)}`
}

/** Context use vs the compaction threshold, from the plugin's snapshot. Context is as of `auto.at`. */
export function contextLine(auto: AutoCompaction): string {
    if (auto.mode !== "blackhole") return "handled by OpenCode (native mode)"
    if (!auto.owned) return `at ${auto.thresholdPct}%: off (backed off, native auto compaction owns it)`
    const u = auto.context
    if (!u) return `unknown, auto compaction at ${auto.thresholdPct}%`
    const pct = Math.round((u.measured / u.limit) * 100)
    const left = Math.max(0, (u.limit * auto.thresholdPct) / 100 - u.measured)
    const tail = (u.measured / u.limit) * 100 >= auto.thresholdPct ? "threshold reached" : `about ${formatTokens(left)} tokens left`
    return `${pct}% of window, auto compaction at ${auto.thresholdPct}% (${tail})`
}

/** Rows for the status card detail and the Activity tab; "unknown" when the plugin has not published a snapshot. */
export function autoCompactionRows(auto: AutoCompaction | null, now: number = Date.now()): MetricRow[] {
    if (!auto) return [{ label: "Auto compaction", value: "unknown (not published yet)" }]
    const age = formatAge(auto.at)
    const stale = auto.mode === "blackhole" && auto.owned && age && age !== "just now" ? ` (as of ${age})` : ""
    return [
        { label: "Auto compaction", value: `${contextLine(auto)}${stale}` },
        { label: "Next idle compaction", value: idleCountdown(auto, now) },
    ]
}

/** Short bit for the collapsed status card line. */
export function autoCompactionBrief(auto: AutoCompaction | null, now: number = Date.now()): string | null {
    if (!auto) return null
    const idle = auto.idle.dueAt === null ? "idle compaction off" : `idle compaction ${idleCountdown(auto, now)}`
    return auto.mode === "blackhole" && auto.owned && auto.context
        ? `context ${Math.round((auto.context.measured / auto.context.limit) * 100)}%/${auto.thresholdPct}%, ${idle}`
        : idle
}

/** "why it ran" label for a lastRuns reason. */
export function describeReason(reason: string): string {
    if (reason === "threshold") return "token threshold reached"
    if (reason === "triage") return "model triage said run"
    if (reason === "auto-reflect") return "auto-reflect (enough observations)"
    if (reason === "pool") return "pool above max size"
    if (reason.startsWith("signal:")) return `smart signal: ${reason.slice(7)}`
    return reason || "unknown"
}

export function shortId(id: string): string {
    return id ? id.slice(0, 7) : "?"
}

export type MetricRow = {
    label: string
    value: string
    tone?: "success"
}

export function renderMetrics(container: HTMLElement, rows: MetricRow[]): void {
    container.replaceChildren(
        ...rows.map((row) => {
            const item = el("div", "bh-metric")
            const value = el("span", "bh-metric-value", row.value)
            if (row.tone) value.dataset.tone = row.tone
            item.append(el("span", "bh-metric-label", row.label), value)
            return item
        }),
    )
    container.hidden = rows.length === 0
}

/**
 * "+N older" control under a limited list. `visible` may be Infinity (show all).
 * Compact (status card): one clickable "+N older" that expands everything.
 * Full page: "Show more" (+base) and "Show all". "Show fewer" once expanded.
 * Returns null when nothing is hidden and the list is not expanded.
 */
export function limitRow(opts: {
    total: number
    visible: number
    base: number
    compact?: boolean
    onChange: (next: number) => void
}): HTMLElement | null {
    const { total, visible, base, onChange } = opts
    const hidden = total - Math.min(visible, total)
    const expanded = visible > base && total > base
    if (hidden <= 0 && !expanded) return null
    const row = el("div", "bh-more bh-limit-row")
    const button = (label: string, next: number, title?: string): HTMLButtonElement => {
        const b = el("button", "bh-link", label)
        b.type = "button"
        if (title) b.title = title
        b.addEventListener("click", (event) => {
            event.stopPropagation()
            onChange(next)
        })
        return b
    }
    if (hidden > 0) {
        if (opts.compact) {
            row.append(button(`+${hidden} older`, Number.POSITIVE_INFINITY, "Show all"))
        } else {
            row.append(
                button(`Show more (+${Math.min(base, hidden)})`, visible + base),
                button(`Show all (${total})`, Number.POSITIVE_INFINITY),
            )
        }
    }
    if (expanded) row.append(button("Show fewer", base))
    return row
}
