// Turn stored OpenCode messages into recall entries.
//
// One message yields: user -> 1 entry; assistant -> 1 entry (text + reasoning,
// its tool calls attached) followed by one `tool_result` entry per finished
// tool call; synthetic/system/shell/compaction -> 1 entry. `idle` and the
// agent/model-switch markers carry no history and are skipped.
//
// SECURITY: no filesystem access. File content for search and `#N:path` is the
// tool-call input already stored in the message, so a path is only ever a key.

import type { EntryToolCall, RecallEntry, StoredMessage } from "./types.ts";
import { DRILL_MAX, MAX_CALL_TEXT, MAX_ENTRY_TEXT } from "./types.ts";

const PATH_KEYS = ["path", "filePath", "file_path", "file"] as const;
const CONTENT_KEYS = ["content", "text", "contents"] as const;
const OLD_KEYS = ["oldString", "oldText", "old_string"] as const;
const NEW_KEYS = ["newString", "newText", "new_string"] as const;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const firstStr = (r: Rec, keys: readonly string[]): string | undefined => {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "string") return v;
  }
  return undefined;
};

export interface EntryOptions {
  sessionId: string;
  cwd?: string;
  /** Per-entry transcript cap (default `MAX_ENTRY_TEXT`; `#N` expansion raises it). */
  textCap?: number;
}

/** Clip text, preferring a word boundary, avoiding splitting surrogate pairs. */
export function clip(text: string, max = 200): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf(" ", max);
  let end = cut > max * 0.6 ? cut : max;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return text.slice(0, end);
}

export function messageToEntries(msg: StoredMessage, opts: EntryOptions): RecallEntry[] {
  const out = rawEntries(msg, opts);
  out.forEach((e, i) => {
    e.sub = i;
  });
  return out;
}

function rawEntries(msg: StoredMessage, opts: EntryOptions): RecallEntry[] {
  const cap = opts.textCap ?? MAX_ENTRY_TEXT;
  const base = (role: RecallEntry["role"], text: string, summaryPrefix = ""): RecallEntry => ({
    index: -1,
    messageID: msg.id,
    sub: 0,
    seq: msg.seq,
    time: msg.time,
    role,
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    summary: summaryPrefix + clip(text, role === "tool_result" ? 200 : 300),
    transcriptText: text.slice(0, cap),
    callsArgText: "",
    rawLength: text.length,
    calls: [],
    files: [],
  });

  switch (msg.type) {
    case "user": {
      const files = Array.isArray(msg.data.files) ? msg.data.files : [];
      const names = files
        .map((f) => str(rec(f)?.name) ?? str(rec(f)?.uri))
        .filter((n): n is string => !!n);
      const text = (str(msg.data.text) ?? "") + (names.length ? `\n[attachments: ${names.join(", ")}]` : "");
      return [base("user", text)];
    }
    case "synthetic":
    case "system":
      return [base("system", str(msg.data.text) ?? "", `[${msg.type}] `)];
    case "shell": {
      const text = `$ ${str(msg.data.command) ?? ""}\n${str(msg.data.output) ?? ""}`;
      return [base("tool_result", text, "[shell] ")];
    }
    case "compaction": {
      const summary = str(msg.data.summary) ?? "";
      if (!summary) return [];
      return [base("system", summary, "[compaction summary] ")];
    }
    case "assistant":
      return assistantEntries(msg, base, cap);
    default:
      return [];
  }
}

function assistantEntries(
  msg: StoredMessage,
  base: (role: RecallEntry["role"], text: string, summaryPrefix?: string) => RecallEntry,
  cap: number,
): RecallEntry[] {
  const content = Array.isArray(msg.data.content) ? msg.data.content : [];
  const texts: string[] = [];
  const calls: EntryToolCall[] = [];
  const results: RecallEntry[] = [];
  for (const raw of content) {
    const part = rec(raw);
    if (!part) continue;
    if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part.type === "tool") {
      const call = parseToolCall(part);
      if (call) calls.push(call);
      const result = toolResultEntry(part, base, cap);
      if (result) results.push(result);
    }
  }
  const entry = base("assistant", texts.join("\n"));
  if (!entry.transcriptText && calls.length > 0) {
    entry.summary = clip(calls.map((c) => `${c.name}(${c.path ?? ""})`).join(", "), 300);
  }
  for (const call of calls) {
    entry.calls.push(call);
    if (entry.callsArgText.length < cap && call.searchText) {
      entry.callsArgText += call.searchText.slice(0, cap - entry.callsArgText.length);
    }
    if (call.contentBearing && call.path) entry.files.push(call.path);
  }
  return entry.transcriptText || entry.calls.length ? [entry, ...results] : results;
}

