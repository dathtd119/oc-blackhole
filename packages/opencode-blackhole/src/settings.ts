// Hot-reloaded settings: <root>/config.json is re-read when its mtime/size changes (stat at most every
// 2 s), merged with env + plugin options (config.ts) and mirrored to <root>/effective-config.json
// (atomic temp+rename) so a UI can show defaults, file values, effective values and env locks.

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BlackholeConfig, resolveConfig } from "./config.ts";
import { detectHostCompactionAuto } from "./hostconfig.ts";
import { blackholeRoot } from "./ledger.ts";

export const CACHE_MS = 2000;

export const configPath = (root: string = blackholeRoot()) => join(root, "config.json");
export const effectiveConfigPath = (root: string = blackholeRoot()) => join(root, "effective-config.json");

export interface ConfigProvider {
  get(): BlackholeConfig;
  /** blackhole compaction mode while the host's native compaction.auto is still on (Blackhole must back off). */
  conflict?(): boolean;
  /** blackhole compaction mode but the host compaction.auto could not be read (fail safe: Blackhole does not trigger). */
  autoUnknown?(): boolean;
}

export class ConfigStore implements ConfigProvider {
  private cfg?: BlackholeConfig;
  private checkedAt = Number.NEGATIVE_INFINITY;
  private sig = "";
  private written = "";

  constructor(
    private readonly options: Record<string, unknown> = {},
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly now: () => number = Date.now,
    private readonly root: () => string = blackholeRoot,
    private readonly hostAuto: () => boolean | undefined = detectHostCompactionAuto,
  ) {}

  private conflictFlag = false;
  private unknownFlag = false;

  autoUnknown(): boolean {
    this.get();
    return this.unknownFlag;
  }

  /** compactionMode=blackhole and the host's compaction.auto is not false (native would double-fire). */
  conflict(): boolean {
    this.get();
    return this.conflictFlag;
  }

  /** Current config; re-resolved when config.json changed (mtime-checked, max 2 s stale). */
  get(): BlackholeConfig {
    const t = this.now();
    if (this.cfg && t - this.checkedAt < CACHE_MS) return this.cfg;
    this.checkedAt = t;
    const root = this.root();
    let sig = "missing";
    try {
      const st = statSync(configPath(root));
      sig = `${st.mtimeMs}:${st.size}`;
    } catch {
      /* no file */
    }
    if (this.cfg && sig === this.sig) return this.cfg;
    this.sig = sig;
    let raw: unknown = {};
    if (sig !== "missing") {
      try {
        raw = JSON.parse(readFileSync(configPath(root), "utf-8"));
      } catch {
        raw = {}; // unreadable / mid-write / invalid JSON: behave as if absent
      }
    }
    const resolved = resolveConfig(this.options, this.env, raw);
    this.cfg = resolved.config;
    const hostAuto = this.hostAuto();
    this.conflictFlag = resolved.config.compactionMode === "blackhole" && hostAuto !== false && hostAuto !== undefined;
    this.unknownFlag = resolved.config.compactionMode === "blackhole" && hostAuto === undefined;
    const host = { compactionConflict: this.conflictFlag, compactionAutoUnknown: this.unknownFlag, hostCompactionAuto: hostAuto ?? null };
    const body = JSON.stringify({ ...host, defaults: resolved.defaults, file: resolved.file, effective: resolved.effective, envOverrides: resolved.envOverrides });
    if (body !== this.written) {
      this.written = body;
      try {
        mkdirSync(root, { recursive: true });
        const path = effectiveConfigPath(root);
        const tmp = `${path}.tmp`;
        writeFileSync(
          tmp,
          `${JSON.stringify({ version: 1, updatedAt: t, defaults: resolved.defaults, file: resolved.file, effective: resolved.effective, envOverrides: resolved.envOverrides, ...host })}\n`,
          "utf-8",
        );
        renameSync(tmp, path);
      } catch {
        /* best-effort */
      }
    }
    return this.cfg;
  }
}
