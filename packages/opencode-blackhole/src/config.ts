// Plugin configuration. Layers, highest first: BLACKHOLE_* env > <root>/config.json (hot-reloaded,
// see settings.ts) > plugin options (opencode.jsonc `plugins: [{package, options}]`) > defaults.
// Invalid values are ignored per key (the next lower layer wins); resolving never throws.
// Env names are documented in docs/BLACKHOLE.md.

export interface ModelRef {
  provider: string;
  model: string;
}

export type SmartTriggers = "off" | "heuristic" | "model";
export type DropperMode = "prune" | "auto";
export type CompactionMode = "native" | "blackhole";

export interface BlackholeConfig {
  /** Master toggle (env BLACKHOLE_MEMORY=off|0|false disables workers + injection). */
  memory: boolean;
  observeAfterTokens: number;
  reflectAfterTokens: number;
  observationsPoolMaxTokens: number;
  observationsPoolTargetTokens: number;
  observerChunkMaxTokens: number;
  reflectorInputMaxTokens: number;
  dropperInputMaxTokens: number;
  /** Hours a failing model stays on cooldown. */
  cooldownHours: number;
  /** Minutes a model stays on cooldown after a transient failure (network/overload/5xx/timeout). */
  cooldownMinutesTransient: number;
  /** ms to wait after a failed pipeline run before the next attempt. */
  retryGateMs: number;
  /** Injection budget = ratio x tokens freed by the last compaction. */
  injectionBudgetRatio: number;
  /** Fixed injection cap (tokens) when the freed size is unknown. */
  injectionFallbackTokens: number;
  /** Idle minutes before a TTL compaction (0 disables). */
  idleCompactMinutes: number;
  /** Max ms the compaction hook waits for the observer flush. */
  flushTimeoutMs: number;
  /** Min new tokens for the observer flush inside the compaction hook. */
  flushMinTokens: number;
  /** Per-call generate timeout. */
  generateTimeoutMs: number;
  observerModels: ModelRef[];
  reflectorModels: ModelRef[];
  dropperModels: ModelRef[];
  /** Who triggers compaction: OpenCode native auto (+ idle TTL) or Blackhole (threshold + idle TTL; needs compaction.auto=false in opencode.jsonc). */
  compactionMode: CompactionMode;
  /** blackhole mode: request compaction when context usage reaches this percent of the window (40-95). */
  compactThresholdPct: number;
  /** blackhole mode: write every compaction summary deterministically (no model call, src/summarize.ts); false = native model summary. */
  deterministicSummary: boolean;
  /** Hard cap of the deterministic summary in tokens (chars/4). */
  summaryMaxTokens: number;
  /** Early observer firing below observeAfterTokens: off | heuristic signals | heuristics + one cheap model triage. */
  smartTriggers: SmartTriggers;
  /** Fraction (0.2-1) of the threshold above which the early-fire band starts. */
  smartEarlyRatio: number;
  /** Chain for the triage call (default = observer chain). */
  smartTriageModels: ModelRef[];
  /** Decision-model chain tried before the chat triage (host API generate.decisions); empty = off. */
  smartTriageDecisionModels: ModelRef[];
  /** Fire when P(true) of the decision model is >= this (0.5-0.95). */
  smartTriageDecisionThreshold: number;
  /** Tried first (before the stage chain) for big inputs; empty disables tiering. */
  strongModels: ModelRef[];
  tierStrongAboveTokens: number;
  reflectStrongMinObservations: number;
  /** Reflector may also run below reflectAfterTokens (see reflectMin*). */
  autoReflect: boolean;
  reflectMinObservations: number;
  reflectMinHighPriority: number;
  /** auto: deterministic archive of reflected low/medium observations before model drops. */
  dropperMode: DropperMode;
}

export const DEFAULT_MODELS = "anthropic/claude-haiku-5-5,hosting/combo-small";

export function parseModelList(spec: string | undefined): ModelRef[] {
  if (!spec) return [];
  const out: ModelRef[] = [];
  for (const raw of spec.split(",")) {
    const item = raw.trim();
    const slash = item.indexOf("/");
    if (slash <= 0 || slash === item.length - 1) continue;
    out.push({ provider: item.slice(0, slash), model: item.slice(slash + 1) });
  }
  return out;
}

