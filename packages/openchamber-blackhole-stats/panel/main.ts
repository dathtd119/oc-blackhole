/**
 * Blackhole - OpenChamber extension UI.
 *
 * One bundle serves three surfaces (`ctx.surface`):
 *  - `panel`:  the sidebar tab: full app with a bottom nav bar (Memory | Activity | Settings).
 *  - `status`: the card in the chat's Work Status panel; click to expand, curate observations.
 *  - `page`:   full-screen page, same views with top tabs (secondary; opened from Extension pages).
 *
 * The page is a thin view. The extension's local service reads the oc-blackhole
 * memory files, owns config.json validation/writes, and returns the data.
 */

import { connectHost, HostRequestError } from "@openchamber/sdk"
import type { HostReadyContext, SessionSnapshot } from "@openchamber/sdk"
import { applyHostReady } from "@openchamber/sdk/ui"
import {
    COMPACT_MODE_DEFAULT,
    COMPACT_MODE_KEY,
    RECENT_LIMIT_DEFAULT,
    RECENT_LIMIT_KEY,
    normalizeCompactMode,
    normalizeRecentLimit,
} from "../service/config-schema"
import type { ConfigPayload } from "../service/config-schema"
import type { ModelsPayload } from "../service/models"
import type {
    AllTime,
    CooldownInfo,
    ObservationItem,
    ReflectionItem,
    SessionReport,
    StatsPayload,
} from "../service/stats"
import { FAST_POLL_MS, createCuration } from "./curation"
import { icon } from "./icons"
import { observationCard, reflectionCard, reflectionLinks, runCard } from "./memory-view"
import type { CardOptions } from "./memory-view"
import { createPage } from "./page"
import type { PageView } from "./page"
import { createSettings } from "./settings"
import type { SettingsView } from "./settings"
import { el, formatAge, formatTokens, formatUntil, limitRow, renderMetrics } from "./util"
import type { MetricRow } from "./util"

const POLL_MS = 4000
const PANEL_ID = "oc-blackhole"
/** Storage key: another surface asks the sidebar tab to switch tabs (consumed on the next poll/visibility). */
const OPEN_TAB_KEY = "ui.openTab"

const host = connectHost()
const rootElement = document.querySelector<HTMLElement>("#root")
if (!rootElement) {
    throw new Error("Missing #root")
}
const root = rootElement

type Notice = {
    tone: "info" | "success" | "warning" | "error"
    title: string
    body?: string
}

let mounted = false
let surface: "panel" | "status" | "page" = "panel"
let sessionId: string | null = null
let sessionTitle = ""
let payload: StatsPayload | null = null
let notice: Notice | null = null
let pollTimer: number | null = null
let fetchSeq = 0
let lastStatusHeight = -1
let config: ConfigPayload | null = null
let configError: string | null = null
/** UI-only preference, kept in the host's extension storage (shared by all surfaces). */
let recentLimit = RECENT_LIMIT_DEFAULT
/** UI-only preference (host.storage): dense rows. Applied as html[data-bh-density]. */
let compactMode = COMPACT_MODE_DEFAULT
/** Bumped when the user changes a display preference; a poll that started earlier must not overwrite it with a stale read. */
let prefEpoch = 0
/** Visible counts per list; reset to `recentLimit` whenever the preference changes. */
const cardVisible = { observations: RECENT_LIMIT_DEFAULT, reflections: RECENT_LIMIT_DEFAULT }
let viewSessionId: string | null = null
let pageView: PageView | null = null
let settingsView: SettingsView | null = null
let loading = false
let statusExpanded = false
const expandedCards = new Set<string>()
let heightObserver: ResizeObserver | null = null

let statusRefs: {
    head: HTMLButtonElement
    chevron: HTMLElement
    main: HTMLElement
    badge: HTMLElement
    sub: HTMLElement
    detail: HTMLElement
} | null = null

const curation = createCuration({
    getSessionId: () => (surface !== "status" ? (viewSessionId ?? sessionId) : sessionId),
    postOps: async (id, ops) => {
        await callService("POST", "/memory/ops", undefined, { sessionId: id, ops })
    },
    dismiss: async (file) => {
        await callService("POST", "/memory/ops/dismiss", undefined, { file })
    },
    rerender: () => render(),
    refresh: () => void refreshStats(),
    toast: (message, tone) => {
        void host.toast({ kind: tone, message }).catch(() => {})
    },
})

async function loadRecentLimit(): Promise<number> {
    return normalizeRecentLimit(await host.storage.get(RECENT_LIMIT_KEY))
}

