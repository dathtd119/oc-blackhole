/**
 * Blackhole settings schema - pure (no node imports), shared by the service
 * (authoritative validation) and the panel (fast feedback only).
 *
 * Keys, defaults and meaning mirror the oc-blackhole plugin's config contract.
 * `BUILTIN_DEFAULTS` is a FALLBACK copied from that contract: the plugin's own
 * `effective-config.json` is the authority whenever it exists.
 */

export type ConfigValue = boolean | number | string | string[]

export type FieldKind = "bool" | "int" | "ratio" | "enum" | "models"

export type GroupId = "memory" | "triggers" | "models" | "dropper" | "injection" | "timing"

export interface FieldSpec {
    key: string
    group: GroupId
    kind: FieldKind
    label: string
    description: string
    /** Enum options (kind "enum"). */
    options?: readonly string[]
    /** Display unit hint for ints. */
    unit?: string
    /** Optional inclusive bounds: kind "ratio" (default 0-1) and kind "int" (max only; default 0..INT_MAX). */
    min?: number
    max?: number
    default: ConfigValue
    /** kind "models": "decision" restricts the picker to decision-type models (chat pickers hide them). */
    modelKind?: "decision"
}

export const GROUPS: readonly { id: GroupId; label: string; description: string }[] = [
    { id: "memory", label: "Memory", description: "Global on/off switch for observational memory." },
    { id: "triggers", label: "Triggers", description: "When the observer, reflector and pool trimming run." },
    { id: "models", label: "Models", description: "Ordered provider/model chains per stage. An empty stage list uses Default models." },
    { id: "dropper", label: "Dropper", description: "How the observations pool is trimmed." },
    { id: "injection", label: "Injection", description: "How much memory is injected into the prompt." },
    { id: "timing", label: "Timing & limits", description: "Input caps, cooldowns and timeouts." },
]

const models = (key: string, label: string, description: string): FieldSpec => ({
    key,
    group: "models",
    kind: "models",
    label,
    description,
    default: [],
})

/** floor((2^31-1) / 60000): a larger value overflows the plugin's setTimeout delay. */
export const IDLE_COMPACT_MAX = 35791

const int = (
    key: string,
    group: GroupId,
    label: string,
    description: string,
    def: number,
    unit?: string,
): FieldSpec => ({ key, group, kind: "int", label, description, default: def, ...(unit ? { unit } : {}) })

