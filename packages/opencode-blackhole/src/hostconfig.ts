// Best-effort read of the host `compaction.auto` flag. The plugin ctx exposes no config API, so this reads
// opencode.jsonc (read-only, JSONC comments / trailing commas stripped, only `compaction.auto` is looked at;
// nothing else from the file is kept or logged). undefined = unknown (file absent/unreadable/invalid).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Strip // and block comments (string-aware) and trailing commas from JSONC text. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\" && n !== undefined) {
        out += n;
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function defaultHostConfigPaths(env: Record<string, string | undefined> = process.env): string[] {
  const dir = env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode");
  return [join(dir, "opencode.jsonc"), join(dir, "opencode.json")];
}

/** Effective host `compaction.auto`: false only when set to false; true when the file is readable (native default is on). */
export function detectHostCompactionAuto(paths: string[] = defaultHostConfigPaths()): boolean | undefined {
  for (const p of paths) {
    let raw: string;
    try {
      raw = readFileSync(p, "utf-8");
    } catch {
      continue;
    }
    try {
      const doc = JSON.parse(stripJsonc(raw));
      if (!doc || typeof doc !== "object") return undefined;
      const auto = (doc as any).compaction?.auto;
      return auto === false ? false : true;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
