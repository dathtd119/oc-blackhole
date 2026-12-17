/**
 * Full-screen page (`ctx.surface === "page"`): Memory | Activity | Settings.
 * Static controls are built once; only list containers are re-rendered on each
 * poll so filters, focus and expanded cards survive refreshes.
 */

import { mountButton, mountTabs } from "@openchamber/sdk/ui"
import type { ButtonHandle } from "@openchamber/sdk/ui"
import type { ConfigPayload } from "../service/config-schema"
import type { ObservationItem, SessionReport, StatsPayload } from "../service/stats"
import type { Curation } from "./curation"
import { addButtonIcon, icon } from "./icons"
import { observationCard, priorityLegend, reflectionCard, reflectionLinks, runCard, triageLabel } from "./memory-view"
import type { CardOptions } from "./memory-view"
import type { SettingsView } from "./settings"
import { autoCompactionRows, describeReason, el, formatAge, formatTokens, formatUntil, limitRow, renderMetrics, shortId } from "./util"
import type { MetricRow } from "./util"

export interface PageState {
    stats: StatsPayload | null
    config: ConfigPayload | null
    hostSessionId: string | null
    viewSessionId: string | null
    loading: boolean
    error: { title: string; body?: string } | null
    /** /config failed (stats may still be fine). */
    configError: string | null
    /** UI-only preference: how many items lists show before "Show more". */
    recentLimit: number
    /** UI-only preference: dense rows (OFF = roomier layout). */
    compactMode: boolean
}

export interface PageDeps {
    settings: SettingsView
    curation: Curation
    onSelectSession: (id: string | null) => void
    onRefresh: () => void
    onToggleCompact: (next: boolean) => void
    /** `rail` (sidebar tab): bottom nav bar, no page width cap. `page` (default): top tabs. */
    variant?: "page" | "rail"
}

export type TabId = "memory" | "activity" | "settings"

const MODEL_STAGES: readonly { key: string; stage: string }[] = [
    { key: "observerModels", stage: "observer" },
    { key: "reflectorModels", stage: "reflector" },
    { key: "dropperModels", stage: "dropper" },
    { key: "smartTriageDecisionModels", stage: "triage decision" },
    { key: "smartTriageModels", stage: "triage chat" },
    { key: "strongModels", stage: "strong tier" },
]

function section(title: string, ...content: HTMLElement[]): { node: HTMLElement; meta: HTMLElement } {
    const node = el("section", "bh-section")
    const header = el("div", "bh-section-header")
    const meta = el("span", "bh-section-meta", "")
    header.append(el("span", undefined, title), meta)
    node.append(header, ...content)
    return { node, meta }
}

function collapsible(title: string, open: boolean, content: HTMLElement): { node: HTMLElement; meta: HTMLElement } {
    const node = el("details", "bh-collapse")
    node.open = open
    const summary = el("summary", "bh-section-header")
    const meta = el("span", "bh-section-meta", "")
    summary.append(el("span", undefined, title), meta)
    node.append(summary, content)
    return { node, meta }
}

export interface PageView {
    node: HTMLElement
    update: (state: PageState) => void
    selectTab: (id: TabId) => void
}