async function loadCompactMode(): Promise<boolean> {
    return normalizeCompactMode(await host.storage.get(COMPACT_MODE_KEY))
}

function applyCompactMode(next: boolean): void {
    compactMode = next
    document.documentElement.dataset.bhDensity = next ? "compact" : "comfortable"
}

async function setCompactMode(next: boolean): Promise<void> {
    prefEpoch++
    await host.storage.set(COMPACT_MODE_KEY, next)
    prefEpoch++
    applyCompactMode(next)
    render()
}

function applyRecentLimit(next: number): void {
    recentLimit = next
    cardVisible.observations = cardVisible.reflections = next
}

/** Where to find Settings: the SDK cannot open a page from a frame, so say how. */
function settingsEntry(): HTMLElement {
    const box = el("div", "bh-settings-entry")
    box.append(
        el("strong", undefined, "Settings"),
        el("span", undefined, " live in the Blackhole sidebar tab (bottom nav -> Settings)."),
    )
    return box
}

// ---------------------------------------------------------------- dom helpers

function section(title: string, ...content: HTMLElement[]): { node: HTMLElement; meta: HTMLElement } {
    const node = el("section", "bh-section")
    const header = el("div", "bh-section-header")
    const meta = el("span", "bh-section-meta", "")
    header.append(el("span", undefined, title), meta)
    node.append(header, ...content)
    return { node, meta }
}

// -------------------------------------------------------------------- mounting

function mountStatus(): void {
    const status = el("div", "bh bh-status")
    const head = el("button", "bh-status-head")
    head.type = "button"
    head.setAttribute("aria-expanded", "false")
    head.title = "Show what Blackhole remembers"
    const main = el("div", "bh-status-main")
    const badge = el("span", "bh-status-badge")
    badge.hidden = true
    const lead = el("span", "bh-status-lead", "Blackhole")
    const chevron = el("span", "bh-status-chevron")
    chevron.append(icon("chevron", 12))
    main.append(lead, badge, chevron)
    const sub = el("div", "bh-status-sub", "")
    head.append(main, sub)
    const detail = el("div", "bh-status-detail")
    detail.hidden = true
    head.addEventListener("click", () => {
        statusExpanded = !statusExpanded
        render()
        if (statusExpanded) void refreshStats()
    })
    const settingsRow = el("div", "bh-status-settings")
    const settingsButton = el("button", "bh-mini")
    settingsButton.append(icon("settings", 12), el("span", undefined, " Settings"))
    settingsButton.setAttribute("aria-label", "Open Blackhole Settings")
    settingsButton.type = "button"
    settingsButton.title = "Open the Blackhole sidebar tab on Settings"
    const settingsHint = settingsEntry()
    settingsButton.addEventListener("click", () => {
        void openSettingsTab()
    })
    settingsRow.append(settingsButton, settingsHint)
    status.append(head, settingsRow, detail)
    root.replaceChildren(status)
    statusRefs = { head, chevron, main: lead, badge, sub, detail }
    heightObserver?.disconnect()
    heightObserver = new ResizeObserver(() => syncStatusHeight())
    heightObserver.observe(status)
}

/** Ask the sidebar tab to show Settings (shared extension storage), then bring it on screen. */
async function openSettingsTab(): Promise<void> {
    try {
        await host.storage.set(OPEN_TAB_KEY, "settings")
        await host.openSurface(`plugin:${PANEL_ID}`)
    } catch (error) {
        void host
            .toast({
                kind: "error",
                message: `Could not open the Blackhole tab${error instanceof Error ? `: ${error.message}` : ""}`,
            })
            .catch(() => {})
    }
}

async function consumeOpenTab(): Promise<void> {
    if (surface === "status" || !pageView) return
    const wanted = await host.storage.get(OPEN_TAB_KEY)
    if (wanted === "settings" || wanted === "memory" || wanted === "activity") {
        await host.storage.delete(OPEN_TAB_KEY)
        pageView.selectTab(wanted)
    }
}

