// User-curation inbox: the UI drops op files into <root>/inbox/, the plugin (sole ledger writer) applies them.
// This module is pure parsing/validation + file helpers; the manager applies ops under the session mutex.

import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blackholeRoot } from "./ledger.ts";
import type { Priority } from "./types.ts";

export type OpName = "pin" | "unpin" | "remove" | "restore" | "add" | "edit";

export interface InboxOp {
  version: 1;
  id: string;
  sessionId: string;
  op: OpName;
  targetId?: string;
  text?: string;
  priority?: Priority;
  pinned?: boolean;
}

export const MAX_OP_TEXT = 2000;
const TARGET_OPS = new Set<OpName>(["pin", "unpin", "remove", "restore", "edit"]);
const ALL_OPS = new Set<OpName>(["pin", "unpin", "remove", "restore", "add", "edit"]);
/** Real session ids only; reserved directory names under the storage root ("inbox", "models.json", ...) never match. */
const SESSION_RE = /^ses_[A-Za-z0-9_-]{1,124}$/;

export function inboxDir(): string {
  return join(blackholeRoot(), "inbox");
}

export function failedDir(): string {
  return join(inboxDir(), "failed");
}

/** Op files in filename order; `.tmp` files, subdirectories and non-.json names are ignored. Missing dir -> []. */
export function listInbox(): string[] {
  try {
    return readdirSync(inboxDir(), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

export function readOpFile(name: string): string | undefined {
  try {
    return readFileSync(join(inboxDir(), name), "utf-8");
  } catch {
    return undefined;
  }
}

export function deleteOpFile(name: string): void {
  try {
    unlinkSync(join(inboxDir(), name));
  } catch {
    /* already gone */
  }
}

/** Move a bad op to inbox/failed/<name> with an added "error" field (never throws). */
export function failOpFile(name: string, raw: string, error: string): void {
  let body: Record<string, unknown>;
  try {
    const v = JSON.parse(raw);
    body = v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : { raw: raw.slice(0, 4000) };
  } catch {
    body = { raw: raw.slice(0, 4000) };
  }
  body.error = error;
  try {
    mkdirSync(failedDir(), { recursive: true });
    const dest = join(failedDir(), name);
    writeFileSync(`${dest}.tmp`, `${JSON.stringify(body)}\n`, "utf-8");
    renameSync(`${dest}.tmp`, dest);
  } catch {
    /* best-effort; the original is still removed so it is not retried forever */
  }
  deleteOpFile(name);
}

/** Validate an op document. Returns the op or an error string. */
export function parseOp(raw: string): { op: InboxOp } | { error: string } {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { error: "invalid JSON" };
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "op must be a JSON object" };
  const o = v as Record<string, unknown>;
  if (o.version !== 1) return { error: "unsupported version (expected 1)" };
  if (typeof o.id !== "string" || !o.id.trim() || o.id.length > 200) return { error: "missing or invalid id" };
  if (typeof o.sessionId !== "string" || !SESSION_RE.test(o.sessionId)) return { error: "missing or invalid sessionId" };
  if (typeof o.op !== "string" || !ALL_OPS.has(o.op as OpName)) return { error: `unknown op: ${String(o.op)}` };
  const op = o.op as OpName;
  const out: InboxOp = { version: 1, id: o.id, sessionId: o.sessionId, op };
  if (TARGET_OPS.has(op)) {
    if (typeof o.targetId !== "string" || !o.targetId) return { error: "missing targetId" };
    out.targetId = o.targetId;
  }
  if (op === "add" || op === "edit") {
    if (o.priority !== undefined) {
      if (o.priority !== "high" && o.priority !== "medium" && o.priority !== "low") return { error: "invalid priority" };
      out.priority = o.priority;
    }
    if (o.text !== undefined) {
      if (typeof o.text !== "string") return { error: "text must be a string" };
      const text = o.text.replace(/\s*[\r\n]+\s*/g, " ").trim();
      if (text.length < 1 || text.length > MAX_OP_TEXT) return { error: `text must be 1-${MAX_OP_TEXT} chars` };
      out.text = text;
    }
    if (op === "add") {
      if (out.text === undefined) return { error: "add requires text" };
      if (o.pinned !== undefined) {
        if (typeof o.pinned !== "boolean") return { error: "pinned must be a boolean" };
        out.pinned = o.pinned;
      }
    } else if (out.text === undefined && out.priority === undefined) {
      return { error: "edit requires text and/or priority" };
    }
  }
  return { op: out };
}