export const fmtModels = (refs: ModelRef[]): string[] => refs.map((m) => `${m.provider}/${m.model}`);

// ---------------------------------------------------------------- scalar keys

type Parse = (v: unknown) => unknown | undefined;

const numParse = (opts: { min?: number; max?: number; int?: boolean } = {}): Parse => (v) => {
  if (typeof v !== "number" && !(typeof v === "string" && v.trim() !== "")) return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n < (opts.min ?? 0)) return undefined;
  if (opts.max !== undefined && n > opts.max) return undefined;
  if (opts.int && !Number.isInteger(n)) return undefined;
  return n;
};

const boolParse: Parse = (v) => {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && v.trim() !== "") return !/^(off|0|false|no)$/i.test(v.trim());
  return undefined;
};

const enumParse = (values: string[]): Parse => (v) => {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  return values.includes(s) ? s : undefined;
};

interface Spec {
  key: Exclude<keyof BlackholeConfig, "observerModels" | "reflectorModels" | "dropperModels" | "smartTriageModels" | "smartTriageDecisionModels" | "strongModels">;
  env: string;
  parse: Parse;
  def: number | boolean | string;
}

/** floor((2^31-1) / 60000): the largest minute count whose setTimeout delay does not overflow. */
export const MAX_IDLE_COMPACT_MINUTES = 35791;

export const SCALAR_SPECS: Spec[] = [
  { key: "memory", env: "BLACKHOLE_MEMORY", parse: boolParse, def: true },
  { key: "observeAfterTokens", env: "BLACKHOLE_OBSERVE_AFTER_TOKENS", parse: numParse(), def: 15000 },
  { key: "reflectAfterTokens", env: "BLACKHOLE_REFLECT_AFTER_TOKENS", parse: numParse(), def: 25000 },
  { key: "observationsPoolMaxTokens", env: "BLACKHOLE_POOL_MAX_TOKENS", parse: numParse(), def: 20000 },
  { key: "observationsPoolTargetTokens", env: "BLACKHOLE_POOL_TARGET_TOKENS", parse: numParse(), def: 10000 },
  { key: "observerChunkMaxTokens", env: "BLACKHOLE_OBSERVER_INPUT_MAX_TOKENS", parse: numParse(), def: 40000 },
  { key: "reflectorInputMaxTokens", env: "BLACKHOLE_REFLECTOR_INPUT_MAX_TOKENS", parse: numParse(), def: 80000 },
  { key: "dropperInputMaxTokens", env: "BLACKHOLE_DROPPER_INPUT_MAX_TOKENS", parse: numParse(), def: 80000 },
  { key: "cooldownHours", env: "BLACKHOLE_COOLDOWN_HOURS", parse: numParse(), def: 1 },
  { key: "cooldownMinutesTransient", env: "BLACKHOLE_COOLDOWN_MINUTES_TRANSIENT", parse: numParse(), def: 5 },
  { key: "retryGateMs", env: "BLACKHOLE_RETRY_GATE_MS", parse: numParse(), def: 30_000 },
  { key: "injectionBudgetRatio", env: "BLACKHOLE_INJECTION_RATIO", parse: numParse(), def: 0.5 },
  { key: "injectionFallbackTokens", env: "BLACKHOLE_INJECTION_FALLBACK_TOKENS", parse: numParse(), def: 6000 },
  { key: "idleCompactMinutes", env: "BLACKHOLE_IDLE_COMPACT_MINUTES", parse: numParse({ max: MAX_IDLE_COMPACT_MINUTES }), def: 55 },
  { key: "flushTimeoutMs", env: "BLACKHOLE_FLUSH_TIMEOUT_MS", parse: numParse(), def: 45_000 },
  { key: "flushMinTokens", env: "BLACKHOLE_FLUSH_MIN_TOKENS", parse: numParse(), def: 1000 },
  { key: "generateTimeoutMs", env: "BLACKHOLE_GENERATE_TIMEOUT_MS", parse: numParse(), def: 120_000 },
  { key: "compactionMode", env: "BLACKHOLE_COMPACTION_MODE", parse: enumParse(["native", "blackhole"]), def: "native" },
  { key: "compactThresholdPct", env: "BLACKHOLE_COMPACT_THRESHOLD_PCT", parse: numParse({ min: 40, max: 95 }), def: 70 },
  { key: "deterministicSummary", env: "BLACKHOLE_DETERMINISTIC_SUMMARY", parse: boolParse, def: true },
  { key: "summaryMaxTokens", env: "BLACKHOLE_SUMMARY_MAX_TOKENS", parse: numParse({ min: 500, max: 50000, int: true }), def: 6000 },
  { key: "smartTriggers", env: "BLACKHOLE_SMART_TRIGGERS", parse: enumParse(["off", "heuristic", "model"]), def: "heuristic" },
  { key: "smartEarlyRatio", env: "BLACKHOLE_SMART_EARLY_RATIO", parse: numParse({ min: 0.2, max: 1 }), def: 0.5 },
  { key: "smartTriageDecisionThreshold", env: "BLACKHOLE_SMART_TRIAGE_DECISION_THRESHOLD", parse: numParse({ min: 0.5, max: 0.95 }), def: 0.6 },
  { key: "tierStrongAboveTokens", env: "BLACKHOLE_TIER_STRONG_ABOVE_TOKENS", parse: numParse({ int: true }), def: 30000 },
  { key: "reflectStrongMinObservations", env: "BLACKHOLE_REFLECT_STRONG_MIN_OBSERVATIONS", parse: numParse({ int: true }), def: 25 },
  { key: "autoReflect", env: "BLACKHOLE_AUTO_REFLECT", parse: boolParse, def: true },
  { key: "reflectMinObservations", env: "BLACKHOLE_REFLECT_MIN_OBSERVATIONS", parse: numParse({ int: true }), def: 12 },
  { key: "reflectMinHighPriority", env: "BLACKHOLE_REFLECT_MIN_HIGH_PRIORITY", parse: numParse({ int: true }), def: 4 },
  { key: "dropperMode", env: "BLACKHOLE_DROPPER_MODE", parse: enumParse(["prune", "auto"]), def: "auto" },
];