export function createPage(deps: PageDeps): PageView {
    const rail = deps.variant === "rail"
    const page = el("div", rail ? "bh bh-page bh-rail" : "bh bh-page")
    const header = el("div", "bh-header")
    const heading = el("div", "bh-heading")
    const subtitle = el("div", "bh-subtitle", "")
    heading.append(el("div", "bh-title", "Blackhole"), subtitle)
    const tabsHost = el("div", "bh-tabs")
    const actions = el("div", "bh-actions")
    if (!rail) {
        const settingsHost = el("span")
        mountButton(settingsHost, {
            label: "Settings",
            variant: "outline",
            size: "xs",
            onClick: () => selectTab("settings"),
        })
        addButtonIcon(settingsHost, "settings", 13)
        actions.append(settingsHost)
    }
    const compactToggle = el("button", "bh-mini bh-compact-toggle")
    compactToggle.append(icon("rows", 14))
    compactToggle.type = "button"
    compactToggle.addEventListener("click", () => deps.onToggleCompact(compactToggle.getAttribute("aria-pressed") !== "true"))
    const actionsHost = actions
    actionsHost.append(compactToggle)
    const refresh: ButtonHandle = mountButton(actions, {
        label: "Refresh",
        variant: "ghost",
        size: "xs",
        onClick: () => deps.onRefresh(),
    })
    header.append(heading, actions)
    const statsStrip = el("div", "bh-stats")
    const noticeEl = el("div", "bh-notice")
    const body = el("div", "bh-body")
    if (rail) page.append(header, statsStrip, noticeEl, body, tabsHost)
    else page.append(header, tabsHost, statsStrip, noticeEl, body)

    let active: TabId = "memory"
    let state: PageState = {
        stats: null,
        config: null,
        hostSessionId: null,
        viewSessionId: null,
        loading: false,
        error: null,
        configError: null,
        recentLimit: 10,
        compactMode: false,
    }
    const expanded = new Set<string>()
    const visible = { reflections: 10, observations: 10, archived: 10 }
    let appliedLimit = 10
    let kind = "all"
    let priority = "all"
    let search = ""
    let linkFilter: string | null = null

    // ------------------------------------------------------------ memory pane
    const memoryPane = el("div", "bh-pane")
    const toolbar = el("div", "bh-toolbar")
    const sessionSelect = el("select", "bh-input bh-session-select")
    sessionSelect.title = "Session"
    sessionSelect.addEventListener("change", () => deps.onSelectSession(sessionSelect.value || null))
    const prioritySelect = el("select", "bh-input")
    for (const value of ["all", "high", "medium", "low"]) {
        const option = el("option", undefined, value === "all" ? "all priorities" : value)
        option.value = value
        prioritySelect.append(option)
    }
    prioritySelect.addEventListener("change", () => {
        priority = prioritySelect.value
        renderMemory()
    })
    const searchInput = el("input", "bh-input bh-search")
    searchInput.type = "search"
    searchInput.placeholder = "Search text or id..."
    searchInput.addEventListener("input", () => {
        search = searchInput.value.trim().toLowerCase()
        renderMemory()
    })
    const kindSelect = el("select", "bh-input")
    for (const [value, label] of [["all", "all items"], ["pinned", "pinned"], ["manual", "manual"]] as const) {
        const option = el("option", undefined, label)
        option.value = value
        kindSelect.append(option)
    }
    kindSelect.addEventListener("change", () => {
        kind = kindSelect.value
        renderMemory()
    })
    toolbar.append(sessionSelect, prioritySelect, kindSelect, searchInput)

    // Add observation form (curation): the plugin applies it from the inbox.
    const addForm = el("div", "bh-add-form")
    const addText = el("textarea", "bh-input bh-textarea")
    addText.placeholder = "Add an observation for this session (1-2000 characters)..."
    addText.maxLength = 2000
    addText.rows = 2
    const addPriority = el("select", "bh-input")
    for (const value of ["medium", "high", "low"]) {
        const option = el("option", undefined, value)
        option.value = value
        addPriority.append(option)
    }
    addPriority.title = "Priority"
    const pinLabel = el("label", "bh-check")
    const addPin = el("input")
    addPin.type = "checkbox"
    pinLabel.append(addPin, el("span", undefined, "pin"))
    const addButton = el("button", "bh-mini bh-act", "Add observation")
    addButton.type = "button"
    const addCount = el("span", "bh-item-sub", "0 / 2000")
    const syncAdd = (): void => {
        const length = addText.value.trim().length
        addCount.textContent = `${addText.value.length} / 2000`
        addButton.disabled = length < 1 || length > 2000 || !targetSessionId()
    }
    addText.addEventListener("input", syncAdd)
    addButton.addEventListener("click", () => {
        const text = addText.value.trim()
        if (!text) return
        deps.curation.send({
            op: "add",
            text,
            priority: addPriority.value as "high" | "medium" | "low",
            pinned: addPin.checked,
        })
        addText.value = ""
        addPin.checked = false
        syncAdd()
    })
    const addRow = el("div", "bh-actions-row")
    addRow.append(addPriority, pinLabel, addButton, addCount)
    addForm.append(addText, addRow)
    const addCollapse = collapsible("Add observation", false, addForm)
    addCollapse.node.querySelector("summary")?.prepend(icon("plus", 12))
    addCollapse.node.classList.add("bh-add-collapse")
    const curationBanners = el("div", "bh-curation-slot")

    function targetSessionId(): string | null {
        return state.viewSessionId ?? state.hostSessionId
    }

    const memoryHint = el("div", "bh-hint")
    const linkBar = el("div", "bh-linkbar")
    const reflectionsList = el("div", "bh-list")
    const observationsList = el("div", "bh-list")
    const archivedList = el("div", "bh-list")
    const reflectionsSection = collapsible("Reflections", true, reflectionsList)
    const observationsSection = collapsible("Observations", true, observationsList)
    const archivedSection = collapsible("Archived", false, archivedList)
    memoryPane.append(
        toolbar,
        addCollapse.node,
        curationBanners,
        priorityLegend(),
        memoryHint,
        linkBar,
        reflectionsSection.node,
        observationsSection.node,
        archivedSection.node,
    )

    const cardOptions: CardOptions = {
        get curate() {
            return deps.curation.options(false)
        },
        expanded,
        onToggle: (id) => {
            if (expanded.has(id)) expanded.delete(id)
            else expanded.add(id)
            renderMemory()
        },
        onLinkFilter: (reflectionId) => {
            linkFilter = linkFilter === reflectionId ? null : reflectionId
            renderMemory()
        },
    }

    // ----------------------------------------------------------- activity pane
    const activityPane = el("div", "bh-pane")
    const activityHint = el("div", "bh-hint")
    const cursorsEl = el("div", "bh-list")
    const cooldownsEl = el("div", "bh-list")
    const runsEl = el("div", "bh-list")
    const modelsEl = el("div", "bh-metrics")
    const stateMetrics = el("div", "bh-metrics")
    const allTimeMetrics = el("div", "bh-metrics")
    activityPane.append(
        activityHint,
        section("Session state", stateMetrics).node,
        section("Why it last ran", runsEl).node,
        section("Cursors", cursorsEl).node,
        section("Cooldowns", cooldownsEl).node,
        section("Models in use", modelsEl).node,
        section("All sessions", allTimeMetrics).node,
    )

    // ----------------------------------------------------------- settings pane
    const settingsPane = el("div", "bh-pane")
    settingsPane.append(deps.settings.node)

    const panes: Record<TabId, HTMLElement> = { memory: memoryPane, activity: activityPane, settings: settingsPane }
    const tabs = rail ? mountNav(tabsHost) : mountTopTabs()

    function mountTopTabs(): { update: (next: { activeId: TabId }) => void } {
        return mountTabs(tabsHost, {
            items: [
                { id: "memory", label: "Memory" },
                { id: "activity", label: "Activity" },
                { id: "settings", label: "Settings" },
            ],
            activeId: active,
            onChange: (id) => {
                active = id as TabId
                showPane()
            },
        })
    }

    /** Bottom nav bar of the rail panel: icon over short label, one button per tab. */
    function mountNav(host: HTMLElement): { update: (next: { activeId: TabId }) => void } {
        const nav = el("nav", "bh-nav")
        nav.setAttribute("role", "tablist")
        nav.setAttribute("aria-label", "Blackhole")
        const buttons = new Map<TabId, HTMLButtonElement>()
        for (const [id, label] of [["memory", "Memory"], ["activity", "Activity"], ["settings", "Settings"]] as const) {
            const button = el("button", "bh-nav-btn")
            button.type = "button"
            button.setAttribute("role", "tab")
            button.title = label
            button.append(icon(id, 18), el("span", "bh-nav-label", label))
            button.addEventListener("click", () => selectTab(id))
            buttons.set(id, button)
            nav.append(button)
        }
        host.append(nav)
        return {
            update: ({ activeId }) => {
                for (const [id, button] of buttons) {
                    const on = id === activeId
                    button.classList.toggle("is-active", on)
                    button.setAttribute("aria-selected", String(on))
                    if (on) button.setAttribute("aria-current", "page")
                    else button.removeAttribute("aria-current")
                }
            },
        }
    }

    function selectTab(id: TabId): void {
        active = id
        showPane()
    }

    function showPane(): void {
        body.replaceChildren(panes[active])
        tabs.update({ activeId: active })
        if (active === "memory") renderMemory()
        else if (active === "activity") renderActivity()
    }

    // ----------------------------------------------------------------- render
    function viewSession(): SessionReport | null {
        return state.stats?.session ?? null
    }

    function renderSessionSelect(): void {
        const list = state.stats?.allTime.sessionList ?? []
        const wanted = state.viewSessionId ?? state.hostSessionId ?? ""
        const options: { id: string; label: string }[] = []
        const seen = new Set<string>()
        if (state.hostSessionId) {
            seen.add(state.hostSessionId)
            const entry = list.find((s) => s.id === state.hostSessionId)
            options.push({
                id: state.hostSessionId,
                label: `Current chat | ${entry ? `${entry.observations}o ${entry.reflections}r` : "no memory yet"}`,
            })
        }
        for (const entry of list) {
            if (seen.has(entry.id)) continue
            seen.add(entry.id)
            options.push({
                id: entry.id,
                label: `...${entry.id.slice(-8)} | ${entry.observations}o ${entry.reflections}r | ${formatAge(entry.updatedAt) || "?"}`,
            })
        }
        if (wanted && !seen.has(wanted)) options.push({ id: wanted, label: `...${wanted.slice(-8)}` })
        if (options.length === 0) options.push({ id: "", label: "No sessions" })
        const signature = JSON.stringify(options)
        if (sessionSelect.dataset.signature !== signature) {
            sessionSelect.dataset.signature = signature
            sessionSelect.replaceChildren(
                ...options.map((o) => {
                    const option = el("option", undefined, o.label)
                    option.value = o.id
                    return option
                }),
            )
        }
        if (sessionSelect.value !== wanted) sessionSelect.value = wanted
    }

    function matches(text: string, id: string): boolean {
        if (!search) return true
        return text.toLowerCase().includes(search) || id.toLowerCase().startsWith(search)
    }

    function renderMemory(): void {
        renderSessionSelect()
        syncAdd()
        const banners = deps.curation.banners(state.stats)
        curationBanners.replaceChildren(...(banners ? [banners] : []))
        if (appliedLimit !== state.recentLimit) {
            appliedLimit = state.recentLimit
            visible.reflections = visible.observations = visible.archived = appliedLimit
        }
        const stats = state.stats
        const session = viewSession()
        const items = session?.items
        let hint: string | null = null
        if (!stats) hint = "Loading Blackhole state..."
        else if (stats.rootMissing) hint = `Blackhole data folder not found: ${stats.root}`
        else if (!session) hint = "No memory for this session yet. It appears after the observer first runs."
        memoryHint.hidden = hint === null
        memoryHint.textContent = hint ?? ""

        if (!session || !items) {
            for (const list of [reflectionsList, observationsList, archivedList]) list.replaceChildren()
            linkBar.replaceChildren()
            reflectionsSection.meta.textContent = observationsSection.meta.textContent = archivedSection.meta.textContent = ""
            return
        }

        const obsById = new Map<string, ObservationItem>()
        for (const o of items.observations) obsById.set(o.id, o)
        for (const o of items.archived) if (!obsById.has(o.id)) obsById.set(o.id, o)
        const links = reflectionLinks(items.reflections)
        const linked = linkFilter ? items.reflections.find((r) => r.id === linkFilter) : undefined
        if (linkFilter && !linked) linkFilter = null

        linkBar.replaceChildren()
        if (linked) {
            const chip = el("button", "bh-chip is-active")
            chip.append(el("span", undefined, `Linked to reflection ${shortId(linked.id)} `), icon("close", 11))
            chip.setAttribute("aria-label", `Clear link filter: reflection ${shortId(linked.id)}`)
            chip.type = "button"
            chip.addEventListener("click", () => {
                linkFilter = null
                renderMemory()
            })
            linkBar.append(chip)
        }
        linkBar.hidden = !linked

        const priorityOk = (o: ObservationItem): boolean =>
            (priority === "all" || o.priority === priority) &&
            (kind === "all" || (kind === "pinned" ? o.pinned === true : o.source === "manual"))
        const linkOk = (o: ObservationItem): boolean => !linked || linked.sourceIds.includes(o.id)

        const reflections = items.reflections.filter(
            (r) => (!linked || r.id === linked.id) && matches(r.text, r.id),
        )
        // pinned first (the service already sorts this way; old services do not), then newest
        const observations = items.observations
            .filter((o) => priorityOk(o) && linkOk(o) && matches(o.text, o.id))
            .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true))
        const archived = items.archived.filter((o) => priorityOk(o) && linkOk(o) && matches(o.text, o.id))

        const empty = (text: string): HTMLElement => el("div", "bh-hint", text)
        const more = (shown: number, total: number): HTMLElement[] =>
            total > shown ? [el("div", "bh-more", `+${total - shown} older not loaded (newest ${shown} shown)`)] : []

        const limited = <T,>(list: T[], key: keyof typeof visible): T[] => list.slice(0, visible[key])
        const limitControl = (key: keyof typeof visible, total: number): HTMLElement[] => {
            const row = limitRow({
                total,
                visible: visible[key],
                base: appliedLimit,
                onChange: (next) => {
                    visible[key] = next
                    renderMemory()
                },
            })
            return row ? [row] : []
        }

        reflectionsList.replaceChildren(
            ...(reflections.length > 0
                ? limited(reflections, "reflections").map((r) => reflectionCard(r, obsById, cardOptions))
                : [empty(items.reflections.length === 0 ? "No reflections yet." : "No reflections match the filters.")]),
            ...limitControl("reflections", reflections.length),
            ...more(items.reflections.length, session.reflectionCount),
        )
        const placeholders = deps.curation.addPlaceholders()
        observationsList.replaceChildren(
            ...placeholders,
            ...(observations.length > 0
                ? limited(observations, "observations").map((o) => observationCard(o, links, cardOptions))
                : placeholders.length > 0
                  ? []
                  : [empty(items.observations.length === 0 ? "No observations yet." : "No observations match the filters.")]),
            ...limitControl("observations", observations.length),
            ...more(items.observations.length, session.observationCount),
        )
        archivedList.replaceChildren(
            ...(archived.length > 0
                ? limited(archived, "archived").map((o) => observationCard(o, links, cardOptions, true))
                : [empty(items.archived.length === 0 ? "Nothing archived." : "No archived observations match the filters.")]),
            ...limitControl("archived", archived.length),
            ...more(items.archived.length, session.archivedCount),
        )
        reflectionsSection.meta.textContent = `${reflections.length} / ${session.reflectionCount}`
        observationsSection.meta.textContent = `${observations.length} / ${session.observationCount}`
        archivedSection.meta.textContent = `${archived.length} / ${session.archivedCount}`
    }

    function chainFor(config: ConfigPayload, key: string): string[] {
        const own = config.effective[key]
        if (Array.isArray(own) && own.length > 0) return own
        if (key !== "strongModels" && key !== "smartTriageModels" && key !== "smartTriageDecisionModels") {
            const shared = config.effective.models
            if (Array.isArray(shared) && shared.length > 0) return shared
        }
        return []
    }

    function renderActivity(): void {
        const stats = state.stats
        const session = viewSession()
        const config = state.config
        let hint: string | null = null
        if (!stats) hint = "Loading Blackhole state..."
        else if (stats.rootMissing) hint = `Blackhole data folder not found: ${stats.root}`
        else if (!session) hint = "No state for this session yet; cooldowns and models below are global."
        activityHint.hidden = hint === null
        activityHint.textContent = hint ?? ""

        const rows: MetricRow[] = []
        if (session) {
            if (session.memory !== null) rows.push({ label: "Memory", value: `${session.memory ? "on" : "off"} (session override)` })
            rows.push(
                { label: "Injected", value: session.injected ? "yes" : "no" },
                { label: "Last compaction", value: session.lastCompactionAt ? formatAge(session.lastCompactionAt) : "never" },
                {
                    label: "Last freed",
                    value: session.lastFreedTokens !== null ? `~${formatTokens(session.lastFreedTokens)}` : "unknown",
                    ...(session.lastFreedTokens ? { tone: "success" as const } : {}),
                },
            )
            rows.push(...autoCompactionRows(session.autoCompaction))
            if (session.idleCompactedAt) rows.push({ label: "Idle compaction", value: formatAge(session.idleCompactedAt) })
        }
        renderMetrics(stateMetrics, rows)

        const runs = session?.lastRuns ?? []
        runsEl.replaceChildren(
            ...(runs.length > 0
                ? runs.map(runCard)
                : [el("div", "bh-hint", session ? "No run history recorded (needs the newer plugin version, or nothing has run yet)." : "")]),
        )

        const cursors = session?.cursors ?? []
        cursorsEl.replaceChildren(
            ...(cursors.length > 0
                ? cursors.map((cursor) => {
                      const card = el("div", "bh-item")
                      const top = el("div", "bh-item-top")
                      top.append(el("span", "bh-tag", cursor.stage), el("span", "bh-item-time", `seq ${cursor.seq} | ${cursor.state}`))
                      card.append(top)
                      const last = runs.find((r) => r.stage === cursor.stage)
                      if (last) {
                          const triage = triageLabel(last)
                          card.append(
                              el("div", "bh-item-sub", `last run ${formatAge(last.at)} - ${describeReason(last.reason)}${triage ? ` | ${triage}` : ""}`),
                          )
                      }
                      return card
                  })
                : [el("div", "bh-hint", session ? "No cursors yet." : "")]),
        )

        const cooldowns = stats?.allTime.cooldowns ?? []
        cooldownsEl.replaceChildren(
            ...(cooldowns.length > 0
                ? cooldowns.map((cooldown) => {
                      const card = el("div", "bh-item")
                      const top = el("div", "bh-item-top")
                      top.append(
                          el("span", "bh-tag", cooldown.stage),
                          el("span", "bh-item-time", `${formatUntil(cooldown.until)} remaining`),
                      )
                      card.append(top, el("div", "bh-item-text bh-mono", cooldown.key))
                      if (cooldown.reason) card.append(el("div", "bh-item-sub", cooldown.reason))
                      return card
                  })
                : [el("div", "bh-hint", "No active model cooldowns.")]),
        )

        const modelRows: MetricRow[] = []
        if (config) {
            for (const { key, stage } of MODEL_STAGES) {
                const chain = chainFor(config, key)
                modelRows.push({ label: stage, value: chain.length > 0 ? chain.join(" -> ") : key === "smartTriageDecisionModels" ? "off" : "plugin default chain" })
            }
        }
        const seen = [...new Set(runs.map((r) => r.model).filter(Boolean))]
        if (seen.length > 0) modelRows.push({ label: "seen in recent runs", value: seen.join(", ") })
        renderMetrics(modelsEl, modelRows)

        const allTime = stats?.allTime
        renderMetrics(
            allTimeMetrics,
            allTime
                ? [
                      { label: "Sessions with ledgers", value: String(allTime.sessions) },
                      { label: "Observations", value: String(allTime.observations) },
                      { label: "Reflections", value: String(allTime.reflections) },
                      { label: "Archived", value: String(allTime.archived) },
                  ]
                : [],
        )
    }

    function chip(label: string, value: string, tone?: string): HTMLElement {
        const node = el("span", "bh-stat")
        node.append(el("span", "bh-stat-label", label), el("span", "bh-stat-value", value))
        if (tone) node.dataset.tone = tone
        node.title = `${label}: ${value}`
        return node
    }

    function compactionChip(session: SessionReport): HTMLElement {
        const failure = session.lastCompactionFailure
        if (failure && failure.at >= (session.lastCompactionAt ?? 0)) {
            const node = chip("last compaction", `failed ${formatAge(failure.at)}: ${failure.error}`, "warning")
            node.title = `Compaction failed ${formatAge(failure.at)}: ${failure.error}`
            return node
        }
        if (!session.lastCompactionAt) return chip("last compaction", "never")
        const freed = session.lastFreedTokens !== null ? `, freed ~${formatTokens(session.lastFreedTokens)}` : ""
        return chip("last compaction", `${formatAge(session.lastCompactionAt)}${freed}`, "success")
    }

    /** One-line summary of the viewed session: key numbers as chips. */
    function renderStrip(): void {
        const session = viewSession()
        statsStrip.hidden = !session
        if (!session) {
            statsStrip.replaceChildren()
            return
        }
        statsStrip.replaceChildren(
            chip("obs", String(session.observationCount)),
            chip("refl", String(session.reflectionCount)),
            chip("arch", String(session.archivedCount)),
            chip("freed", session.lastFreedTokens !== null ? `~${formatTokens(session.lastFreedTokens)}` : "-", session.lastFreedTokens ? "success" : undefined),
            chip("injected", session.injected ? "yes" : "no"),
            compactionChip(session),
            ...(session.memory !== null ? [chip("memory", session.memory ? "on" : "off", session.memory ? undefined : "warning")] : []),
        )
    }

    function renderNotice(): void {
        noticeEl.replaceChildren()
        if (!state.error) return
        const box = el("div", "bh-banner bh-banner-error")
        box.append(el("strong", undefined, state.error.title))
        if (state.error.body) box.append(document.createTextNode(` - ${state.error.body}`))
        noticeEl.append(box)
    }

    showPane()

    return {
        node: page,
        selectTab,
        update(next) {
            state = next
            const session = viewSession()
            subtitle.textContent = session ? `Session ...${session.id.slice(-8)}` : state.hostSessionId ? "Session" : "No session open"
            refresh.update({ loading: state.loading })
            renderStrip()
            renderNotice()
            compactToggle.setAttribute("aria-pressed", String(state.compactMode))
            compactToggle.title = state.compactMode ? "Compact mode on: click for the roomier layout" : "Compact mode off: click for dense rows"
            compactToggle.setAttribute("aria-label", compactToggle.title)
            if (addCollapse.node.dataset.mode !== String(state.compactMode)) {
                addCollapse.node.dataset.mode = String(state.compactMode)
                const details = addCollapse.node as HTMLDetailsElement
                details.open = !state.compactMode
            }
            deps.settings.update(state.config, {
                error: state.configError,
                recentLimit: state.recentLimit,
                compactMode: state.compactMode,
            })
            // don't rebuild rows under a user who is typing in an edit form
            if (active === "memory" && !deps.curation.isEditingFocused()) renderMemory()
            else if (active === "activity") renderActivity()
        },
    }
}