function mountPage(): void {
    const settings = createSettings({
        save: (set, unset) => postConfig("/config", { set, unset }),
        reset: (keys) => postConfig("/config/reset", keys ? { keys } : {}),
        onSaved: (next) => {
            config = next
        },
        retry: () => void refreshStats(),
        setCompactMode,
        loadModels,
        setRecentLimit: async (value) => {
            await host.storage.set(RECENT_LIMIT_KEY, value)
            applyRecentLimit(value)
            render()
        },
        toast: (message, tone) => {
            void host.toast({ kind: tone, message }).catch(() => {})
        },
    })
    settingsView = settings
    pageView = createPage({
        settings,
        curation,
        onSelectSession: (id) => {
            viewSessionId = id && id !== sessionId ? id : null
            void refreshStats()
        },
        onRefresh: () => void refreshStats(),
        onToggleCompact: (next) => {
            void setCompactMode(next).catch(() => {
                void host.toast({ kind: "error", message: "Could not save the compact mode preference" }).catch(() => {})
            })
        },
        variant: surface === "panel" ? "rail" : "page",
    })
    root.replaceChildren(pageView.node)
}

// -------------------------------------------------------------------- fetching

async function callService(
    method: "GET" | "POST",
    path: string,
    query?: Record<string, string>,
    body?: unknown,
): Promise<unknown> {
    const result = await host.serviceRequest({
        method,
        path,
        ...(query ? { query } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    let parsed: unknown = null
    try {
        parsed = JSON.parse(result.body)
    } catch {
        // non-JSON body; fall through to the status check
    }
    if (result.status !== 200) {
        const message =
            parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string"
                ? parsed.error
                : `service responded with HTTP ${result.status}`
        throw new Error(message)
    }
    return parsed
}

let modelsCache: { at: number; payload: ModelsPayload } | null = null
const MODELS_TTL_MS = 30_000

/** Catalog for the model picker. Never rejects: an old service (no /models) or a failure is "not available". */
async function loadModels(force = false): Promise<ModelsPayload> {
    if (!force && modelsCache && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache.payload
    let payload: ModelsPayload
    try {
        payload = (await callService("GET", "/models")) as ModelsPayload
        if (!payload || typeof payload !== "object" || !Array.isArray(payload.providers)) throw new Error("unexpected response")
    } catch (error) {
        payload = {
            available: false,
            updatedAt: null,
            providers: [],
            reason: error instanceof Error ? error.message : "model list unavailable",
        }
    }
    modelsCache = { at: Date.now(), payload }
    return payload
}

async function postConfig(path: string, body: unknown): Promise<ConfigPayload> {
    return (await callService("POST", path, undefined, body)) as ConfigPayload
}

async function refreshStats(): Promise<void> {
    const seq = ++fetchSeq
    const epoch = prefEpoch
    loading = true
    renderPage()
    const startedAt = Date.now()
    try {
        const query: Record<string, string> = {}
        const target = surface !== "status" ? (viewSessionId ?? sessionId) : sessionId
        if (target) query.session = target
        const wantDetail = surface !== "status" || statusExpanded
        if (wantDetail) query.detail = "1"
        // /config and the preference are independent of /stats: a failure there must not hide the Settings tab.
        const [stats, cfg, pref, compactPref] = await Promise.allSettled([
            callService("GET", "/stats", query),
            surface !== "status" ? callService("GET", "/config") : Promise.resolve(null),
            loadRecentLimit(),
            loadCompactMode(),
        ])
        void consumeOpenTab().catch(() => {})
        if (seq !== fetchSeq) return
        if (pref.status === "fulfilled" && pref.value !== recentLimit) applyRecentLimit(pref.value)
        if (epoch === prefEpoch && compactPref.status === "fulfilled" && compactPref.value !== compactMode) applyCompactMode(compactPref.value)
        if (cfg.status === "fulfilled") {
            if (cfg.value) config = cfg.value as ConfigPayload
            configError = null
        } else {
            const failure = describeError(cfg.reason)
            configError = failure.body ?? failure.title
        }
        if (stats.status === "rejected") throw stats.reason
        payload = stats.value as StatsPayload
        curation.noteStats(payload, startedAt)
        notice = null
    } catch (error) {
        if (seq !== fetchSeq) return
        notice = describeError(error)
        const queried = surface !== "status" ? (viewSessionId ?? sessionId) : sessionId
        notice = { ...notice, body: `${notice.body ? `${notice.body} ` : ""}(session ${queried ?? "none"}; showing last good data)` }
    } finally {
        if (seq === fetchSeq) {
            loading = false
            // don't rebuild the card under a user who is typing in an edit form
            if (!(surface === "status" && curation.isEditingFocused())) render()
        }
    }
}

function describeError(error: unknown): Notice {
    if (error instanceof HostRequestError) {
        switch (error.code) {
            case "NO_SERVICE":
                return {
                    tone: "warning",
                    title: "Local service not approved",
                    body: "Open Settings -> Extensions, select Blackhole, and allow its local service. Then retry.",
                }
            case "DISABLED":
                return {
                    tone: "info",
                    title: "Blackhole is paused",
                    body: "Enable the extension in Settings -> Extensions.",
                }
            case "SERVICE_FAILED":
            case "HOST_TIMEOUT":
                return {
                    tone: "error",
                    title: "Stats service is not responding",
                    body: "Retry, or restart OpenChamber if it keeps failing.",
                }
            default:
                return { tone: "error", title: "Could not load Blackhole state", body: error.message }
        }
    }
    return {
        tone: "error",
        title: "Could not load Blackhole state",
        body: error instanceof Error ? error.message : String(error),
    }
}

function startPolling(): void {
    if (pollTimer !== null) return
    pollTimer = window.setInterval(() => {
        if (document.visibilityState === "visible") void refreshStats()
    }, POLL_MS)
    // ops waiting for the plugin: poll fast until the inbox drains (or the ack timeout passes)
    window.setInterval(() => {
        if (curation.awaiting() && document.visibilityState === "visible") void refreshStats()
    }, FAST_POLL_MS)
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") void refreshStats()
    })
}

function applySession(session: SessionSnapshot | null): void {
    const nextId = session?.id ?? null
    const nextTitle = session?.title ?? ""
    const changed = nextId !== sessionId || nextTitle !== sessionTitle
    sessionId = nextId
    sessionTitle = nextTitle
    if (changed) void refreshStats()
}

// -------------------------------------------------------------------- render

function renderPage(): void {
    pageView?.update({
        stats: payload,
        config,
        hostSessionId: sessionId,
        viewSessionId,
        loading,
        configError,
        recentLimit,
        compactMode,
        error: notice ? { title: notice.title, ...(notice.body ? { body: notice.body } : {}) } : null,
    })
}

function render(): void {
    if (surface === "status") {
        renderStatus()
        return
    }
    renderPage()
}

function renderStatus(): void {
    if (!statusRefs) return
    const session = payload?.session ?? null
    statusRefs.sub.classList.remove("bh-status-error")
    statusRefs.badge.hidden = true

    if (notice && !session) {
        statusRefs.sub.textContent = `${notice.title}${notice.body ? `: ${notice.body}` : ""}`
        statusRefs.sub.classList.add("bh-status-error")
    } else if (payload?.rootMissing) {
        statusRefs.sub.textContent = "Blackhole data folder not found"
        statusRefs.sub.classList.add("bh-status-error")
    } else if (session) {
        statusRefs.main.textContent = `${session.observationCount} obs | ${session.reflectionCount} refl`
        statusRefs.badge.hidden = false
        statusRefs.badge.textContent = memoryLabel(session)
        const bits: string[] = []
        bits.push(
            session.lastFreedTokens !== null
                ? `last freed ~${formatTokens(session.lastFreedTokens)}`
                : "nothing freed yet",
        )
        if (session.injected) bits.push("injected")
        const failure = session.lastCompactionFailure
        if (failure && failure.at >= (session.lastCompactionAt ?? 0)) bits.push(`compaction failed: ${failure.error}`)
        else if (session.lastCompactionAt) bits.push(`compacted ${formatAge(session.lastCompactionAt)}`)
        if (notice) bits.push(`refresh failed: ${notice.body ?? notice.title}`)
        statusRefs.sub.textContent = bits.join(" | ")
        if (notice || (failure && failure.at >= (session.lastCompactionAt ?? 0))) statusRefs.sub.classList.add("bh-status-error")
    } else {
        statusRefs.main.textContent = "Blackhole"
        statusRefs.sub.textContent = sessionId ? `No memory for session ${sessionId} yet` : "No session open"
    }
    statusRefs.head.setAttribute("aria-expanded", String(statusExpanded))
    statusRefs.chevron.classList.toggle("is-open", statusExpanded)
    statusRefs.detail.hidden = !statusExpanded
    if (statusExpanded) renderStatusDetail(statusRefs.detail, session)
    syncStatusHeight()
}

function renderStatusDetail(container: HTMLElement, session: SessionReport | null): void {
    if (!session) {
        container.replaceChildren(el("div", "bh-hint", notice ? notice.title : "Nothing to show yet."))
        return
    }
    const items = session.items
    const nodes: HTMLElement[] = []

    const stateRows: MetricRow[] = [
        { label: "Archived", value: String(session.archivedCount) },
        { label: "Injected", value: session.injected ? "yes" : "no" },
        {
            label: "Last freed",
            value: session.lastFreedTokens !== null ? `~${formatTokens(session.lastFreedTokens)}` : "unknown",
        },
    ]
    for (const cursor of session.cursors) {
        stateRows.push({ label: `Cursor: ${cursor.stage}`, value: `seq ${cursor.seq} | ${cursor.state}` })
    }
    const metrics = el("div", "bh-metrics")
    renderMetrics(metrics, stateRows)
    nodes.push(detailSection("State", metrics))

    const runs = el("div", "bh-list")
    const shown = session.lastRuns.slice(0, 3)
    runs.replaceChildren(
        ...(shown.length > 0
            ? shown.map(runCard)
            : [el("div", "bh-hint", "Why it last ran: no run history yet.")]),
    )
    nodes.push(detailSection("Why it last ran", runs))

    const opts: CardOptions = {
        expanded: expandedCards,
        onToggle: (id: string) => {
            if (expandedCards.has(id)) expandedCards.delete(id)
            else expandedCards.add(id)
            render()
        },
        curate: curation.options(true),
    }
    if (items) {
        const obsById = new Map(items.observations.map((o) => [o.id, o]))
        const links = reflectionLinks(items.reflections)
        const refl = el("div", "bh-list")
        const reflLimit = limitRow({
            total: items.reflections.length,
            visible: cardVisible.reflections,
            base: recentLimit,
            compact: true,
            onChange: (next) => {
                cardVisible.reflections = next
                render()
            },
        })
        refl.replaceChildren(
            ...(items.reflections.length > 0
                ? items.reflections.slice(0, cardVisible.reflections).map((r) => reflectionCard(r, obsById, opts))
                : [el("div", "bh-hint", "No reflections yet.")]),
            ...(reflLimit ? [reflLimit] : []),
        )
        nodes.push(detailSection(`Reflections (${session.reflectionCount})`, refl))
        const obs = el("div", "bh-list")
        const sortedObs = [...items.observations].sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true))
        const placeholders = curation.addPlaceholders()
        const obsLimit = limitRow({
            total: sortedObs.length,
            visible: cardVisible.observations,
            base: recentLimit,
            compact: true,
            onChange: (next) => {
                cardVisible.observations = next
                render()
            },
        })
        obs.replaceChildren(
            ...placeholders,
            ...(sortedObs.length > 0
                ? sortedObs.slice(0, cardVisible.observations).map((o) => observationCard(o, links, opts))
                : placeholders.length > 0
                  ? []
                  : [el("div", "bh-hint", "No observations yet.")]),
            ...(obsLimit ? [obsLimit] : []),
        )
        const notLoaded = session.observationCount - sortedObs.length
        if (notLoaded > 0 && cardVisible.observations >= sortedObs.length) {
            obs.append(el("div", "bh-more", `+${notLoaded} not loaded - open the Blackhole page (sidebar -> Extension pages)`))
        }
        const banners = curation.banners(payload)
        nodes.push(detailSection(`Observations (${session.observationCount})`, obs))
        if (banners) nodes.unshift(banners)
    } else {
        nodes.push(el("div", "bh-hint", "Loading memory..."))
    }
    container.replaceChildren(...nodes)
}

