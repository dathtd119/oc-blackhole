// Model catalog export: <root>/models.json (atomic temp+rename) built from OpenCode's provider.list /
// model.list payloads so a UI can offer a model picker. Pure builder + a small refresher (setup, then
// every 10 min). Only whitelisted fields are copied (never settings/headers/body/keys/base URLs).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blackholeRoot } from "./ledger.ts";

export const CATALOG_REFRESH_MS = 10 * 60 * 1000;
export const CATALOG_WARMUPS_MS = [20_000, 90_000];
export const MAX_PROVIDERS = 200;
export const MAX_MODELS = 2000;
export const MAX_VARIANTS = 32;

export const modelsPath = (root: string = blackholeRoot()) => join(root, "models.json");

export interface CatalogModel {
  id: string;
  name: string;
  context?: number;
  output?: number;
  enabled: boolean;
  variants?: string[];
  /** Present only for decision models (host model type "decision"); omitted for chat. */
  kind?: "decision";
}
export interface CatalogProvider {
  id: string;
  name: string;
  connected: boolean;
  models: CatalogModel[];
}
export interface Catalog {
  version: 1;
  updatedAt: number;
  providers: CatalogProvider[];
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const posNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
/** Accept `[...]`, `{data:[...]}` or a SDK result `{data:{data:[...]}}`. */
const rows = (payload: unknown): unknown[] => {
  if (Array.isArray(payload)) return payload;
  if (isObj(payload)) return rows(payload.data);
  return [];
};

/**
 * Pure: provider.list + model.list payloads -> file shape. `pinned` ("provider/model" refs, e.g. the default
 * chains and configured models) are kept when the size cap truncates, and never invented when absent.
 * A provider is `connected` when its activation is not "disabled" and it has at least one model in the list.
 */
export function buildCatalog(providersPayload: unknown, modelsPayload: unknown, opts: { pinned?: string[]; now?: number } = {}): Catalog {
  const pinned = new Set(opts.pinned ?? []);
  const provs = new Map<string, { name: string; disabled: boolean }>();
  for (const p of rows(providersPayload)) {
    if (!isObj(p)) continue;
    const id = str(p.id);
    if (!id) continue;
    const disabled = p.activation === "disabled";
    const prev = provs.get(id);
    // the same provider from several locations is usable when any location has it enabled
    if (prev) prev.disabled = prev.disabled && disabled;
    else provs.set(id, { name: str(p.name) ?? id, disabled });
  }

  const byProvider = new Map<string, CatalogModel[]>();
  const seen = new Map<string, CatalogModel>();
  const all: Array<{ pid: string; model: CatalogModel; pin: boolean }> = [];
  for (const m of rows(modelsPayload)) {
    if (!isObj(m)) continue;
    const pid = str(m.providerID);
    const id = str(m.id) ?? str(m.modelID);
    if (!pid || !id) continue;
    const dup = seen.get(`${pid}/${id}`);
    if (dup) {
      // the same model in both lists keeps its first (chat) entry, unless the later row is decision-typed
      if (m.type === "decision") dup.kind = "decision";
      continue;
    }
    const model: CatalogModel = { id, name: str(m.name) ?? id, enabled: m.enabled !== false };
    if (m.type === "decision") model.kind = "decision";
    seen.set(`${pid}/${id}`, model);
    const context = posNum(m.limit?.context);
    const output = posNum(m.limit?.output);
    if (context !== undefined) model.context = context;
    if (output !== undefined) model.output = output;
    if (Array.isArray(m.variants)) {
      const v = [...new Set(m.variants.map((x: unknown) => (typeof x === "string" ? str(x) : isObj(x) ? str(x.id) : undefined)).filter((x: string | undefined): x is string => !!x))].slice(0, MAX_VARIANTS);
      if (v.length) model.variants = v;
    }
    all.push({ pid, model, pin: pinned.has(`${pid}/${id}`) });
  }
  // size cap: pinned first, then API order
  const kept = all.length <= MAX_MODELS ? all : [...all.filter((x) => x.pin), ...all.filter((x) => !x.pin)].slice(0, MAX_MODELS);
  for (const { pid, model } of kept) {
    const list = byProvider.get(pid) ?? [];
    list.push(model);
    byProvider.set(pid, list);
  }

  const ids = new Set([...provs.keys(), ...byProvider.keys()]);
  const out: CatalogProvider[] = [...ids].map((id) => {
    const info = provs.get(id);
    const models = (byProvider.get(id) ?? []).sort((a, b) => a.id.localeCompare(b.id));
    return { id, name: info?.name ?? id, connected: !info?.disabled && models.length > 0, models };
  });
  out.sort((a, b) => Number(b.connected) - Number(a.connected) || a.id.localeCompare(b.id));
  return { version: 1, updatedAt: opts.now ?? Date.now(), providers: out.slice(0, MAX_PROVIDERS) };
}

/** Content identity ignoring `updatedAt`. */
export const catalogSig = (c: Pick<Catalog, "version" | "providers">): string => JSON.stringify({ version: c.version, providers: c.providers });

export interface CatalogSource {
  providers(): Promise<unknown>;
  models(): Promise<unknown>;
  /** Decision-type models (host lists only chat by default); optional, failures are ignored. */
  decisionModels?(): Promise<unknown>;
}

/** Fetches, builds and writes models.json; never throws out of refresh(). */
export class CatalogWriter {
  private sig = "";
  private timer?: ReturnType<typeof setInterval>;
  private disposed = false;
  private busy = false;
  private warmups: ReturnType<typeof setTimeout>[] = [];

