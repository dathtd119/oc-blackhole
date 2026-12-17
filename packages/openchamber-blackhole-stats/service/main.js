// service/main.ts
import http from "node:http";

// service/config.ts
import * as fs from "node:fs";
import * as path from "node:path";

// service/config-schema.ts
var models = (key, label, description) => ({
  key,
  group: "models",
  kind: "models",
  label,
  description,
  default: []
});
var IDLE_COMPACT_MAX = 35791;
var int = (key, group, label, description, def, unit) => ({ key, group, kind: "int", label, description, default: def, ...unit ? { unit } : {} });
var FIELDS = [
  {
    key: "memory",
    group: "memory",
    kind: "bool",
    label: "Memory",
    description: "Master switch. A per-session override (state.json) still wins for that session.",
    default: true
  },
  int("observeAfterTokens", "triggers", "Observe after", "Unobserved conversation tokens that trigger the observer.", 15000, "tokens"),
  int("reflectAfterTokens", "triggers", "Reflect after", "Pool tokens that trigger the reflector.", 25000, "tokens"),
  int("observationsPoolMaxTokens", "triggers", "Pool max", "Observations pool size above which the dropper runs.", 20000, "tokens"),
  int("observationsPoolTargetTokens", "triggers", "Pool target", "Size the dropper trims the pool down to.", 1e4, "tokens"),
  {
    key: "compactionMode",
    group: "triggers",
    kind: "enum",
    label: "Compaction owner",
    description: "native: OpenCode compacts at its own threshold; /compact runs the plain native compact. blackhole: Blackhole requests compaction at the threshold below and on idle, and owns /compact (guard, back-off, last-compaction chip); /compact-native always runs OpenCode's native compact. Needs compaction.auto=false in opencode.jsonc.",
    options: ["native", "blackhole"],
    default: "native"
  },
  {
    key: "compactThresholdPct",
    group: "triggers",
    kind: "ratio",
    label: "Compact at (%)",
    description: "blackhole mode only: request compaction when context usage reaches this percent of the window (40-95).",
    min: 40,
    max: 95,
    default: 70
  },
  {
    key: "smartTriggers",
    group: "triggers",
    kind: "enum",
    label: "Smart triggers",
    description: "off: thresholds only. heuristic: early runs on conversation signals. model: a small model triages (pick it under Models > Decision models).",
    options: ["off", "heuristic", "model"],
    default: "heuristic"
  },
  {
    key: "smartEarlyRatio",
    group: "triggers",
    kind: "ratio",
    label: "Smart early ratio",
    description: "Fraction of the threshold at which smart triggers may fire early (0.2-1).",
    min: 0.2,
    max: 1,
    default: 0.5
  },
  {
    key: "autoReflect",
    group: "triggers",
    kind: "bool",
    label: "Auto reflect",
    description: "Reflect automatically when the pool holds enough observations.",
    default: true
  },
  int("reflectMinObservations", "triggers", "Reflect min observations", "Observations required for an automatic reflection.", 12),
  int("reflectMinHighPriority", "triggers", "Reflect min high-priority", "High-priority observations that justify an automatic reflection.", 4),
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
    description: "Used first for the observer-trigger yes/no check; chat models are the fallback. Empty = off. Needs Smart triggers = model.",
    default: [],
    modelKind: "decision"
  },
  {
    key: "smartTriageDecisionThreshold",
    group: "models",
    kind: "ratio",
    label: "Decision threshold",
    description: "Run the observer when the decision model's probability is at least this (0.5-0.95).",
    min: 0.5,
    max: 0.95,
    default: 0.6
  },
  models("strongModels", "Strong models", "Chain used for large inputs (see tier threshold)."),
  int("tierStrongAboveTokens", "models", "Strong tier above", "Input tokens above which the strong chain is used.", 30000, "tokens"),
  int("reflectStrongMinObservations", "models", "Reflect strong min observations", "Observations at which the reflector prefers strong models.", 25),
  {
    key: "dropperMode",
    group: "dropper",
    kind: "enum",
    label: "Dropper mode",
    description: "prune: drop by rule. auto: let a model choose what to drop.",
    options: ["prune", "auto"],
    default: "auto"
  },
  {
    key: "injectionBudgetRatio",
    group: "injection",
    kind: "ratio",
    label: "Injection budget ratio",
    description: "Share of the model context window memory may occupy (0-1).",
    default: 0.5
  },
  int("injectionFallbackTokens", "injection", "Injection fallback", "Token budget when the context window is unknown.", 6000, "tokens"),
  int("observerChunkMaxTokens", "timing", "Observer chunk max", "Max conversation tokens per observer call.", 40000, "tokens"),
  int("reflectorInputMaxTokens", "timing", "Reflector input max", "Max input tokens per reflector call.", 80000, "tokens"),
  int("dropperInputMaxTokens", "timing", "Dropper input max", "Max input tokens per dropper call.", 80000, "tokens"),
  int("cooldownHours", "timing", "Model cooldown", "How long a failing model is skipped.", 1, "hours"),
  int("cooldownMinutesTransient", "timing", "Transient cooldown", "How long a model with a transient failure is skipped.", 5, "min"),
  int("retryGateMs", "timing", "Retry gate", "Minimum gap between retries of a stage.", 30000, "ms"),
  {
    ...int("idleCompactMinutes", "timing", "Idle compact", "Idle minutes before compaction is prepared (max 35791). Keep it below OpenCode's experimental.location_idle_timeout (default 60 min): that unloads plugins and can cancel a running compaction.", 55, "min"),
    max: IDLE_COMPACT_MAX
  },
  int("flushTimeoutMs", "timing", "Flush timeout", "Max wait for a flush before compaction.", 45000, "ms"),
  int("flushMinTokens", "timing", "Flush min tokens", "Minimum unobserved tokens worth flushing.", 1000, "tokens"),
  int("generateTimeoutMs", "timing", "Generate timeout", "Timeout of one model call.", 120000, "ms")
];
var FIELD_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));
var CONFIG_KEYS = FIELDS.map((f) => f.key);
var BUILTIN_DEFAULTS = Object.freeze(Object.fromEntries(FIELDS.map((f) => [f.key, f.default])));
var INT_MAX = 2147483647;
var MODELS_MAX = 16;
var MODEL_PATTERN = /^[A-Za-z0-9][\w.-]*\/[^\s/][^\s]*$/;
var MODEL_LENGTH_MAX = 200;
function validateField(key, raw) {
  const spec = FIELD_BY_KEY.get(key);
  if (!spec)
    return { ok: false, error: `unknown key "${key}"` };
  switch (spec.kind) {
    case "bool":
      return typeof raw === "boolean" ? { ok: true, value: raw } : { ok: false, error: "must be true or false" };
    case "int":
      const intMax = spec.max ?? INT_MAX;
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > intMax) {
        return { ok: false, error: `must be an integer between 0 and ${intMax}` };
      }
      return { ok: true, value: raw };
    case "ratio":
      const lo = spec.min ?? 0;
      const hi = spec.max ?? 1;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < lo || raw > hi) {
        return { ok: false, error: `must be a number between ${lo} and ${hi}` };
      }
      return { ok: true, value: raw };
    case "enum":
      if (typeof raw === "string" && spec.options?.includes(raw))
        return { ok: true, value: raw };
      return { ok: false, error: `must be one of: ${(spec.options ?? []).join(", ")}` };
    case "models": {
      if (!Array.isArray(raw))
        return { ok: false, error: "must be a list of provider/model strings" };
      if (raw.length > MODELS_MAX)
        return { ok: false, error: `at most ${MODELS_MAX} models` };
      const out = [];
      for (const item of raw) {
        if (typeof item !== "string")
          return { ok: false, error: "every entry must be a string" };
        const model = item.trim();
        if (model.length > MODEL_LENGTH_MAX || !MODEL_PATTERN.test(model)) {
          return { ok: false, error: `"${item}" is not a provider/model string` };
        }
        if (out.includes(model))
          return { ok: false, error: `duplicate model "${model}"` };
        out.push(model);
      }
      return { ok: true, value: out };
    }
  }
}
var RECENT_LIMIT_KEY = "recentLimit";
var RECENT_LIMIT_MIN = 3;
var RECENT_LIMIT_MAX = 200;
var RECENT_LIMIT_DEFAULT = 10;
var RECENT_LIMIT_SPEC = {
  key: RECENT_LIMIT_KEY,
  group: "memory",
  kind: "int",
  label: "Recent items shown",
  description: `How many observations/reflections the status card and the page lists show before "Show more" (${RECENT_LIMIT_MIN}-${RECENT_LIMIT_MAX}).`,
  default: RECENT_LIMIT_DEFAULT
};