export const FIELDS: readonly FieldSpec[] = [
    // Memory
    {
        key: "memory",
        group: "memory",
        kind: "bool",
        label: "Memory",
        description: "Master switch. A per-session override (state.json) still wins for that session.",
        default: true,
    },
    // Triggers
    int("observeAfterTokens", "triggers", "Observe after", "Unobserved conversation tokens that trigger the observer.", 15000, "tokens"),
    int("reflectAfterTokens", "triggers", "Reflect after", "Pool tokens that trigger the reflector.", 25000, "tokens"),
    int("observationsPoolMaxTokens", "triggers", "Pool max", "Observations pool size above which the dropper runs.", 20000, "tokens"),
    int("observationsPoolTargetTokens", "triggers", "Pool target", "Size the dropper trims the pool down to.", 10000, "tokens"),
    {
        key: "compactionMode",
        group: "triggers",
        kind: "enum",
        label: "Compaction owner",
        description:
            "native: OpenCode compacts at its own threshold; /compact runs the plain native compact. blackhole: Blackhole requests compaction at the threshold below and on idle, and owns /compact (guard, back-off, last-compaction chip); /compact-native always runs OpenCode's native compact. Needs compaction.auto=false in opencode.jsonc.",
        options: ["native", "blackhole"],
        default: "native",
    },
    {
        key: "compactThresholdPct",
        group: "triggers",
        kind: "ratio",
        label: "Compact at (%)",
        description: "blackhole mode only: request compaction when context usage reaches this percent of the window (40-95).",
        min: 40,
        max: 95,
        default: 70,
    },
    {
        key: "smartTriggers",
        group: "triggers",
        kind: "enum",
        label: "Smart triggers",
        description: "off: thresholds only. heuristic: early runs on conversation signals. model: a small model triages (pick it under Models > Decision models).",
        options: ["off", "heuristic", "model"],
        default: "heuristic",
    },
    {
        key: "smartEarlyRatio",
        group: "triggers",
        kind: "ratio",
        label: "Smart early ratio",
        description: "Fraction of the threshold at which smart triggers may fire early (0.2-1).",
        min: 0.2,
        max: 1,
        default: 0.5,
    },
    {
        key: "autoReflect",
        group: "triggers",
        kind: "bool",
        label: "Auto reflect",
        description: "Reflect automatically when the pool holds enough observations.",
        default: true,
    },
    int("reflectMinObservations", "triggers", "Reflect min observations", "Observations required for an automatic reflection.", 12),
    int("reflectMinHighPriority", "triggers", "Reflect min high-priority", "High-priority observations that justify an automatic reflection.", 4),
    // Models
    models("models", "Default models", "Default models: used as the fallback after every stage list."),
    models("observerModels", "Observer models", "Chain for the observer stage. Default models: used as the fallback after every stage list."),
    models("reflectorModels", "Reflector models", "Chain for the reflector stage. Default models: used as the fallback after every stage list."),
    models("dropperModels", "Dropper models", "Chain for the dropper stage. Default models: used as the fallback after every stage list."),
    models("smartTriageModels", "Triage chat models (fallback)", "Chat models used by smartTriggers=model when no decision model answers. Default models: used as the fallback after every stage list."),
    {
        key: "smartTriageDecisionModels",
        group: "models",
        kind: "models",
        label: "Decision models (triage)",
        description:
            "Used first for the observer-trigger yes/no check; chat models are the fallback. Empty = off. Needs Smart triggers = model.",
        default: [],
        modelKind: "decision",
    },
    {
        key: "smartTriageDecisionThreshold",
        group: "models",
        kind: "ratio",
        label: "Decision threshold",
        description: "Run the observer when the decision model's probability is at least this (0.5-0.95).",
        min: 0.5,
        max: 0.95,
        default: 0.6,
    },
    models("strongModels", "Strong models", "Chain used for large inputs (see tier threshold)."),
    int("tierStrongAboveTokens", "models", "Strong tier above", "Input tokens above which the strong chain is used.", 30000, "tokens"),
    int("reflectStrongMinObservations", "models", "Reflect strong min observations", "Observations at which the reflector prefers strong models.", 25),
    // Dropper
    {
        key: "dropperMode",
        group: "dropper",
        kind: "enum",
        label: "Dropper mode",
        description: "prune: drop by rule. auto: let a model choose what to drop.",
        options: ["prune", "auto"],
        default: "auto",
    },
    // Injection
    {
        key: "injectionBudgetRatio",
        group: "injection",
        kind: "ratio",
        label: "Injection budget ratio",
        description: "Share of the model context window memory may occupy (0-1).",
        default: 0.5,
    },
    int("injectionFallbackTokens", "injection", "Injection fallback", "Token budget when the context window is unknown.", 6000, "tokens"),
    // Timing / limits
    int("observerChunkMaxTokens", "timing", "Observer chunk max", "Max conversation tokens per observer call.", 40000, "tokens"),
    int("reflectorInputMaxTokens", "timing", "Reflector input max", "Max input tokens per reflector call.", 80000, "tokens"),
    int("dropperInputMaxTokens", "timing", "Dropper input max", "Max input tokens per dropper call.", 80000, "tokens"),
    int("cooldownHours", "timing", "Model cooldown", "How long a failing model is skipped.", 1, "hours"),
    int("cooldownMinutesTransient", "timing", "Transient cooldown", "How long a model with a transient failure is skipped.", 5, "min"),
    int("retryGateMs", "timing", "Retry gate", "Minimum gap between retries of a stage.", 30000, "ms"),
    {
        ...int("idleCompactMinutes", "timing", "Idle compact", "Idle minutes before compaction is prepared (max 35791). Keep it below OpenCode's experimental.location_idle_timeout (default 60 min): that unloads plugins and can cancel a running compaction.", 55, "min"),
        max: IDLE_COMPACT_MAX,
    },
    int("flushTimeoutMs", "timing", "Flush timeout", "Max wait for a flush before compaction.", 45000, "ms"),
    int("flushMinTokens", "timing", "Flush min tokens", "Minimum unobserved tokens worth flushing.", 1000, "tokens"),
    int("generateTimeoutMs", "timing", "Generate timeout", "Timeout of one model call.", 120000, "ms"),
]

export const FIELD_BY_KEY: ReadonlyMap<string, FieldSpec> = new Map(FIELDS.map((f) => [f.key, f]))
export const CONFIG_KEYS: readonly string[] = FIELDS.map((f) => f.key)

/** FALLBACK defaults, copied from the plugin contract; used only when effective-config.json is absent. */
export const BUILTIN_DEFAULTS: Readonly<Record<string, ConfigValue>> = Object.freeze(
    Object.fromEntries(FIELDS.map((f) => [f.key, f.default])),
)

export const INT_MAX = 2_147_483_647
export const MODELS_MAX = 16
export const MODEL_PATTERN = /^[A-Za-z0-9][\w.-]*\/[^\s/][^\s]*$/
const MODEL_LENGTH_MAX = 200

export type Validation = { ok: true; value: ConfigValue } | { ok: false; error: string }