  constructor(
    private readonly source: CatalogSource,
    private readonly pinned: () => string[],
    private readonly log: (m: string) => void = () => {},
    private readonly root: () => string = blackholeRoot,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns "written" | "unchanged" | "error" | "skipped". */
  async refresh(): Promise<"written" | "unchanged" | "error" | "skipped"> {
    if (this.disposed || this.busy) return "skipped";
    this.busy = true;
    try {
      const [p, m, d] = await Promise.all([
        this.source.providers(),
        this.source.models(),
        // decision models are best-effort: a host without type filtering just yields no decision rows
        Promise.resolve()
          .then(() => this.source.decisionModels?.())
          .catch(() => undefined),
      ]);
      const cat = buildCatalog(p, [...rows(m), ...rows(d)], { pinned: this.pinned(), now: this.now() });
      const sig = catalogSig(cat);
      if (sig === this.sig) return "unchanged";
      const root = this.root();
      const path = modelsPath(root);
      if (!this.sig) {
        // first write after start: skip when the file on disk already has this content
        try {
          const old = JSON.parse(readFileSync(path, "utf-8"));
          if (isObj(old) && old.version === 1 && Array.isArray(old.providers) && catalogSig(old as Catalog) === sig) {
            this.sig = sig;
            return "unchanged";
          }
        } catch {
          /* absent/invalid: write */
        }
      }
      mkdirSync(root, { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(cat)}\n`, "utf-8");
      renameSync(tmp, path);
      this.sig = sig;
      return "written";
    } catch (error) {
      this.log(`model catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      return "error";
    } finally {
      this.busy = false;
    }
  }

  /** Non-blocking first refresh, then every `ms`. Timer is unref'd. */
  start(ms: number = CATALOG_REFRESH_MS, warmups: number[] = CATALOG_WARMUPS_MS): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), ms);
    (this.timer as { unref?: () => void }).unref?.();
    // config-defined providers register after plugin setup: re-read soon after start, not only after `ms`
    for (const w of warmups) {
      const t = setTimeout(() => void this.refresh(), w);
      (t as { unref?: () => void }).unref?.();
      this.warmups.push(t);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const t of this.warmups) clearTimeout(t);
    this.warmups = [];
  }
}

