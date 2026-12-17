// Deterministic compaction summary (no LLM call). Port of the idea of DSH dsh-blackhole src/summarize.ts
// (`renderSummary(buildSections(pruneToolHistory(messages)))`), re-written for the OpenCode v2 compaction-hook transcript
// (`event.messages`: LLM messages, see prune.ts) and for the NATIVE summary template, so a later native compaction can
// update the text: `## Objective`, `## Requirements`, `## Decisions`, `## Work State` (`### Completed/Active/Blocked`),
// `## Next Move`, `## Relevant Files`, `## Important Context`.
// Pure: no I/O. Exact paths, commands, error strings and identifiers are kept (long text is clipped in the middle, never
// rewritten). The `<conversation-checkpoint>`/`<summary>`/`<recent-context>` wrapper tags are never emitted.
// A previous checkpoint (first message of the transcript) is carried forward: our own summaries are parsed back and merged
// (requests, preferences, files, commits/commands), a foreign (model-written) one is carried as a bounded block.

import { FAILED_TOOL_INPUT_PLACEHOLDER, isErrorResult, type LlmMessage, type LlmPart, pruneToolHistory } from "./prune.ts";

export const DEFAULT_SUMMARY_MAX_TOKENS = 6000;
export const MIN_SUMMARY_CHARS = 120;
const CHARS_PER_TOKEN = 4;

export interface SummaryOptions {
  /** Hard cap (tokens, chars/4). Default 6000. Oldest / least important content goes first; the active request stays. */
  maxTokens?: number;
  /** Durable memory reflections of the session (newest first), merged into `## Decisions`. Optional; keeps the builder pure. */
  reflections?: readonly string[];
}

export interface SummaryOutput {
  /** Empty string when there is nothing to summarize. */
  summary: string;
  metadata: Record<string, unknown>;
}

// ---------------------------------------------------------------- text helpers

const WRAPPER_TAG_RE = /<\/?(?:conversation-checkpoint|summary|recent-context)>/gi;
const NOISE_WRAPPER_RE = /<(system-reminder|system-update|ide_opened_file|command-message|context-window-usage)[^>]*>[\s\S]*?<\/\1>/g;
const stripWrappers = (text: string): string => text.replace(WRAPPER_TAG_RE, "");

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Clip to `max` chars keeping head and tail (errors / identifiers often sit at the end). */
const clip = (text: string, max: number): string => {
  const t = oneLine(text);
  if (t.length <= max) return t;
  if (max <= 12) return t.slice(0, Math.max(0, max));
  const head = Math.ceil((max - 5) * 0.65);
  return `${t.slice(0, head)} ... ${t.slice(t.length - (max - 5 - head))}`;
};

const firstLine = (text: string, max: number): string => clip(text.split("\n").find((l) => l.trim()) ?? "", max);

// ---------------------------------------------------------------- normalized blocks

type Block =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "call"; id: string; name: string; args: Record<string, unknown> }
  | { kind: "result"; id: string; name: string; text: string; error: boolean };

const resultText = (part: LlmPart): string => {
  const r = part.result as { type?: string; value?: unknown } | undefined;
  const v = r?.value;
  if (r?.type === "error") {
    const e = v as { error?: { message?: unknown }; message?: unknown } | string | undefined;
    if (typeof e === "string") return e;
    return String(e?.error?.message ?? e?.message ?? JSON.stringify(e ?? ""));
  }
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((c: any) => (c?.type === "text" ? String(c.text ?? "") : `[${c?.mime ?? c?.type ?? "attachment"}]`)).join("\n");
  return v === undefined ? "" : JSON.stringify(v);
};

const argsOf = (input: unknown): Record<string, unknown> =>
  input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : input === FAILED_TOOL_INPUT_PLACEHOLDER ? { __omitted: true } : {};

