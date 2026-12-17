// Raw session history for OpenCode 2.5.1, read straight from the server's SQLite DB
// (tables session_message / session_part). Plugins run inside the server on Bun, so
// `bun:sqlite` is available; the DB keeps every message, including those compacted out of
// `ctx.session.context()`. See docs/BLACKHOLE.md section 1.
//
// Also hosts the labeled-line renderer used by the observer (DSH om/cursors.ts equivalent),
// where `#SEQ` is `session_message.seq`.

import { homedir } from "node:os";
import { join } from "node:path";
import { estimateTextTokens } from "./ledger.ts";

/** Minimal read-only DB surface (bun:sqlite Database satisfies it; tests fake it). */
export interface HistoryDb {
  query(sql: string): { all(...params: unknown[]): any[]; get(...params: unknown[]): any };
}

export function dbPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.OPENCODE_DB;
  if (explicit && explicit !== ":memory:") return explicit;
  const xdg = env.XDG_DATA_HOME;
  return join(xdg && xdg.trim() ? xdg : join(homedir(), ".local", "share"), "opencode", "opencode.db");
}

let cached: HistoryDb | undefined;

/** Open (once) the read-only history DB; throws when bun:sqlite or the file is unavailable. */
export async function openHistoryDb(path: string = dbPath()): Promise<HistoryDb> {
  if (cached) return cached;
  const mod: any = await import("bun:sqlite");
  cached = new mod.Database(path, { readonly: true }) as HistoryDb;
  return cached;
}

export interface RawMessage {
  id: string;
  type: string;
  seq: number;
  timeCreated: number;
  data: any;
  /** session_part rows (assistant only), ordered. */
  parts: any[];
}

function parse(text: unknown): any {
  try {
    return JSON.parse(String(text));
  } catch {
    return undefined;
  }
}

/** All messages of a session with seq > afterSeq, oldest first, with assistant parts attached. */
export function listMessages(db: HistoryDb, sessionID: string, afterSeq = 0, limit = 5000): RawMessage[] {
  const rows = db
    .query(
      "select id, type, seq, time_created, data from session_message where session_id = ? and seq > ? order by seq limit ?",
    )
    .all(sessionID, afterSeq, limit);
  const out: RawMessage[] = [];
  const partsStmt = db.query(
    "select data from session_part where session_id = ? and message_id = ? order by ordinal",
  );
  for (const r of rows) {
    const msg: RawMessage = {
      id: r.id,
      type: r.type,
      seq: r.seq,
      timeCreated: r.time_created,
      data: parse(r.data) ?? {},
      parts: [],
    };
    if (r.type === "assistant") {
      msg.parts = partsStmt
        .all(sessionID, r.id)
        .map((p: any) => parse(p.data))
        .filter(Boolean);
    }
    out.push(msg);
  }
  return out;
}

/** Highest message seq of a session (0 when empty). */
export function latestSeq(db: HistoryDb, sessionID: string): number {
  const row = db.query("select max(seq) as m from session_message where session_id = ?").get(sessionID);
  return typeof row?.m === "number" ? row.m : 0;
}

/** Seq of the newest `user` message (0 when none). */
export function latestUserSeq(db: HistoryDb, sessionID: string): number {
  const row = db
    .query("select max(seq) as m from session_message where session_id = ? and type = 'user'")
    .get(sessionID);
  return typeof row?.m === "number" ? row.m : 0;
}

const MAX_LINE_CHARS = 4000;

function trimLine(text: string, max: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > max ? cleaned.slice(0, max) + "…" : cleaned;
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const out: string[] = [];
  for (const b of value) {
    if (typeof b === "string") out.push(b);
    else if (b && typeof b === "object" && typeof (b as any).text === "string") out.push((b as any).text);
  }
  return out.join("\n");
}

function formatClock(time: number): string {
  const d = new Date(time);
  if (!Number.isFinite(time) || isNaN(d.getTime())) return "????-??-?? ??:??";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface Line {
  seq: number;
  line: string;
  tokens: number;
}

/** Render messages into labeled lines (`[label #seq @ time] text`). */
export function renderMessages(messages: RawMessage[]): Line[] {
  const out: Line[] = [];
  const push = (seq: number, label: string, time: number, text: string, cap = MAX_LINE_CHARS) => {
    const trimmed = trimLine(text, cap);
    if (!trimmed) return;
    const line = `[${label} #${seq} @ ${formatClock(time)}] ${trimmed}`;
    out.push({ seq, line, tokens: estimateTextTokens(line) });
  };
  for (const m of messages) {
    if (m.type === "user") push(m.seq, "user", m.timeCreated, String(m.data.text ?? ""));
    else if (m.type === "compaction") {
      if (m.data.status === "completed") push(m.seq, "checkpoint summary", m.timeCreated, String(m.data.summary ?? ""), 800);
    } else if (m.type === "assistant") {
      const parts = m.parts.length > 0 ? m.parts : Array.isArray(m.data.content) ? m.data.content : [];
      for (const p of parts) {
        if (p.type === "text") push(m.seq, "assistant", m.timeCreated, String(p.text ?? ""));
        else if (p.type === "tool") {
          const args = p.state?.input ? JSON.stringify(p.state.input).slice(0, 400) : "";
          push(m.seq, "tool call", m.timeCreated, `${p.name ?? "tool"} ${args}`.trim());
          const res = contentText(p.state?.content) || (p.state?.error?.message ? `error: ${p.state.error.message}` : "");
          if (res) push(m.seq, `tool result (${p.name ?? "tool"})`, m.timeCreated, res);
        }
      }
    }
    // synthetic / shell / idle / agent+model selection: bookkeeping, no content for memory
  }
  return out;
}

/** Tokens of unprocessed conversation after a cursor (same renderer the observer uses). */
export function tokensSince(db: HistoryDb, sessionID: string, cursorSeq: number | undefined): number {
  let total = 0;
  for (const l of renderMessages(listMessages(db, sessionID, cursorSeq ?? 0))) total += l.tokens;
  return total;
}

export interface SerializedWindow {
  text: string;
  seqs: number[];
  /** Newest seq in the serialized range (cursor advance point). */
  coversUpToSeq: number;
  lines: Line[];
}

/** Window after a cursor, capped at maxTokens keeping the NEWEST lines (DSH semantics). */
export function serializeAfter(
  db: HistoryDb,
  sessionID: string,
  cursorSeq: number | undefined,
  maxTokens: number,
): SerializedWindow {
  const lines = renderMessages(listMessages(db, sessionID, cursorSeq ?? 0));
  if (lines.length === 0) return { text: "", seqs: [], coversUpToSeq: cursorSeq ?? 0, lines: [] };
  const budget = Math.max(1, maxTokens);
  const kept: Line[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (kept.length > 0 && total + line.tokens > budget) break;
    kept.unshift(line);
    total += line.tokens;
    if (total > budget) break; // a single oversized newest line still wins
  }
  const seqs = [...new Set(kept.map((l) => l.seq))];
  return {
    text: kept.map((l) => l.line).join("\n"),
    seqs,
    coversUpToSeq: kept[kept.length - 1]!.seq,
    lines: kept,
  };
}