/** GET a path on the own local server (BLACKHOLE_SERVER_URL or --port; loopback only; basic auth from env). */
export async function localGet(path: string, env: Record<string, string | undefined> = process.env, argv: string[] = process.argv): Promise<unknown> {
  let base = env.BLACKHOLE_SERVER_URL;
  if (!base) {
    const i = argv.indexOf("--port");
    const port = i >= 0 ? argv[i + 1] : undefined;
    if (!port) throw new Error("no model.list/provider.list on ctx and no server port known");
    base = `http://127.0.0.1:${port}`;
  }
  let origin: URL;
  try {
    origin = new URL(base);
  } catch {
    throw new Error("BLACKHOLE_SERVER_URL is not a valid URL");
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)) {
    throw new Error("BLACKHOLE_SERVER_URL must point at the local server (127.0.0.1, localhost or [::1])");
  }
  const headers: Record<string, string> = {};
  const pw = env.OPENCODE_SERVER_PASSWORD;
  if (pw) headers.authorization = `Basic ${Buffer.from(`${env.OPENCODE_SERVER_USERNAME ?? "opencode"}:${pw}`).toString("base64")}`;
  const res = await fetch(`${base.replace(/\/$/, "")}${path}`, { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
}

const SOURCES_KEY = Symbol.for("oc-blackhole.catalog-sources");

/**
 * OpenCode loads the plugin once per location, each ctx.provider/model.list() answering for ITS location
 * (config, policies), while only one catalog writer runs per process. The catalog is therefore built from
 * the union of every live location's source: register each ctx source here, pass compositeSource() to the writer.
 */
export function registerCatalogSource(src: CatalogSource): () => void {
  const g = globalThis as Record<symbol, unknown>;
  const set = (g[SOURCES_KEY] ??= new Set<CatalogSource>()) as Set<CatalogSource>;
  set.add(src);
  return () => void set.delete(src);
}

const mergeRows = (results: PromiseSettledResult<unknown>[]): { data: unknown[]; ok: number; err?: unknown } => {
  const data: unknown[] = [];
  let ok = 0;
  let err: unknown;
  for (const r of results) {
    if (r.status === "fulfilled") {
      ok++;
      data.push(...rows(r.value));
    } else err = r.reason;
  }
  return { data, ok, err };
};

/** Union of the given sources (dedupe happens in buildCatalog: first registered wins). Fails only when every source fails. */
export function compositeSource(list: () => CatalogSource[]): CatalogSource {
  const all = async (pick: (s: CatalogSource) => Promise<unknown> | undefined, strict: boolean): Promise<unknown> => {
    const srcs = list();
    const m = mergeRows(await Promise.allSettled(srcs.map((s) => Promise.resolve().then(() => pick(s)))));
    if (strict && m.ok === 0) throw m.err ?? new Error("no catalog source registered");
    return { data: m.data };
  };
  return {
    providers: () => all((s) => s.providers(), true),
    models: () => all((s) => s.models(), true),
    decisionModels: () => all((s) => s.decisionModels?.(), false),
  };
}

/** Composite over every source registered in this process (see registerCatalogSource). */
export function processCatalogSource(): CatalogSource {
  return compositeSource(() => [...((((globalThis as Record<symbol, unknown>)[SOURCES_KEY]) as Set<CatalogSource> | undefined) ?? [])]);
}

/**
 * Source from the plugin context: `ctx.provider.list()` / `ctx.model.list()` (same operations as
 * GET /api/provider and /api/model); falls back to HTTP against the own server when the ctx lacks them.
 */
export function catalogSourceFromCtx(
  ctx: any,
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv,
  get: typeof localGet = localGet,
): CatalogSource {
  // The HTTP routes answer for the fully loaded location (config providers such as `hosting`, all models,
  // policies applied). ctx.provider/model.list() in a plugin location can be a narrower/earlier view (observed:
  // anthropic 17 instead of 20, no config-defined provider, policy-denied provider present), so HTTP is primary
  // and ctx is only the fallback when the loopback server is unreachable.
  const dir = typeof ctx?.location?.directory === "string" && ctx.location.directory ? ctx.location.directory : undefined;
  const q = (extra = "") => {
    const parts = [extra, dir ? `location[directory]=${encodeURIComponent(dir)}` : ""].filter(Boolean);
    return parts.length ? `?${parts.join("&")}` : "";
  };
  const viaCtx = (read: (() => Promise<unknown>) | undefined, err: unknown) => (read ? read() : Promise.reject(err));
  const pick = async (path: string, ctxRead: (() => Promise<unknown>) | undefined): Promise<unknown> => {
    try {
      return await get(path, env, argv);
    } catch (error) {
      return viaCtx(ctxRead, error);
    }
  };
  return {
    providers: () => pick(`/api/provider${q()}`, typeof ctx?.provider?.list === "function" ? () => ctx.provider.list() : undefined),
    models: () => pick(`/api/model${q()}`, typeof ctx?.model?.list === "function" ? () => ctx.model.list() : undefined),
    decisionModels: () => pick(`/api/model${q("types=decision")}`, typeof ctx?.model?.list === "function" ? () => ctx.model.list({ types: ["decision"] }) : undefined),
  };
}