function normalize(messages: readonly LlmMessage[]): Block[] {
  const out: Block[] = [];
  for (const m of messages) {
    const parts: readonly LlmPart[] = Array.isArray(m.content) ? m.content : typeof m.content === "string" ? [{ type: "text", text: m.content }] : [];
    for (const p of parts) {
      if (p.type === "text") {
        const text = String(p.text ?? "").trim();
        if (!text) continue;
        if (m.role === "assistant") out.push({ kind: "assistant", text });
        else if (m.role === "user") out.push({ kind: "user", text });
      } else if (p.type === "tool-call") {
        out.push({ kind: "call", id: String(p.id ?? ""), name: String(p.name ?? ""), args: argsOf(p.input) });
      } else if (p.type === "tool-result") {
        out.push({ kind: "result", id: String(p.id ?? ""), name: String(p.name ?? ""), text: resultText(p), error: isErrorResult(p) });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- checkpoint carry-forward

interface Checkpoint {
  summary: string;
  recent: string;
}

const CHECKPOINT_START = "<conversation-checkpoint>";

/** First message = a previous `<conversation-checkpoint>` user message: pull out its summary and recent-context. */
function takeCheckpoint(messages: readonly LlmMessage[]): { checkpoint?: Checkpoint; rest: readonly LlmMessage[] } {
  const first = messages[0];
  if (!first || first.role !== "user") return { rest: messages };
  const text = Array.isArray(first.content) ? first.content.map((p) => (p.type === "text" ? String(p.text ?? "") : "")).join("\n") : String(first.content ?? "");
  if (!text.trimStart().startsWith(CHECKPOINT_START)) return { rest: messages };
  const s = text.indexOf("<summary>");
  const e = text.lastIndexOf("</summary>");
  const summary = s >= 0 ? text.slice(s + "<summary>".length, e > s ? e : undefined) : "";
  const r = text.indexOf("<recent-context>");
  const re = text.lastIndexOf("</recent-context>");
  const recent = r >= 0 ? text.slice(r + "<recent-context>".length, re > r ? re : undefined) : "";
  return { checkpoint: { summary: stripWrappers(summary).trim(), recent: recent.trim() }, rest: messages.slice(1) };
}

const RECENT_MARKER_RE = /^\[(User|Assistant|Assistant tool call|Assistant reasoning|Tool result|Tool error|Shell|Synthetic context|Skill activated[^\]]*|Attached [^\]]*)\]:? ?/;

/** The verbatim `[User]: ...` transcript a checkpoint kept, back to blocks (those messages are now older than the new summary). */
function parseRecent(recent: string): Block[] {
  const out: Block[] = [];
  let tag = "";
  let buf: string[] = [];
  let lastCall = "";
  const flush = () => {
    const text = buf.join("\n").trim();
    buf = [];
    if (!tag || !text) return;
    if (tag === "User") out.push({ kind: "user", text });
    else if (tag === "Assistant") out.push({ kind: "assistant", text });
    else if (tag === "Assistant tool call") {
      const m = text.match(/^([\w.-]+)\(([\s\S]*)\)$/);
      let args: Record<string, unknown> = {};
      try {
        args = argsOf(JSON.parse(m?.[2] ?? "{}"));
      } catch {
        /* keep empty args */
      }
      lastCall = m?.[1] ?? "";
      out.push({ kind: "call", id: `recent-${out.length}`, name: lastCall, args });
    } else if (tag === "Tool error") out.push({ kind: "result", id: `recent-${out.length}`, name: lastCall, text, error: true });
  };
  for (const line of recent.split("\n")) {
    const m = line.match(RECENT_MARKER_RE);
    if (m) {
      flush();
      tag = m[1];
      buf = [line.slice(m[0].length)];
    } else buf.push(line);
  }
  flush();
  return out;
}

interface Carried {
  /** our own previous summary was recognized (structured merge) */
  ours: boolean;
  total: number;
  requests: Array<{ n: number; text: string }>;
  decisions: string[];
  commits: string[];
  commands: string[];
  modified: string[];
  read: string[];
  /** subagent roster of our previous summary, oldest first */
  subagents: Subagent[];
  /** children of earlier checkpoints no longer listed */
  subagentsOlder: number;
  /** objective of a foreign (model-written) checkpoint; kept as the pinned Objective */
  objective: string;
  /** foreign summary text or our own earlier-checkpoint block */
  block: string;
}

const EARLIER_HEADING = "### Earlier checkpoint (carried forward)";
/** Item 1 of Requirements when the pinned first request is already the Objective line (not repeated verbatim). */
const PINNED_MARKER = "(pinned first request: see Objective)";
const REQUESTS_HEADER_RE = /^User requests \((\d+) total/;

function parseSections(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let cur = "";
  for (const line of text.split("\n")) {
    const h = line.match(/^## (.+?)\s*$/);
    if (h) {
      cur = h[1];
      sections.set(cur, []);
    } else if (cur) sections.get(cur)!.push(line);
  }
  return sections;
}

function parseCarried(summary: string): Carried | undefined {
  if (!summary.trim()) return undefined;
  const sections = parseSections(summary);
  const c: Carried = { ours: false, total: 0, requests: [], decisions: [], commits: [], commands: [], modified: [], read: [], subagents: [], subagentsOlder: 0, objective: "", block: "" };
  const req = sections.get("Requirements");
  const head = req?.find((l) => REQUESTS_HEADER_RE.test(l));
  if (!req || !head) {
    // foreign (model-written or unknown) summary: keep it, bounded, as one block
    c.block = oneLine(summary.replace(/^## /gm, "").replace(/\n+/g, " | "));
    c.objective = oneLine((sections.get("Objective") ?? []).join(" ").replace(/(^|\s)- /g, "$1"));
    return c;
  }
  c.ours = true;
  c.total = Number(head.match(REQUESTS_HEADER_RE)![1]);
  for (const l of req) {
    const m = l.match(/^(\d+)\. (.*)$/);
    if (m) c.requests.push({ n: Number(m[1]), text: m[2] });
  }
  const obj = (sections.get("Objective") ?? []).find((l) => l.trim())?.trim() ?? "";
  if (c.requests[0]?.text === PINNED_MARKER) c.requests[0].text = obj;
  const pinned = c.requests[0] ? oneLine(c.requests[0].text) : "";
  if (obj && pinned && !pinned.startsWith(obj.slice(0, 40)) && !obj.startsWith(pinned.slice(0, 40))) c.objective = obj;
  for (const l of sections.get("Decisions") ?? []) if (l.startsWith("- ") && l !== "- (none)") c.decisions.push(l.slice(2));
  for (const l of sections.get("Work State") ?? []) {
    const k = l.match(/^- commit (.*)$/);
    if (k) c.commits.push(k[1]);
    const r = l.match(/^- ran: (.*)$/);
    if (r) c.commands.push(r[1]);
  }
  const roster = parseRoster(sections.get("Work State") ?? []);
  c.subagents = roster.entries;
  c.subagentsOlder = roster.older;
  for (const l of sections.get("Relevant Files") ?? []) {
    const f = l.match(/^- `(.+)`: (modified|read)$/);
    if (f) (f[2] === "modified" ? c.modified : c.read).push(f[1]);
  }
  // rendered newest first; the working lists are oldest first
  c.modified.reverse();
  c.read.reverse();
  const ctx = sections.get("Important Context") ?? [];
  const at = ctx.indexOf(EARLIER_HEADING);
  if (at >= 0) {
    const end = ctx.findIndex((l, i) => i > at && l.startsWith("### "));
    c.block = ctx.slice(at + 1, end < 0 ? undefined : end).join("\n").trim();
  }
  return c;
}

// ---------------------------------------------------------------- subagent roster

interface Subagent {
  id: string;
  agent: string;
  description: string;
  /** `running` until a background-result arrives; then the state it reported (`completed`, `failed`, ...) */
  state: string;
  rounds: number;
  /** clipped first line of the latest report (never the body) */
  report: string;
}

const SUBAGENT_HEADING = "### Subagents";
export const SUBAGENT_HINT =
  "Use: continue a child by passing its sessionID to the subagent tool; do not re-dispatch work a completed child already reported; get a child's final report with recall query `^<background-result kind=\"subagent\" sessionID=\"<sessionID>\"` (newest hit = latest report), then `#N` of that hit expands it in full.";
const SUBAGENT_STORE_MAX = 200;
const SUBAGENT_ID_RE = /sessionID:\s*(ses_[A-Za-z0-9]+)/g;
/** Leading tag of a harness report message; only a text part that STARTS with it counts (quoted tags are plain text). */
const BACKGROUND_RESULT_HEAD_RE = /^<background-result\b([^>]*)>/;
const BACKGROUND_RESULT_CLOSE = "</background-result>";
const OLDER_RE = /^- \(\+(\d+) older subagents not listed\)$/;
const ROSTER_LINE_RE = /^- `(ses_[A-Za-z0-9]+)` (.*)$/;

const field = (text: string, max: number): string => clip(text, max).replace(/ \| /g, " / ");
const attr = (attrs: string, name: string): string | undefined => attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];

/** First meaningful line of a report: skips headings and bare wrapper tags; markdown emphasis stripped; clipped. */
function reportLine(body: string): string {
  const lines = body.split("\n").map((l) => l.trim()).filter((l) => l && !/^<\/?[\w-]+>$/.test(l));
  const line = lines.find((l) => !l.startsWith("#")) ?? lines[0] ?? "";
  return field(stripWrappers(line).replace(/^[#*_>\s-]+/, "").replace(/\*\*/g, ""), 110);
}

function parseRoster(lines: string[]): { entries: Subagent[]; older: number } {
  const entries: Subagent[] = [];
  let older = 0;
  for (const l of lines) {
    const o = l.match(OLDER_RE);
    if (o) older += Number(o[1]);
    const m = l.match(ROSTER_LINE_RE);
    if (!m) continue;
    const [agent = "", st = "", description = "", ...rest] = m[2].split(" | ");
    const sm = st.match(/^(\S+?)(?:, (\d+) rounds)?$/);
    entries.push({ id: m[1], agent, description, state: sm?.[1] ?? st, rounds: Number(sm?.[2] ?? 1), report: rest.join(" | ") });
  }
  return { entries: entries.reverse(), older }; // rendered newest first
}

/** Merge dispatches and background results into a roster by sessionID; the newest activity moves to the end. */
class Roster {
  private map = new Map<string, Subagent>();
  older: number;
  constructor(carried?: Carried) {
    this.older = carried?.subagentsOlder ?? 0;
    for (const e of carried?.subagents ?? []) this.map.set(e.id, e);
  }
  dispatch(id: string, agent: string, description: string, followUp: boolean): void {
    const prev = this.map.get(id);
    this.map.delete(id);
    this.map.set(id, {
      id,
      agent: agent || prev?.agent || "?",
      description: description || prev?.description || "",
      state: "running",
      rounds: prev ? (followUp || prev.state !== "running" ? prev.rounds + 1 : prev.rounds) : 1,
      report: "",
    });
  }
  result(id: string, state: string, description: string, body: string): void {
    const prev = this.map.get(id);
    this.map.delete(id);
    // a second report without a new dispatch in between is a further round of the same child
    this.map.set(id, {
      id,
      agent: prev?.agent ?? "?",
      description: prev?.description || description,
      state,
      rounds: prev ? (prev.state === "running" ? prev.rounds : prev.rounds + 1) : 1,
      report: reportLine(body),
    });
  }
  entries(): Subagent[] {
    const all = [...this.map.values()];
    while (all.length > SUBAGENT_STORE_MAX) {
      const i = all.findIndex((e) => e.state !== "running");
      all.splice(i < 0 ? 0 : i, 1);
      this.older++;
    }
    return all;
  }
}

const isSubagentTool = (name: string): boolean => norm(name) === "subagent";

// ---------------------------------------------------------------- extractors

const READ_TOOLS = new Set(["read", "grep", "glob", "list", "ls"]);
const WRITE_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["shell", "bash"]);
const NOISE_TOOLS = new Set(["todowrite", "todoread", "skill", "websearch"]);
const USER_DECIDED_PREFIX = "User decided: ";
const USER_DECIDED_MAX = 8;
const ANSWERED_RE = /User has answered your questions:\s*([\s\S]*?)(?:\.\s*You can now continue|$)/;
const ANSWER_PAIR_RE = /"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g;

/**
 * `question` tool result -> `User decided: <question> -> <answers>` lines. The result text is
 * `User has answered your questions: "Q1"="A1", "Q2"="A2". You can now continue ...` (multi-select answers are joined
 * by ", " inside A). Cancelled / errored / unanswered results yield nothing.
 */
function questionDecisions(text: string, error: boolean): string[] {
  if (error) return [];
  const body = ANSWERED_RE.exec(text)?.[1];
  if (!body) return [];
  const out: string[] = [];
  for (const m of body.matchAll(ANSWER_PAIR_RE)) {
    const q = oneLine(m[1]!.replace(/\\"/g, '"'));
    const a = oneLine(m[2]!.replace(/\\"/g, '"'));
    if (!q || !a || /^(?:unanswered|dismissed|cancel+ed|skipped)$/i.test(a)) continue;
    out.push(`${USER_DECIDED_PREFIX}${clip(q, 160)} -> ${clip(a, 160)}`);
  }
  return out;
}

/** Tool name without an MCP prefix, lowercased (`mcp_Read` -> `read`). */
const norm = (name: string): string => name.toLowerCase().replace(/^mcp_/, "");

const PATH_KEYS = ["path", "filePath", "file_path", "file"] as const;
const pathOf = (args: Record<string, unknown>): string | undefined => {
  for (const k of PATH_KEYS) if (typeof args[k] === "string" && args[k]) return args[k] as string;
  return undefined;
};

export const SYNTHETIC_USER_RE = /^(<system-update>|<system-reminder>|blackhole(?: error)?:|\[Synthetic context\])/i;
/** Harness messages that arrive as user-role messages (subagent / shell results, task notifications): never user requests. */
export const HARNESS_USER_RE = /^<(?:background-result|background-task|task-notification|subagent-result)\b/i;

/** Calls nested in a `batch` tool call (`calls: [{tool, input}]`); any other call is returned as is. */
function expandCalls(name: string, args: Record<string, unknown>): Array<{ name: string; args: Record<string, unknown> }> {
  if (norm(name) !== "batch") return [{ name, args }];
  const list = ["calls", "tool_calls", "toolCalls", "invocations"].map((k) => args[k]).find(Array.isArray) as unknown[] | undefined;
  const out: Array<{ name: string; args: Record<string, unknown> }> = [];
  for (const item of list ?? []) {
    const it = item as Record<string, unknown> | null;
    const n = it && (it.tool ?? it.name ?? it.tool_name);
    if (typeof n !== "string" || !n) continue;
    out.push({ name: n, args: argsOf(it.input ?? it.parameters ?? it.args) });
  }
  return out;
}

/** A real user request (not a checkpoint, injected system update or a plugin status line); wrappers stripped. */
const userRequest = (text: string): string | undefined => {
  const cleaned = text.replace(NOISE_WRAPPER_RE, "").trim();
  if (!cleaned || cleaned.startsWith(CHECKPOINT_START) || SYNTHETIC_USER_RE.test(cleaned) || HARNESS_USER_RE.test(cleaned)) return undefined;
  return stripWrappers(cleaned);
};

const PREF_RES = [
  /\bprefer(?:s|red|ring)?\s+\w/i,
  /\bdon'?t want\b/i,
  /\balways (?:use|do|run|prefer|keep|make|format|write|add|set|put|prefix|start|include|append)\b/i,
  /\bnever (?:use|do|run|push|commit|write|ignore|add|set|put|remove|delete|include|deploy)\b/i,
  /\bplease (?:use|avoid|keep|make|don'?t|do not|format|write)\b/i,
  /\b(?:let'?s go with|we decided|decided to|go with)\b/i,
  /\b(?:style|format|language|naming)\s*[:=]\s*\S/i,
];

function preferences(requests: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of requests) {
    const sentences = r.split("\n").flatMap((line) => line.split(/(?<=[.!?])\s+/));
    let perRequest = 0;
    for (const sentence of sentences) {
      const t = sentence.trim();
      if (t.length < 5 || t.length > 200 || t.endsWith("?")) continue;
      if (!PREF_RES.some((re) => re.test(t))) continue;
      out.push(clip(t, 200));
      if (++perRequest >= 3) break;
    }
  }
  return out;
}

const COMMIT_MSG_RE = /git\s+commit[^\n]*?-m\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\$?'((?:[^'\\]|\\.)*)')/;
const hashFrom = (text: string): string | undefined => text.match(/\[\S+\s+([0-9a-f]{7,12})\]/)?.[1] ?? text.match(/\b([0-9a-f]{8,12})\b/)?.[1];

const PIPE_TAIL_RE = /\s*\|\s*(?:head|tail|sort|wc|column|tr|cut|uniq)(?:\s[^|]*)?$/;
function compressCommand(raw: string): string {
  let cmd = raw.split("\n").map((l) => l.trim()).filter(Boolean).join("; ");
  cmd = cmd.replace(/^cd\s+\S+\s*&&\s*/, "");
  for (let i = 0; i < 10; i++) {
    const s = cmd.replace(PIPE_TAIL_RE, "");
    if (s === cmd) break;
    cmd = s;
  }
  return clip(cmd, 160);
}

function toolOneLiner(name: string, args: Record<string, unknown>): string {
  name = name.replace(/^mcp_/i, "");
  const path = pathOf(args);
  if (norm(name) === "batch") return `* ${name} (${expandCalls(name, args).length} calls)`;
  if (args.__omitted) return `* ${name} (older failed input omitted)`;
  if (SHELL_TOOLS.has(norm(name))) return `* ${name} "${compressCommand(String(args.command ?? ""))}"`;
  if (typeof args.pattern === "string") return `* ${name} "${clip(args.pattern, 80)}"${path ? ` in "${path}"` : ""}`;
  if (path) return `* ${name} "${path}"`;
  if (typeof args.url === "string") return `* ${name} "${clip(args.url, 120)}"`;
  if (typeof args.query === "string") return `* ${name} "${clip(args.query, 80)}"`;
  return `* ${name}`;
}

const argKey = (name: string, args: Record<string, unknown>) => `${name}\u0000${JSON.stringify(args)}`;

/** Add newest last; a repeat moves to the end; keep the newest `cap`. */
function pushUnique(list: string[], value: string, cap: number): void {
  const i = list.indexOf(value);
  if (i >= 0) list.splice(i, 1);
  list.push(value);
  while (list.length > cap) list.shift();
}

const BLOCKER_RE = /\b(fail(?:ed|s|ure|ing)?|broken|cannot|can't|won't work|does not work|doesn't work|still (?:broken|failing|wrong)|blocked|blocker|not (?:fixed|resolved|working)|crash(?:es|ed|ing)?)\b/i;

// ---------------------------------------------------------------- caps and rendering

interface Caps {
  requests: number; // listed requests (first pinned + newest)
  requestClip: number;
  activeClip: number;
  assistantClip: number;
  decisions: number;
  commits: number;
  commands: number;
  modified: number;
  read: number;
  blockers: number;
  brief: number;
  carriedChars: number;
  subagents: number;
}

const FULL_CAPS: Caps = { requests: 8, requestClip: 600, activeClip: 800, assistantClip: 1200, decisions: 10, commits: 8, commands: 12, modified: 30, read: 30, blockers: 5, brief: 30, carriedChars: 1800, subagents: 20 };

/** Cap reduction steps, applied in order until the summary fits (oldest / least important content first). */
const SHRINK_STEPS: Array<Partial<Caps>> = [
  { brief: 15 },
  { carriedChars: 900, read: 15 },
  { brief: 0, commands: 6, read: 8, subagents: 12 },
  { assistantClip: 500, requests: 5, requestClip: 300, decisions: 5 },
  { carriedChars: 300, read: 0, modified: 15, commits: 4, commands: 3, subagents: 8 },
  { requests: 3, assistantClip: 250, blockers: 3, modified: 8, decisions: 2, carriedChars: 0, subagents: 5 },
  { requests: 2, requestClip: 160, assistantClip: 120, commands: 0, commits: 2, modified: 4, decisions: 0, blockers: 2, subagents: 3 },
  { requests: 1, requestClip: 100, activeClip: 400, assistantClip: 0, commits: 0, modified: 0, blockers: 1, subagents: 2 },
];

interface Data {
  requests: Array<{ n: number; text: string }>;
  total: number;
  decisions: string[];
  commits: string[];
  commands: string[];
  modified: string[];
  read: string[];
  blockers: string[];
  assistant?: string;
  objective: string;
  /** "Current focus" line (most recent substantive requests), empty when none applies */
  focus: string;
  brief: string[];
  subagents: Subagent[];
  subagentsOlder: number;
  block: string;
  stats: string;
}

const bullets = (items: string[]): string[] => (items.length ? items.map((i) => `- ${i}`) : ["- (none)"]);
const newest = <T,>(list: T[], cap: number): T[] => (cap <= 0 ? [] : list.slice(-cap));

function render(d: Data, c: Caps): string {
  const reqs = d.requests;
  const active = reqs.length ? reqs[reqs.length - 1] : undefined;
  const first = reqs[0];
  const tail = c.requests > 1 ? reqs.slice(1).slice(-(c.requests - 1)) : [];
  const shown = c.requests >= 1 && first ? [first, ...tail] : active ? [active] : [];
  const omitted = Math.max(0, d.total - shown.length);
  const lines: string[] = [];
  const out = (...l: string[]) => lines.push(...l);

  const pinnedIsObjective = !d.objective && !!first;
  out("## Objective", d.objective ? clip(d.objective, c.requestClip) : first ? clip(first.text, c.requestClip) : "(none)");
  if (d.focus) out(`Current focus: ${clip(d.focus, Math.min(240, c.requestClip))}`);
  out("");

  out("## Requirements", `User requests (${d.total} total; first pinned${omitted ? `; ${omitted} omitted` : ""}):`);
  if (!shown.length) out("- (none)");
  shown.forEach((r, i) => {
    if (i === 1 && shown[1].n > shown[0].n + 1) out(`- (${shown[1].n - shown[0].n - 1} requests between omitted)`);
    out(`${r.n}. ${pinnedIsObjective && i === 0 ? PINNED_MARKER : clip(r.text, c.requestClip)}`);
  });
  out("");

  const prefs = newest(d.decisions, c.decisions);
  out("## Decisions", ...bullets(prefs), "");

  const commits = newest(d.commits, c.commits);
  const commands = newest(d.commands, c.commands);
  out("## Work State", "### Completed");
  if (!commits.length && !commands.length) out("- (none)");
  for (const k of commits) out(`- commit ${k}`);
  for (const k of commands) out(`- ran: ${k}`);
  out("", "### Active");
  if (active) out(`- Active request: ${clip(active.text, c.activeClip)}`);
  if (d.assistant && c.assistantClip > 0) out(`- Latest assistant message: ${clip(d.assistant, c.assistantClip)}`);
  if (!active && !(d.assistant && c.assistantClip > 0)) out("- (none)");
  out("", "### Blocked", ...bullets(newest(d.blockers, c.blockers)));
  if (d.subagents.length && c.subagents > 0) {
    // running children first, then the rest; each group newest first (the list is oldest first)
    const ordered = [...d.subagents].reverse();
    const sorted = [...ordered.filter((e) => e.state === "running"), ...ordered.filter((e) => e.state !== "running")];
    const shown = sorted.slice(0, c.subagents);
    out("", SUBAGENT_HEADING);
    for (const e of shown) {
      out(`- \`${e.id}\` ${field(e.agent, 30)} | ${e.state}${e.rounds > 1 ? `, ${e.rounds} rounds` : ""} | ${field(e.description, 80)}${e.report ? ` | ${e.report}` : ""}`);
    }
    const hidden = sorted.length - shown.length + d.subagentsOlder;
    if (hidden > 0) out(`- (+${hidden} older subagents not listed)`);
    out(SUBAGENT_HINT);
  }
  out("");

  out("## Next Move", active ? "1. Continue the active request listed under Work State / Active." : "1. (none)");
  if (d.assistant && c.assistantClip > 0) out("2. Resume from the latest assistant message.");
  if (d.blockers.length && c.blockers > 0) out(`${d.assistant && c.assistantClip > 0 ? 3 : 2}. Check the Blocked items before relying on them.`);
  out("");

  // newest first, edited/written files before read-only ones
  const mod = newest(d.modified, c.modified).reverse();
  const read = newest(d.read.filter((p) => !d.modified.includes(p)), c.read).reverse();
  out("## Relevant Files");
  if (!mod.length && !read.length) out("- (none)");
  for (const p of mod) out(`- \`${p}\`: modified`);
  for (const p of read) out(`- \`${p}\`: read`);
  out("");

  out("## Important Context", `- ${d.stats}`);
  const brief = newest(d.brief, c.brief);
  const block = c.carriedChars > 0 ? d.block : "";
  if (block) out("", EARLIER_HEADING, block.length > c.carriedChars ? `${block.slice(0, c.carriedChars)} ...` : block);
  if (brief.length) out("", "### Recent transcript (brief)", ...brief);
  return stripWrappers(lines.join("\n")).replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ---------------------------------------------------------------- main

export function buildDeterministicSummary(messages: readonly LlmMessage[], options: SummaryOptions = {}): SummaryOutput {
  const maxChars = Math.max(500, Math.floor((options.maxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS) * CHARS_PER_TOKEN));
  const { checkpoint, rest } = takeCheckpoint(messages);
  const carried = checkpoint ? parseCarried(checkpoint.summary) : undefined;
  const pruned = pruneToolHistory(rest);
  // The host summarizes the whole transcript including the part it keeps verbatim as `<recent-context>`: our own earlier
  // summary already covers it, a foreign (model-written) one may not, so only then the recent part is read back.
  const recent = checkpoint?.recent && !carried?.ours ? parseRecent(checkpoint.recent) : [];
  const blocks: Block[] = [...recent, ...normalize(pruned)];
  const empty = (): SummaryOutput => ({ summary: "", metadata: { engine: "blackhole-deterministic", sourceMessages: messages.length, empty: true } });
  if (blocks.length === 0 && !carried) return empty();

  // user requests: carried (older) first, then this transcript
  const fresh: string[] = [];
  for (const b of blocks) if (b.kind === "user") {
    const r = userRequest(b.text);
    if (r) fresh.push(r);
  }
  const base = carried?.ours ? carried.total : 0;
  const requests = [...(carried?.ours ? carried.requests : []), ...fresh.map((text, i) => ({ n: base + i + 1, text }))];
  const total = base + fresh.length;

  // files, commits, commands, failures
  const modified = [...(carried?.modified ?? [])];
  const read = [...(carried?.read ?? [])];
  const commits = [...(carried?.commits ?? [])];
  const commands = [...(carried?.commands ?? [])];
  const calls = new Map<string, { name: string; args: Record<string, unknown>; at: number }>();
  const brief: string[] = [];
  const questionCalls = new Set<string>();
  const userDecided: string[] = [];
  const failures: Array<{ key: string; line: string; at: number }> = [];
  const successAt = new Map<string, number>();
  let assistant: string | undefined;
  const assistantLines: string[] = [];
  let toolCalls = 0;
  const roster = new Roster(carried);
  const pendingSubagents = new Map<string, Array<Record<string, unknown>>>();

  blocks.forEach((b, i) => {
    switch (b.kind) {
      case "user": {
        const r = userRequest(b.text);
        if (r) brief.push(`[user] ${clip(r, 80)}`);
        else if (HARNESS_USER_RE.test(b.text.trim())) brief.push(`[harness] ${clip(b.text, 80)}`);
        // each text part is its own harness message: only its leading tag is parsed, the body runs to its final closing tag
        const text = b.text.trim();
        const head = text.match(BACKGROUND_RESULT_HEAD_RE);
        const id = head && attr(head[1], "sessionID");
        if (head && id && attr(head[1], "kind") === "subagent") {
          const end = text.lastIndexOf(BACKGROUND_RESULT_CLOSE);
          const body = text.slice(head[0].length, end >= head[0].length ? end : undefined);
          roster.result(id, attr(head[1], "state") || "completed", attr(head[1], "description") ?? "", body);
        }
        break;
      }
      case "assistant":
        assistant = b.text;
        assistantLines.push(b.text);
        brief.push(`[assistant] ${clip(b.text, 160)}`);
        break;
      case "call": {
        if (b.name && norm(b.name) === "question") questionCalls.add(b.id);
        if (!b.name || NOISE_TOOLS.has(norm(b.name)) || norm(b.name) === "question") break;
        toolCalls++;
        calls.set(b.id, { name: b.name, args: b.args, at: i });
        const dispatched = expandCalls(b.name, b.args).filter((c) => isSubagentTool(c.name)).map((c) => c.args);
        if (dispatched.length) pendingSubagents.set(b.id, dispatched);
        const nested = norm(b.name) === "batch";
        for (const call of expandCalls(b.name, b.args)) {
          const n = norm(call.name);
          const p = pathOf(call.args);
          if (p && READ_TOOLS.has(n)) pushUnique(read, p, 200);
          if (p && WRITE_TOOLS.has(n)) pushUnique(modified, p, 200);
          if (SHELL_TOOLS.has(n)) {
            if (typeof call.args.workdir === "string" && call.args.workdir) pushUnique(read, call.args.workdir, 200);
            if (typeof call.args.command === "string") {
              const cmd = compressCommand(call.args.command);
              const msg = (call.args.command.match(COMMIT_MSG_RE) ?? []).slice(1).find(Boolean);
              if (!msg || nested) pushUnique(commands, cmd, 100);
            }
          }
        }
        const line = toolOneLiner(b.name, b.args);
        if (brief[brief.length - 1] !== line) brief.push(line);
        break;
      }
      case "result": {
        if (questionCalls.has(b.id)) {
          for (const d of questionDecisions(b.text, b.error)) pushUnique(userDecided, d, USER_DECIDED_MAX);
          break;
        }
        const call = calls.get(b.id);
        if (!call) break;
        const key = argKey(call.name, call.args);
        const dispatched = pendingSubagents.get(b.id);
        if (dispatched && !b.error) {
          const ids = [...b.text.matchAll(SUBAGENT_ID_RE)].map((m) => m[1]);
          for (const args of dispatched) {
            const follow = typeof args.sessionID === "string" && args.sessionID.startsWith("ses_") ? args.sessionID : undefined;
            const id = follow ?? ids.shift();
            if (id) roster.dispatch(id, String(args.agent ?? ""), String(args.description ?? ""), !!follow);
          }
        }
        if (b.error) {
          failures.push({ key, line: `[${call.name}] ${toolOneLiner(call.name, call.args).replace(/^\* \S+ ?/, "")} -> ${firstLine(b.text, 200)}`.replace("]  ->", "] ->"), at: i });
          brief.push(`[tool_error] ${call.name}: ${firstLine(b.text, 120)}`);
        } else {
          successAt.set(key, i);
          if (SHELL_TOOLS.has(norm(call.name)) && typeof call.args.command === "string") {
            const m = call.args.command.match(COMMIT_MSG_RE);
            const msg = m && (m[1] ?? m[2] ?? m[3]);
            if (msg) {
              const h = hashFrom(b.text);
              pushUnique(commits, `${h ? `${h}: ` : ""}${clip(msg.replace(/\\"/g, '"').split(/\\n|\n/)[0], 120)}`, 50);
            }
          }
        }
        break;
      }
    }
  });

  // failed tool calls that were not retried successfully later; plus blocker sentences of the last assistant messages
  const blockers: string[] = failures.filter((f) => (successAt.get(f.key) ?? -1) < f.at).map((f) => f.line);
  for (const text of assistantLines.slice(-3)) {
    const line = text.split("\n").map((l) => l.trim()).find((l) => l.length >= 15 && /^["'`*_]?[A-Z`]/.test(l) && BLOCKER_RE.test(l));
    if (line) pushUnique(blockers, clip(line, 200), 20);
  }

  const decisions = [...(carried?.decisions ?? [])];
  for (const p of preferences(fresh)) pushUnique(decisions, p, 50);
  for (const r of [...(options.reflections ?? [])].reverse()) if (r.trim()) pushUnique(decisions, clip(r, 240), 50);
  // answered `question` tool calls: carried ones first, newest USER_DECIDED_MAX overall, kept last so they survive the shrink ladder longest
  const olderDecided = decisions.filter((d) => d.startsWith(USER_DECIDED_PREFIX));
  if (olderDecided.length || userDecided.length) {
    const keep = [...olderDecided];
    for (const d of userDecided) pushUnique(keep, d, USER_DECIDED_MAX);
    while (keep.length > USER_DECIDED_MAX) keep.shift();
    decisions.splice(0, decisions.length, ...decisions.filter((d) => !d.startsWith(USER_DECIDED_PREFIX)), ...keep);
  }

  // current focus: newest substantive requests after the pinned first one
  const later = requests.slice(1);
  const substantive = later.filter((r) => oneLine(r.text).length >= 15);
  const focusList = (substantive.length ? substantive : later).slice(-2);
  const focus = requests[0] && focusList.length ? focusList.map((r) => clip(r.text, 160)).join(" / ") : "";

  // oldest part of a foreign checkpoint / our carried block, bounded once here
  const block = carried?.block ?? "";

  const toolResults = blocks.filter((b) => b.kind === "result").length;
  const data: Data = {
    requests,
    total,
    decisions,
    commits,
    commands,
    modified,
    read,
    blockers,
    assistant,
    objective: carried?.objective ?? "",
    focus,
    brief: collapse(brief),
    subagents: roster.entries(),
    subagentsOlder: roster.older,
    block: block.length > 4000 ? `${block.slice(0, 4000)} ...` : block,
    stats: `Summarized by Blackhole (deterministic, no model call): ${messages.length} messages${checkpoint ? " incl. a previous checkpoint" : ""}, ${toolCalls} tool calls (${toolResults} results; repeated read/grep/glob collapsed, outputs omitted).`,
  };

  let caps = { ...FULL_CAPS };
  let text = render(data, caps);
  let step = 0;
  while (text.length > maxChars && step < SHRINK_STEPS.length) {
    caps = { ...caps, ...SHRINK_STEPS[step++] };
    text = render(data, caps);
  }
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 24).trimEnd()}\n[summary truncated]\n`;
  return {
    summary: text,
    metadata: {
      engine: "blackhole-deterministic",
      sourceMessages: messages.length,
      prunedMessages: rest.length - pruned.length,
      requests: total,
      carriedCheckpoint: !!checkpoint,
      carriedStructured: !!carried?.ours,
      shrinkSteps: step,
      summaryChars: text.length,
    },
  };
}

/** Collapse consecutive identical tool one-liners into `xN`. */
function collapse(lines: string[]): string[] {
  const out: string[] = [];
  const counts: number[] = [];
  for (const l of lines) {
    if (l.startsWith("* ") && out.length && out[out.length - 1] === l) counts[counts.length - 1]++;
    else {
      out.push(l);
      counts.push(1);
    }
  }
  return out.map((l, i) => (counts[i] > 1 ? `${l} x${counts[i]}` : l));
}