// service/config.ts
var CONFIG_FILE = "config.json";
var EFFECTIVE_FILE = "effective-config.json";

class ConfigError extends Error {
  status;
  fields;
  constructor(status, message, fields) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function pickValid(source) {
  const out = {};
  if (!isRecord(source))
    return out;
  for (const key of CONFIG_KEYS) {
    if (!(key in source))
      continue;
    const result = validateField(key, source[key]);
    if (result.ok)
      out[key] = result.value;
  }
  return out;
}

class ConfigStore {
  root;
  file;
  effectiveFile;
  constructor(root) {
    this.root = root;
    this.file = path.join(root, CONFIG_FILE);
    this.effectiveFile = path.join(root, EFFECTIVE_FILE);
  }
  readDoc() {
    let text;
    try {
      text = fs.readFileSync(this.file, "utf-8");
    } catch (error) {
      if (error.code === "ENOENT")
        return { doc: null, error: null };
      return { doc: null, error: `cannot read ${CONFIG_FILE}: ${error.message}` };
    }
    try {
      const parsed = JSON.parse(text);
      if (!isRecord(parsed))
        return { doc: null, error: `${CONFIG_FILE} is not a JSON object` };
      return { doc: parsed, error: null };
    } catch {
      return { doc: null, error: `${CONFIG_FILE} is not valid JSON` };
    }
  }
  readEffective() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.effectiveFile, "utf-8"));
    } catch {
      return null;
    }
    if (!isRecord(parsed) || !isRecord(parsed.effective) || !isRecord(parsed.defaults))
      return null;
    const envOverrides = {};
    if (isRecord(parsed.envOverrides)) {
      for (const [key, name] of Object.entries(parsed.envOverrides)) {
        if (FIELD_BY_KEY.has(key) && typeof name === "string")
          envOverrides[key] = name.slice(0, 80);
      }
    }
    return {
      defaults: { ...BUILTIN_DEFAULTS, ...pickValid(parsed.defaults) },
      effective: pickValid(parsed.effective),
      envOverrides,
      updatedAt: typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
      compactionConflict: parsed.compactionConflict === true,
      compactionAutoUnknown: parsed.compactionAutoUnknown === true,
      hostCompactionAuto: typeof parsed.hostCompactionAuto === "boolean" ? parsed.hostCompactionAuto : null
    };
  }
  getConfig() {
    const { doc, error } = this.readDoc();
    const file = pickValid(doc);
    const reported = this.readEffective();
    const defaults = reported?.defaults ?? { ...BUILTIN_DEFAULTS };
    const effective = reported ? { ...defaults, ...reported.effective } : { ...defaults, ...file };
    return {
      ok: true,
      root: this.root,
      defaults,
      file,
      effective,
      envOverrides: reported?.envOverrides ?? {},
      pluginReported: reported !== null,
      pluginUpdatedAt: reported?.updatedAt ?? null,
      fileError: error,
      compactionConflict: reported?.compactionConflict ?? false,
      compactionAutoUnknown: reported?.compactionAutoUnknown ?? false,
      hostCompactionAuto: reported?.hostCompactionAuto ?? null
    };
  }
  update(body) {
    if (!isRecord(body))
      throw new ConfigError(400, "body must be a JSON object");
    const extra = Object.keys(body).filter((k) => k !== "set" && k !== "unset");
    if (extra.length > 0)
      throw new ConfigError(400, `unknown body fields: ${extra.join(", ")}`);
    const set = body.set === undefined ? {} : body.set;
    const unset = body.unset === undefined ? [] : body.unset;
    if (!isRecord(set))
      throw new ConfigError(400, '"set" must be an object');
    if (!Array.isArray(unset) || unset.some((k) => typeof k !== "string")) {
      throw new ConfigError(400, '"unset" must be an array of keys');
    }
    const unsetKeys = unset;
    const problems = {};
    for (const key of [...Object.keys(set), ...unsetKeys]) {
      if (!FIELD_BY_KEY.has(key))
        problems[key] = "unknown key";
    }
    const normalized = {};
    for (const [key, value] of Object.entries(set)) {
      if (problems[key])
        continue;
      const result = validateField(key, value);
      if (result.ok)
        normalized[key] = result.value;
      else
        problems[key] = result.error;
    }
    for (const key of unsetKeys) {
      if (key in set)
        problems[key] = "key is both set and unset";
    }
    if (Object.keys(problems).length > 0) {
      throw new ConfigError(400, `invalid config: ${Object.entries(problems).map(([k, v]) => `${k} ${v}`).join("; ")}`, problems);
    }
    if (Object.keys(normalized).length === 0 && unsetKeys.length === 0) {
      throw new ConfigError(400, "nothing to change: provide set and/or unset");
    }
    const locked = this.readEffective()?.envOverrides ?? {};
    const lockedHits = Object.keys(normalized).filter((k) => (k in locked));
    if (lockedHits.length > 0) {
      const fields = Object.fromEntries(lockedHits.map((k) => [k, `locked by env ${locked[k]}`]));
      throw new ConfigError(409, `locked by environment: ${lockedHits.join(", ")}`, fields);
    }
    const { doc, error } = this.readDoc();
    if (error)
      throw new ConfigError(409, `${error}; reset all settings to repair`);
    const next = { ...doc ?? {}, version: 1 };
    for (const key of unsetKeys)
      delete next[key];
    Object.assign(next, normalized);
    this.writeDoc(next);
    return this.getConfig();
  }
  reset(body) {
    if (!isRecord(body))
      throw new ConfigError(400, "body must be a JSON object");
    const extra = Object.keys(body).filter((k) => k !== "keys");
    if (extra.length > 0)
      throw new ConfigError(400, `unknown body fields: ${extra.join(", ")}`);
    const keys = body.keys;
    if (keys !== undefined && (!Array.isArray(keys) || keys.some((k) => typeof k !== "string"))) {
      throw new ConfigError(400, '"keys" must be an array of keys');
    }
    const targets = keys === undefined || keys.length === 0 ? CONFIG_KEYS : keys;
    const unknown = targets.filter((k) => !FIELD_BY_KEY.has(k));
    if (unknown.length > 0) {
      throw new ConfigError(400, `unknown keys: ${unknown.join(", ")}`, Object.fromEntries(unknown.map((k) => [k, "unknown key"])));
    }
    const { doc, error } = this.readDoc();
    const resettingAll = keys === undefined || keys.length === 0;
    if (error && !resettingAll)
      throw new ConfigError(409, `${error}; reset all settings to repair`);
    const next = { ...doc ?? {}, version: 1 };
    for (const key of targets)
      delete next[key];
    this.writeDoc(next);
    return this.getConfig();
  }
  writeDoc(doc) {
    const { version: _version, ...rest } = doc;
    const body = `${JSON.stringify({ version: 1, ...rest }, null, 2)}
`;
    const tmp = path.join(this.root, `.${CONFIG_FILE}.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.mkdirSync(this.root, { recursive: true });
      fs.writeFileSync(tmp, body, { encoding: "utf-8", mode: 420 });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
      throw new ConfigError(500, `could not write ${CONFIG_FILE}: ${error.message}`);
    }
  }
}

// service/memory-ops.ts
import { randomUUID } from "node:crypto";
import * as fs2 from "node:fs";
import * as path2 from "node:path";
var OPS_MAX = 20;
var TEXT_MAX = 2000;
var FAILED_MAX = 20;
var ID_MAX = 200;
var SCAN_MAX = 500;
var FILE_READ_MAX = 128 * 1024;
var OPS_SESSION_ID = /^ses_[A-Za-z0-9]+$/;
var INBOX_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.json$/;
var OPS = ["pin", "unpin", "remove", "restore", "add", "edit"];
var PRIORITIES = ["high", "medium", "low"];
function isOpsSessionId(value) {
  return typeof value === "string" && OPS_SESSION_ID.test(value);
}
function bad(message) {
  throw new ConfigError(400, message);
}
function validateOp(raw, index) {
  const at = `ops[${index}]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    bad(`${at} must be an object`);
  const r = raw;
  const op = OPS.find((name) => name === r.op);
  if (!op)
    bad(`${at}.op must be one of: ${OPS.join(", ")}`);
  const out = { op };
  if (r.targetId !== undefined) {
    if (typeof r.targetId !== "string" || r.targetId.trim() === "" || r.targetId.length > ID_MAX) {
      bad(`${at}.targetId must be a non-empty string`);
    }
    out.targetId = r.targetId;
  }
  if (r.text !== undefined) {
    if (typeof r.text !== "string")
      bad(`${at}.text must be a string`);
    const text = r.text.trim();
    if (text.length < 1 || text.length > TEXT_MAX)
      bad(`${at}.text must be 1-${TEXT_MAX} characters`);
    out.text = text;
  }
  if (r.priority !== undefined) {
    const priority = PRIORITIES.find((p) => p === r.priority);
    if (!priority)
      bad(`${at}.priority must be high, medium or low`);
    out.priority = priority;
  }
  if (r.pinned !== undefined) {
    if (typeof r.pinned !== "boolean")
      bad(`${at}.pinned must be true or false`);
    out.pinned = r.pinned;
  }
  if (op !== "add" && out.targetId === undefined)
    bad(`${at}.targetId is required for ${op}`);
  if (op === "add" && out.text === undefined)
    bad(`${at}.text is required for add`);
  if (op === "edit" && out.text === undefined && out.priority === undefined) {
    bad(`${at} edit needs text and/or priority`);
  }
  return out;
}
function validateOps(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    bad("body must be an object");
  const { sessionId, ops } = body;
  if (!isOpsSessionId(sessionId))
    bad("sessionId must look like ses_XXXX");
  if (!Array.isArray(ops) || ops.length === 0)
    bad("ops must be a non-empty array");
  if (ops.length > OPS_MAX)
    bad(`at most ${OPS_MAX} ops per request`);
  return { sessionId, ops: ops.map((op, i) => validateOp(op, i)) };
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readSmallJson(file) {
  try {
    const stat = fs2.statSync(file);
    if (!stat.isFile() || stat.size > FILE_READ_MAX)
      return null;
    const parsed = JSON.parse(fs2.readFileSync(file, "utf-8"));
    return isRecord2(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

class Inbox {
  root;
  seq = 0;
  constructor(root) {
    this.root = root;
  }
  get dir() {
    return path2.join(this.root, "inbox");
  }
  get failedDir() {
    return path2.join(this.dir, "failed");
  }
  write(sessionId, ops) {
    fs2.mkdirSync(this.dir, { recursive: true });
    const ids = [];
    const written = [];
    try {
      for (const op of ops) {
        const id = randomUUID();
        const name = `${Date.now()}-${String(++this.seq).padStart(6, "0")}-${id}.json`;
        const final = path2.join(this.dir, name);
        const temp = `${final}.tmp`;
        const content = { version: 1, id, sessionId, ...op };
        fs2.writeFileSync(temp, JSON.stringify(content), { flag: "wx" });
        fs2.renameSync(temp, final);
        written.push(final);
        ids.push(id);
      }
    } catch (error) {
      for (const file of written)
        fs2.rmSync(file, { force: true });
      throw new ConfigError(500, `could not write inbox: ${error instanceof Error ? error.message : String(error)}`);
    }
    return ids;
  }
  state(sessionId) {
    const out = { pendingOps: 0, failedOps: [] };
    let names = [];
    try {
      names = fs2.readdirSync(this.dir);
    } catch {
      return out;
    }
    for (const name of names.slice(0, SCAN_MAX)) {
      if (!name.endsWith(".json"))
        continue;
      const content = readSmallJson(path2.join(this.dir, name));
      if (content && content.sessionId === sessionId)
        out.pendingOps++;
    }
    let failed = [];
    try {
      failed = fs2.readdirSync(this.failedDir).filter((n) => n.endsWith(".json")).sort().reverse();
    } catch {
      return out;
    }
    for (const name of failed.slice(0, SCAN_MAX)) {
      if (out.failedOps.length >= FAILED_MAX)
        break;
      const content = readSmallJson(path2.join(this.failedDir, name));
      if (!content || content.sessionId !== sessionId)
        continue;
      out.failedOps.push({
        file: name,
        error: typeof content.error === "string" ? content.error.slice(0, 500) : "unknown error",
        op: typeof content.op === "string" ? content.op.slice(0, 20) : "",
        targetId: typeof content.targetId === "string" ? content.targetId.slice(0, ID_MAX) : ""
      });
    }
    return out;
  }
  dismiss(file) {
    if (typeof file !== "string" || !INBOX_FILE.test(file) || file.includes("..") || path2.basename(file) !== file) {
      bad("file must be a plain inbox/failed file name");
    }
    const target = path2.join(this.failedDir, file);
    try {
      if (!fs2.lstatSync(target).isFile())
        return false;
    } catch {
      return false;
    }
    fs2.rmSync(target, { force: true });
    return true;
  }
}

// service/models.ts
import * as fs3 from "node:fs";
import * as path3 from "node:path";
var MODELS_FILE = "models.json";
var MODELS_FILE_MAX_BYTES = 4 * 1024 * 1024;
var PROVIDERS_MAX = 300;
var MODELS_PER_PROVIDER_MAX = 3000;
var ID_MAX2 = 300;
var VARIANTS_MAX = 50;
function unavailable(reason) {
  return { available: false, updatedAt: null, providers: [], reason };
}
function text(raw, max = ID_MAX2) {
  if (typeof raw !== "string")
    return null;
  const value = raw.trim();
  return value.length > 0 && value.length <= max ? value : null;
}
function count(raw) {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : undefined;
}
function sanitizeModel(raw) {
  if (typeof raw !== "object" || raw === null)
    return null;
  const record = raw;
  const id = text(record.id);
  if (!id)
    return null;
  const model = { id, name: text(record.name) ?? id };
  const context = count(record.context);
  const output = count(record.output);
  if (context !== undefined)
    model.context = context;
  if (output !== undefined)
    model.output = output;
  if (typeof record.enabled === "boolean")
    model.enabled = record.enabled;
  if (record.kind === "decision")
    model.kind = "decision";
  if (Array.isArray(record.variants)) {
    const variants = record.variants.map((v) => text(v)).filter((v) => v !== null);
    if (variants.length > 0)
      model.variants = [...new Set(variants)].slice(0, VARIANTS_MAX);
  }
  return model;
}
function sanitizeProvider(raw) {
  if (typeof raw !== "object" || raw === null)
    return null;
  const record = raw;
  const id = text(record.id);
  if (!id || !Array.isArray(record.models))
    return null;
  const seen = new Set;
  const models2 = [];
  for (const item of record.models.slice(0, MODELS_PER_PROVIDER_MAX)) {
    const model = sanitizeModel(item);
    if (!model || seen.has(model.id))
      continue;
    seen.add(model.id);
    models2.push(model);
  }
  return { id, name: text(record.name) ?? id, connected: record.connected === true, models: models2 };
}
function parseModelsCatalog(textContent) {
  let parsed;
  try {
    parsed = JSON.parse(textContent);
  } catch {
    return unavailable("models.json is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return unavailable("models.json is malformed");
  }
  const record = parsed;
  if (record.version !== 1 || !Array.isArray(record.providers))
    return unavailable("models.json is malformed");
  const seen = new Set;
  const providers = [];
  for (const item of record.providers.slice(0, PROVIDERS_MAX)) {
    const provider = sanitizeProvider(item);
    if (!provider || seen.has(provider.id))
      continue;
    seen.add(provider.id);
    providers.push(provider);
  }
  const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : null;
  return { available: true, updatedAt, providers };
}
function readModelsCatalog(root) {
  const file = path3.join(root, MODELS_FILE);
  let size;
  try {
    size = fs3.statSync(file).size;
  } catch {
    return unavailable("models.json has not been published yet");
  }
  if (size > MODELS_FILE_MAX_BYTES)
    return unavailable("models.json is too large");
  try {
    return parseModelsCatalog(fs3.readFileSync(file, "utf-8"));
  } catch {
    return unavailable("models.json could not be read");
  }
}

// service/stats.ts
import * as fs4 from "node:fs";
import * as os from "node:os";
import * as path4 from "node:path";
var PREVIEW_LIMIT = 20;
var DETAIL_LIMIT = 200;
var SESSION_LIST_LIMIT = 50;
var TEXT_LIMIT = 400;
var DETAIL_TEXT_LIMIT = 1000;
var SOURCE_LIMIT = 100;
var STAGES = ["observer", "reflector", "dropper"];
var RUN_STAGES = ["observer", "reflector", "dropper", "triage"];
var LAST_RUNS_MAX = 10;
var SESSION_ID = /^ses_[A-Za-z0-9_-]{1,124}$/;
function resolveRoot(env = process.env) {
  for (const key of ["OPENCHAMBER_BLACKHOLE_HOME", "BLACKHOLE_HOME"]) {
    const value = env[key];
    if (value && value.trim())
      return value;
  }
  const xdg = env.XDG_DATA_HOME;
  const base = xdg && xdg.trim() ? xdg : path4.join(os.homedir(), ".local", "share");
  return path4.join(base, "opencode", "blackhole");
}
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function cleanText(value) {
  if (typeof value !== "string")
    return null;
  const text2 = value.replace(/\s+/g, " ").trim();
  if (!text2)
    return null;
  return text2.length > TEXT_LIMIT ? `${text2.slice(0, TEXT_LIMIT - 3)}...` : text2;
}
function estimateTokens(text2) {
  return Math.ceil(text2.length / 4);
}
function parseObservations(value) {
  if (!Array.isArray(value))
    return [];
  const out = [];
  for (const raw of value) {
    if (!isRecord3(raw))
      continue;
    const text2 = typeof raw.text === "string" ? raw.text : null;
    if (text2 === null || !text2.trim())
      continue;
    const priority = raw.priority === "high" || raw.priority === "medium" || raw.priority === "low" ? raw.priority : "low";
    const removedAt = finiteNumber(raw.removedAt);
    const removedBy = typeof raw.removedBy === "string" && raw.removedBy ? raw.removedBy.slice(0, 40) : null;
    out.push({
      id: typeof raw.id === "string" ? raw.id : "",
      timestamp: finiteNumber(raw.timestamp) ?? 0,
      priority,
      text: text2,
      sourceSeqs: Array.isArray(raw.sourceSeqs) ? raw.sourceSeqs.filter((n) => typeof n === "number" && Number.isFinite(n)).slice(0, SOURCE_LIMIT) : [],
      pinned: raw.pinned === true,
      source: raw.source === "manual" ? "manual" : "auto",
      ...removedBy ? { removedBy } : {},
      ...removedAt !== null ? { removedAt } : {}
    });
  }
  return out;
}
function parseReflections(value) {
  if (!Array.isArray(value))
    return [];
  const out = [];
  for (const raw of value) {
    if (!isRecord3(raw))
      continue;
    const text2 = typeof raw.text === "string" ? raw.text : null;
    if (text2 === null || !text2.trim())
      continue;
    out.push({
      id: typeof raw.id === "string" ? raw.id : "",
      timestamp: finiteNumber(raw.timestamp) ?? 0,
      text: text2,
      sourceIds: Array.isArray(raw.sourceIds) ? raw.sourceIds.filter((v) => typeof v === "string").slice(0, SOURCE_LIMIT) : []
    });
  }
  return out;
}
function parseLedger(value) {
  if (!isRecord3(value))
    return null;
  const cursors = [];
  if (isRecord3(value.cursors)) {
    for (const stage of STAGES) {
      const raw = value.cursors[stage];
      if (!isRecord3(raw))
        continue;
      const seq = finiteNumber(raw.seq);
      if (seq === null)
        continue;
      cursors.push({ stage, seq, state: typeof raw.state === "string" ? raw.state : "unknown" });
    }
  }
  const archivedItems = parseObservations(value.archived);
  return {
    observations: parseObservations(value.observations),
    archived: archivedItems.length,
    archivedItems,
    reflections: parseReflections(value.reflections),
    cursors
  };
}
function parseAutoCompaction(value) {
  if (!isRecord3(value))
    return null;
  const at = finiteNumber(value.at);
  const thresholdPct = finiteNumber(value.thresholdPct);
  if (at === null || thresholdPct === null || !isRecord3(value.idle))
    return null;
  const mode = value.mode === "blackhole" ? "blackhole" : value.mode === "native" ? "native" : null;
  if (!mode)
    return null;
  const dueAt = finiteNumber(value.idle.dueAt);
  const off = cleanText(value.idle.off)?.slice(0, 120) ?? null;
  let context = null;
  if (isRecord3(value.context)) {
    const measured = finiteNumber(value.context.measured);
    const limit = finiteNumber(value.context.limit);
    if (measured !== null && limit !== null && limit > 0 && measured >= 0)
      context = { measured, limit };
  }
  return { at, mode, thresholdPct, owned: value.owned === true, idle: { dueAt, off: dueAt === null ? off ?? "unknown" : null }, context };
}
function parseState(value) {
  const state = {
    autoCompaction: null,
    memory: null,
    lastCompactionAt: null,
    lastFreedTokens: null,
    injected: false,
    idleCompactedAt: null,
    lastCompactionFailure: null,
    lastRuns: []
  };
  if (!isRecord3(value))
    return state;
  if (typeof value.memory === "boolean")
    state.memory = value.memory;
  state.lastCompactionAt = finiteNumber(value.lastCompactionAt);
  state.lastFreedTokens = finiteNumber(value.lastFreedTokens);
  state.injected = typeof value.injectedHash === "string" && value.injectedHash.length > 0;
  state.idleCompactedAt = finiteNumber(value.idleCompactedAt);
  state.autoCompaction = parseAutoCompaction(value.autoCompaction);
  state.lastRuns = parseLastRuns(value.lastRuns);
  const failure = value.lastCompactionFailure;
  if (isRecord3(failure)) {
    const at = finiteNumber(failure.at);
    const error = cleanText(failure.error);
    if (at !== null && error)
      state.lastCompactionFailure = { at, error: error.slice(0, 300) };
  }
  return state;
}
function parseLastRuns(value) {
  if (!Array.isArray(value))
    return [];
  const out = [];
  for (const raw of value) {
    if (!isRecord3(raw))
      continue;
    const stage = RUN_STAGES.find((s) => s === raw.stage);
    const at = finiteNumber(raw.at);
    if (!stage || at === null)
      continue;
    const run = {
      stage,
      at,
      reason: cleanText(raw.reason)?.slice(0, 80) ?? "",
      model: cleanText(raw.model)?.slice(0, 200) ?? "",
      ok: raw.ok === true
    };
    const engine = cleanText(raw.engine)?.slice(0, 200);
    if (engine)
      run.engine = engine;
    const probability = finiteNumber(raw.probability);
    if (probability !== null && probability >= 0 && probability <= 1)
      run.probability = probability;
    out.push(run);
  }
  out.sort((a, b) => b.at - a.at);
  return out.slice(0, LAST_RUNS_MAX);
}
function parseCooldowns(value, now) {
  if (!isRecord3(value))
    return [];
  const out = [];
  for (const [key, raw] of Object.entries(value)) {
    if (!isRecord3(raw) || typeof raw.until !== "string")
      continue;
    const until = Date.parse(raw.until);
    if (!Number.isFinite(until) || until <= now)
      continue;
    const stage = STAGES.find((s) => s === raw.stage) ?? "observer";
    out.push({
      key,
      stage,
      until: new Date(until).toISOString(),
      reason: cleanText(raw.reason) ?? ""
    });
  }
  out.sort((a, b) => Date.parse(a.until) - Date.parse(b.until));
  return out;
}

class StatsStore {
  root;
  cache = new Map;
  inbox;
  constructor(root = resolveRoot()) {
    this.root = root;
    this.inbox = new Inbox(root);
  }
  readJson(file, parse) {
    let stat;
    try {
      stat = fs4.statSync(file);
    } catch {
      this.cache.delete(file);
      return;
    }
    if (!stat.isFile())
      return;
    const cached = this.cache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }
    try {
      const value = parse(JSON.parse(fs4.readFileSync(file, "utf-8")));
      this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
      return value;
    } catch {
      this.cache.delete(file);
      return;
    }
  }
  readLedger(sessionId) {
    const ledger = this.readJson(path4.join(this.root, sessionId, "ledger.json"), (raw) => parseLedger(raw));
    return ledger ?? undefined;
  }
  listSessionIds() {
    try {
      return fs4.readdirSync(this.root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && SESSION_ID.test(entry.name)).map((entry) => entry.name);
    } catch {
      return [];
    }
  }
  sessionReport(sessionId, detail) {
    if (!SESSION_ID.test(sessionId))
      return null;
    const ledger = this.readLedger(sessionId);
    const state = this.readJson(path4.join(this.root, sessionId, "state.json"), (raw) => parseState(raw)) ?? parseState(null);
    if (!ledger && !fs4.existsSync(path4.join(this.root, sessionId, "state.json")))
      return null;
    const observations = ledger?.observations ?? [];
    const reflections = ledger?.reflections ?? [];
    const byPriority = { high: 0, medium: 0, low: 0 };
    let observationTokens = 0;
    for (const o of observations) {
      byPriority[o.priority]++;
      observationTokens += estimateTokens(o.text);
    }
    let reflectionTokens = 0;
    for (const r of reflections)
      reflectionTokens += estimateTokens(r.text);
    const sorted = (items) => [...items].sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.timestamp - a.timestamp);
    const newestFirst = (items) => sorted(items).slice(0, PREVIEW_LIMIT);
    const newest = (items) => sorted(items).slice(0, DETAIL_LIMIT);
    const inbox = this.inbox.state(sessionId);
    const detailText = (text2) => {
      const clean = text2.replace(/\s+/g, " ").trim();
      return clean.length > DETAIL_TEXT_LIMIT ? `${clean.slice(0, DETAIL_TEXT_LIMIT - 3)}...` : clean;
    };
    return {
      id: sessionId,
      hasLedger: Boolean(ledger),
      observationCount: observations.length,
      byPriority,
      reflectionCount: reflections.length,
      archivedCount: ledger?.archived ?? 0,
      observationTokens,
      reflectionTokens,
      cursors: ledger?.cursors ?? [],
      ...state,
      pendingOps: inbox.pendingOps,
      failedOps: inbox.failedOps,
      observations: newestFirst(observations).map((o) => ({ ...o, text: cleanText(o.text) ?? "" })),
      reflections: newestFirst(reflections).map((r) => ({ ...r, text: cleanText(r.text) ?? "" })),
      ...detail ? {
        items: {
          observations: newest(observations).map((o) => ({ ...o, text: detailText(o.text) })),
          reflections: newest(reflections).map((r) => ({ ...r, text: detailText(r.text) })),
          archived: newest(ledger?.archivedItems ?? []).map((o) => ({ ...o, text: detailText(o.text) }))
        }
      } : {}
    };
  }
  getStats(sessionId, now = Date.now(), detail = false) {
    let rootMissing = false;
    try {
      rootMissing = !fs4.statSync(this.root).isDirectory();
    } catch {
      rootMissing = true;
    }
    const allTime = { sessions: 0, observations: 0, reflections: 0, archived: 0, cooldowns: [], sessionList: [] };
    if (!rootMissing) {
      for (const id of this.listSessionIds()) {
        const ledger = this.readLedger(id);
        if (!ledger)
          continue;
        let updatedAt = 0;
        try {
          updatedAt = Math.round(fs4.statSync(path4.join(this.root, id, "ledger.json")).mtimeMs);
        } catch {}
        allTime.sessionList.push({
          id,
          observations: ledger.observations.length,
          reflections: ledger.reflections.length,
          archived: ledger.archived,
          updatedAt
        });
        allTime.sessions++;
        allTime.observations += ledger.observations.length;
        allTime.reflections += ledger.reflections.length;
        allTime.archived += ledger.archived;
      }
      const rawCooldowns = this.readJson(path4.join(this.root, "cooldowns.json"), (raw) => raw);
      allTime.cooldowns = rawCooldowns === undefined ? [] : parseCooldowns(rawCooldowns, now);
      allTime.sessionList.sort((a, b) => b.updatedAt - a.updatedAt);
      allTime.sessionList = allTime.sessionList.slice(0, SESSION_LIST_LIMIT);
    }
    const inbox = sessionId && SESSION_ID.test(sessionId) ? this.inbox.state(sessionId) : { pendingOps: 0, failedOps: [] };
    return {
      ok: true,
      root: this.root,
      rootMissing,
      session: sessionId && !rootMissing ? this.sessionReport(sessionId, detail) : null,
      pendingOps: inbox.pendingOps,
      failedOps: inbox.failedOps,
      allTime
    };
  }
}

// service/main.ts
var BODY_MAX = 64 * 1024;
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT || process.env.OPENCHAMBER_AGENT_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN || process.env.OPENCHAMBER_AGENT_TOKEN || "";
if (!Number.isInteger(port) || port <= 0 || !token) {
  console.error("[oc-blackhole] OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var root = resolveRoot();
var store = new StatsStore(root);
var configStore = new ConfigStore(root);
var inbox = new Inbox(root);
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_MAX) {
        reject(new ConfigError(413, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      const text2 = Buffer.concat(chunks).toString("utf-8");
      if (!text2.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text2));
      } catch {
        reject(new ConfigError(400, "body is not valid JSON"));
      }
    });
  });
}
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}
var server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/stats") {
      const session = (url.searchParams.get("session") ?? "").trim() || null;
      const detail = url.searchParams.get("detail") === "1";
      sendJson(res, 200, store.getStats(session, Date.now(), detail));
      return;
    }
    if (req.method === "GET" && url.pathname === "/models") {
      sendJson(res, 200, readModelsCatalog(root));
      return;
    }
    if (req.method === "GET" && url.pathname === "/config") {
      sendJson(res, 200, configStore.getConfig());
      return;
    }
    if (req.method === "POST" && url.pathname === "/config") {
      sendJson(res, 200, configStore.update(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/config/reset") {
      sendJson(res, 200, configStore.reset(await readBody(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/memory/ops") {
      const { sessionId, ops } = validateOps(await readBody(req));
      sendJson(res, 200, { ok: true, ids: inbox.write(sessionId, ops) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/memory/ops/dismiss") {
      const body = await readBody(req);
      const file = typeof body === "object" && body !== null ? body.file : undefined;
      sendJson(res, 200, { ok: true, removed: inbox.dismiss(file) });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  } catch (error) {
    if (error instanceof ConfigError) {
      sendJson(res, error.status, { error: error.message, ...error.fields ? { fields: error.fields } : {} });
      return;
    }
    sendJson(res, 500, {
      error: error instanceof Error ? error.message : String(error)
    });
  }
});
server.listen(port, "127.0.0.1", () => {
  console.log(`[oc-blackhole] listening on 127.0.0.1:${port} (root: ${store.root})`);
});