// ---------------------------------------------------------------- model keys

const parseModels = (allowEmpty: boolean) => (v: unknown): ModelRef[] | undefined => {
  let list: ModelRef[];
  if (typeof v === "string") list = parseModelList(v);
  else if (Array.isArray(v)) list = parseModelList(v.filter((x): x is string => typeof x === "string").join(","));
  else return undefined;
  if (list.length === 0 && !(allowEmpty && Array.isArray(v) && v.length === 0)) return undefined;
  return list;
};

/** Stage list followed by every default model not already present (first occurrence wins, order kept). */
export function mergeModelChain(own: ModelRef[], defaults: ModelRef[]): ModelRef[] {
  const seen = new Set<string>();
  const out: ModelRef[] = [];
  for (const m of [...own, ...defaults]) {
    const k = fmtModels([m])[0];
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out;
}

const MODEL_STAGES = [
  { key: "observerModels", env: "BLACKHOLE_OBSERVER_MODELS" },
  { key: "reflectorModels", env: "BLACKHOLE_REFLECTOR_MODELS" },
  { key: "dropperModels", env: "BLACKHOLE_DROPPER_MODELS" },
] as const;

/** Every key a config.json / plugin option may carry (plus `models`, the all-stage shorthand). */
export const CONFIG_KEYS: string[] = [
  ...SCALAR_SPECS.map((s) => s.key),
  "models",
  ...MODEL_STAGES.map((s) => s.key),
  "smartTriageModels",
  "smartTriageDecisionModels",
  "strongModels",
];

/** JSON shape used by effective-config.json (`defaults`, `file`, `effective`). */
export type ConfigValues = Record<string, number | boolean | string | string[]>;

export interface ResolvedConfig {
  config: BlackholeConfig;
  defaults: ConfigValues;
  /** Keys present (and valid) in config.json. */
  file: ConfigValues;
  effective: ConfigValues;
  /** key -> env var name for keys currently decided by the environment. */
  envOverrides: Record<string, string>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function resolveConfig(
  options: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
  fileInput: unknown = {},
): ResolvedConfig {
  const opts = isObj(options) ? options : {};
  const file = isObj(fileInput) ? fileInput : {};
  const out: Record<string, unknown> = {};
  const defaults: ConfigValues = {};
  const fileVals: ConfigValues = {};
  const effective: ConfigValues = {};
  const envOverrides: Record<string, string> = {};

  for (const s of SCALAR_SPECS) {
    defaults[s.key] = s.def;
    const fromFile = s.parse(file[s.key]);
    if (fromFile !== undefined) fileVals[s.key] = fromFile as any;
    const e = s.parse(env[s.env]);
    if (e !== undefined) {
      out[s.key] = e;
      envOverrides[s.key] = s.env;
      continue;
    }
    out[s.key] = fromFile ?? s.parse(opts[s.key]) ?? s.def;
  }

  const nonEmpty = parseModels(false);
  const allowEmpty = parseModels(true);
  const defModels = parseModelList(DEFAULT_MODELS);
  defaults.models = fmtModels(defModels);
  const fileAll = nonEmpty(file.models);
  if (fileAll) fileVals.models = fmtModels(fileAll);
  const envAll = nonEmpty(env.BLACKHOLE_MODELS);
  const optAll = nonEmpty(opts.models);
  const allList = envAll ?? fileAll ?? optAll ?? defModels;
  if (envAll) envOverrides.models = "BLACKHOLE_MODELS";
  effective.models = fmtModels(allList);

  for (const st of MODEL_STAGES) {
    defaults[st.key] = fmtModels(defModels);
    const fileStage = nonEmpty(file[st.key]);
    if (fileStage) fileVals[st.key] = fmtModels(fileStage);
    const envStage = nonEmpty(env[st.env]);
    const optStage = nonEmpty(opts[st.key]);
    let list: ModelRef[];
    if (envStage) {
      list = envStage;
      envOverrides[st.key] = st.env;
    } else if (envAll) {
      list = envAll;
      envOverrides[st.key] = "BLACKHOLE_MODELS";
    } else list = fileStage ?? fileAll ?? optStage ?? optAll ?? defModels;
    out[st.key] = mergeModelChain(list, allList);
  }

  // smartTriageModels: env > file > options > observer chain; strongModels: same, default [] (empty array is valid = disabled).
  defaults.smartTriageModels = fmtModels(defModels);
  defaults.strongModels = [];
  defaults.smartTriageDecisionModels = [];
  const triageFile = nonEmpty(file.smartTriageModels);
  if (triageFile) fileVals.smartTriageModels = fmtModels(triageFile);
  const triageEnv = nonEmpty(env.BLACKHOLE_SMART_TRIAGE_MODELS);
  if (triageEnv) envOverrides.smartTriageModels = "BLACKHOLE_SMART_TRIAGE_MODELS";
  out.smartTriageModels = (() => {
    const own = triageEnv ?? triageFile ?? nonEmpty(opts.smartTriageModels);
    return own ? mergeModelChain(own, allList) : (out.observerModels as ModelRef[]);
  })();

  // smartTriageDecisionModels: env > file > options > [] (empty = decision triage off).
  const decFile = allowEmpty(file.smartTriageDecisionModels);
  if (decFile) fileVals.smartTriageDecisionModels = fmtModels(decFile);
  const decEnv = nonEmpty(env.BLACKHOLE_SMART_TRIAGE_DECISION_MODELS);
  if (decEnv) envOverrides.smartTriageDecisionModels = "BLACKHOLE_SMART_TRIAGE_DECISION_MODELS";
  out.smartTriageDecisionModels = decEnv ?? decFile ?? allowEmpty(opts.smartTriageDecisionModels) ?? [];

  const strongFile = allowEmpty(file.strongModels);
  if (strongFile) fileVals.strongModels = fmtModels(strongFile);
  const strongEnv = nonEmpty(env.BLACKHOLE_STRONG_MODELS);
  if (strongEnv) envOverrides.strongModels = "BLACKHOLE_STRONG_MODELS";
  out.strongModels = strongEnv ?? strongFile ?? allowEmpty(opts.strongModels) ?? [];

  for (const k of CONFIG_KEYS) {
    if (k === "models") continue;
    const v = out[k];
    effective[k] = Array.isArray(v) ? fmtModels(v as ModelRef[]) : (v as number | boolean | string);
  }
  return { config: out as unknown as BlackholeConfig, defaults, file: fileVals, effective, envOverrides };
}

/** Back-compat helper (options + env only, no settings file). */
export function readConfig(
  options: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
  file: unknown = {},
): BlackholeConfig {
  return resolveConfig(options, env, file).config;
}