/** Validate one value for a key. Strict: no coercion except none. */
export function validateField(key: string, raw: unknown): Validation {
    const spec = FIELD_BY_KEY.get(key)
    if (!spec) return { ok: false, error: `unknown key "${key}"` }
    switch (spec.kind) {
        case "bool":
            return typeof raw === "boolean" ? { ok: true, value: raw } : { ok: false, error: "must be true or false" }
        case "int":
            const intMax = spec.max ?? INT_MAX
            if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > intMax) {
                return { ok: false, error: `must be an integer between 0 and ${intMax}` }
            }
            return { ok: true, value: raw }
        case "ratio":
            const lo = spec.min ?? 0
            const hi = spec.max ?? 1
            if (typeof raw !== "number" || !Number.isFinite(raw) || raw < lo || raw > hi) {
                return { ok: false, error: `must be a number between ${lo} and ${hi}` }
            }
            return { ok: true, value: raw }
        case "enum":
            if (typeof raw === "string" && spec.options?.includes(raw)) return { ok: true, value: raw }
            return { ok: false, error: `must be one of: ${(spec.options ?? []).join(", ")}` }
        case "models": {
            if (!Array.isArray(raw)) return { ok: false, error: "must be a list of provider/model strings" }
            if (raw.length > MODELS_MAX) return { ok: false, error: `at most ${MODELS_MAX} models` }
            const out: string[] = []
            for (const item of raw) {
                if (typeof item !== "string") return { ok: false, error: "every entry must be a string" }
                const model = item.trim()
                if (model.length > MODEL_LENGTH_MAX || !MODEL_PATTERN.test(model)) {
                    return { ok: false, error: `"${item}" is not a provider/model string` }
                }
                if (out.includes(model)) return { ok: false, error: `duplicate model "${model}"` }
                out.push(model)
            }
            return { ok: true, value: out }
        }
    }
}

export function valuesEqual(a: unknown, b: unknown): boolean {
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i])
    return a === b
}

export interface ConfigPayload {
    ok: true
    root: string
    defaults: Record<string, ConfigValue>
    file: Record<string, ConfigValue>
    effective: Record<string, ConfigValue>
    envOverrides: Record<string, string>
    pluginReported: boolean
    /** Epoch ms of the plugin's last effective-config.json write, null when not reported. */
    pluginUpdatedAt: number | null
    /** config.json exists but cannot be parsed; writes are refused until reset. */
    fileError: string | null
    /** compactionMode=blackhole while the host's compaction.auto is still on: Blackhole backs off. */
    compactionConflict: boolean
    /** compactionMode=blackhole but the plugin could not read the host compaction.auto: Blackhole does not trigger (fail safe). */
    compactionAutoUnknown: boolean
    /** Host compaction.auto as the plugin read it; null = unknown. */
    hostCompactionAuto: boolean | null
}

// ---------------------------------------------------------------- UI-only preferences

/**
 * Display preferences live in the host's extension storage, never in config.json
 * (the plugin does not know them). Same field shape, no env-lock / plugin defaults.
 */
export const RECENT_LIMIT_KEY = "recentLimit"
export const RECENT_LIMIT_MIN = 3
export const RECENT_LIMIT_MAX = 200
export const RECENT_LIMIT_DEFAULT = 10

export const DISPLAY_GROUP = {
    id: "display",
    label: "Display",
    description: "UI-only preference, stored in this extension's browser storage (not in config.json).",
} as const

export const RECENT_LIMIT_SPEC: FieldSpec = {
    key: RECENT_LIMIT_KEY,
    group: "memory", // unused: the Display group is rendered separately
    kind: "int",
    label: "Recent items shown",
    description: `How many observations/reflections the status card and the page lists show before "Show more" (${RECENT_LIMIT_MIN}-${RECENT_LIMIT_MAX}).`,
    default: RECENT_LIMIT_DEFAULT,
}

export function validateRecentLimit(raw: unknown): Validation {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < RECENT_LIMIT_MIN || raw > RECENT_LIMIT_MAX) {
        return { ok: false, error: `must be an integer between ${RECENT_LIMIT_MIN} and ${RECENT_LIMIT_MAX}` }
    }
    return { ok: true, value: raw }
}

/** Coerce a stored value to a valid limit, falling back to the default. */
export function normalizeRecentLimit(raw: unknown): number {
    const checked = validateRecentLimit(raw)
    return checked.ok ? (checked.value as number) : RECENT_LIMIT_DEFAULT
}

/** UI-only: dense single-line rows instead of the roomier layout. Off by default. */
export const COMPACT_MODE_KEY = "compactMode"
export const COMPACT_MODE_DEFAULT = false

export const COMPACT_MODE_SPEC: FieldSpec = {
    key: COMPACT_MODE_KEY,
    group: "memory", // unused: the Display group is rendered separately
    kind: "bool",
    label: "Compact mode",
    description: "Dense single-line rows in the sidebar tab, page and status card. Off keeps the roomier layout.",
    default: COMPACT_MODE_DEFAULT,
}

export function validateCompactMode(raw: unknown): Validation {
    if (typeof raw !== "boolean") return { ok: false, error: "must be true or false" }
    return { ok: true, value: raw }
}

/** Coerce a stored value to a boolean; anything that is not a stored `true` means off. */
export function normalizeCompactMode(raw: unknown): boolean {
    return raw === true
}