function toolResultEntry(
  part: Rec,
  base: (role: RecallEntry["role"], text: string, summaryPrefix?: string) => RecallEntry,
  cap: number,
): RecallEntry | undefined {
  const state = rec(part.state);
  const status = str(state?.status);
  if (!state || (status !== "completed" && status !== "error")) return undefined;
  const name = str(part.name) ?? "";
  let text = "";
  if (Array.isArray(state.content)) {
    text = state.content
      .map((c) => (rec(c)?.type === "text" ? (str(rec(c)?.text) ?? "") : ""))
      .filter(Boolean)
      .join("\n");
  }
  const isError = status === "error";
  if (isError) {
    const msg = str(rec(state.error)?.message) ?? "";
    text = [msg, text].filter(Boolean).join("\n");
  }
  const entry = base("tool_result", text, `${isError ? "ERROR " : ""}[${name}] `);
  entry.transcriptText = text.slice(0, cap);
  entry.isError = isError || undefined;
  return entry;
}

/** Extract file content and searchable text from one tool part's input. */
function parseToolCall(part: Rec): EntryToolCall | undefined {
  const name = str(part.name) ?? "";
  const state = rec(part.state);
  const input = rec(state?.input);
  if (!name || !input) return undefined;
  const callId = str(part.id) ?? "";

  const path = firstStr(input, PATH_KEYS);
  const contentStr = firstStr(input, CONTENT_KEYS);
  const edits = Array.isArray(input.edits)
    ? input.edits
        .map(rec)
        .filter((e): e is Rec => !!e)
        .map((e) => ({ oldText: firstStr(e, OLD_KEYS), newText: firstStr(e, NEW_KEYS) }))
    : undefined;
  const oldText = edits ? undefined : firstStr(input, OLD_KEYS);
  const newText = edits ? undefined : firstStr(input, NEW_KEYS);
  const command = str(input.command);

  const hasContent =
    !!contentStr || (edits !== undefined && edits.length > 0) || !!oldText || !!newText;
  const contentBearing = path !== undefined && hasContent;

  let searchText = "";
  if (command) searchText += command + "\n";
  if (contentStr !== undefined) searchText += contentStr + "\n";
  for (const e of edits ?? []) {
    if (e.oldText) searchText += e.oldText + "\n";
    if (e.newText) searchText += e.newText + "\n";
  }
  if (oldText) searchText += oldText + "\n";
  if (newText) searchText += newText + "\n";

  const call: EntryToolCall = {
    name,
    callId,
    path,
    contentBearing,
    searchText: searchText.trimEnd().slice(0, MAX_CALL_TEXT),
  };
  if (contentStr !== undefined) {
    call.content = {
      text: contentStr.slice(0, DRILL_MAX),
      totalLines: contentStr.split("\n").length,
      truncated: contentStr.length > DRILL_MAX,
    };
  }
  if (edits && edits.length > 0) call.edits = edits;
  if (oldText !== undefined) call.oldText = oldText;
  if (newText !== undefined) call.newText = newText;
  return call;
}

/** Transcript + attached call text, for `#N` expansion. */
export function entryFullText(entry: RecallEntry): string {
  return [entry.transcriptText, entry.callsArgText].filter(Boolean).join("\n");
}

/** Mode-aware searchable text for one entry. */
export function entrySearchText(entry: RecallEntry, mode: "hybrid" | "file" | "touched"): string {
  if (mode === "file") return entry.callsArgText;
  return [entry.transcriptText, entry.callsArgText].filter(Boolean).join("\n");
}