function detailSection(title: string, content: HTMLElement): HTMLElement {
    return section(title, content).node
}

function memoryLabel(session: SessionReport): string {
    if (session.memory === true) return "memory on"
    if (session.memory === false) return "memory off"
    return "memory default"
}

function syncStatusHeight(): void {
    if (surface !== "status") return
    const node = root.firstElementChild
    if (!(node instanceof HTMLElement)) return
    const height = Math.ceil(node.scrollHeight)
    if (height <= 0 || height === lastStatusHeight) return
    lastStatusHeight = height
    void host.setHeight(height).catch(() => {})
}

// -------------------------------------------------------------------- rows

// -------------------------------------------------------------------- wiring

host.onReady((ctx: HostReadyContext) => {
    applyHostReady(ctx, document.documentElement)
    applyCompactMode(compactMode)
    void loadCompactMode().then((stored) => {
        if (stored !== compactMode) {
            applyCompactMode(stored)
            render()
        }
    }).catch(() => {})
    surface = ctx.surface === "status" ? "status" : ctx.surface === "page" ? "page" : "panel"
    if (!mounted) {
        mounted = true
        if (surface === "status") mountStatus()
        else mountPage()
        startPolling()
    }
    applySession(ctx.session)
    render()
})

host.onSession((session) => {
    applySession(session)
})

host.onSessionLifecycle(() => {
    void refreshStats()
})
