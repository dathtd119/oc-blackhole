// Shared types and bounds for the recall plugin (port of dsh-blackhole/src/recall).
//
// Recall reads RAW session history from OpenCode's own store: every message
// ever stored for the session, including those a compaction removed from the
// model context (`ctx.session.context` / GET /context only returns the active
// epoch; the message table and GET /message keep everything).

// ── Bounds ─────────────────────────────────────────────────────────────────

/** Cap on searchable entries per scope (most recent kept; indices stay absolute). */
export const MAX_SCOPE_ENTRIES = 6_000;
/** Cap on stored searchable text of one entry (transcript or tool args). */
export const MAX_ENTRY_TEXT = 16_384;
/** Cap on the extracted search text of one tool call. */
export const MAX_CALL_TEXT = 10_240;
/** Cap on file content kept for `#N:path` drill-down (per call). */
export const DRILL_MAX = 50_000;
/** Cap on the text of one entry when `#N` re-reads it uncapped from the store. */
export const EXPAND_MAX = 50_000;
/** Hard cap on any rendered recall output (chars). */
export const MAX_OUTPUT = 60_000;
export const PAGE_SIZE = 5;
export const DEFAULT_RECENT = 25;
/** Hard cap on ranked search results before paging. */
export const MAX_RESULTS = 100;
/** Sessions searched by `scope:all` (most recent in the same project). */
export const MAX_SCOPE_SESSIONS = 20;

export type RecallScope = "session" | "all";
export type RecallMode = "hybrid" | "file" | "touched";

/** Normalized store message: the HTTP `SessionMessage` shape plus `seq`. */
export interface StoredMessage {
  id: string;
  type: string;
  /** `session_message.seq` (ledger `sourceSeqs` values). Absent when read over HTTP. */
  seq?: number;
  time: number;
  /** Message payload (user: text; assistant: content[] ...). */
  data: Record<string, unknown>;
  sessionID: string;
}

export interface EntryToolCall {
  name: string;
  callId: string;
  path?: string;
  /** True when the call carries a path AND file content (write/edit style). */
  contentBearing: boolean;
  searchText: string;
  content?: { text: string; totalLines: number; truncated: boolean };
  edits?: Array<{ oldText?: string; newText?: string }>;
  oldText?: string;
  newText?: string;
}

export interface RecallEntry {
  /** Ordinal within the scope; what `#N` refers to. */
  index: number;
  messageID: string;
  /** Position among the entries derived from the same message (for uncapped re-read). */
  sub: number;
  seq?: number;
  time: number;
  role: "user" | "assistant" | "tool_result" | "system";
  sessionId: string;
  cwd?: string;
  summary: string;
  transcriptText: string;
  callsArgText: string;
  rawLength: number;
  calls: EntryToolCall[];
  files: string[];
  isError?: boolean;
}

export interface FileMatch {
  toolName: string;
  path: string;
  lineCount: number;
  snippet?: string;
}

export interface TouchedFile {
  path: string;
  entries: Array<{ index: number; toolName: string }>;
}

export interface SearchHit extends RecallEntry {
  snippet?: string;
  matchCount?: number;
  fileMatches?: FileMatch[];
}
