// Unified recall engine shared by the `recall` tool and `/blackhole-recall`.
//
// Dispatch by query shape (as in dsh-blackhole):
//   empty             -> most recent entries
//   `#N:path…`        -> file drill-down into entry N's tool-call content
//   `#N`              -> full expansion of entry N (re-read uncapped from the store)
//   12 hex chars      -> memory-ledger evidence lookup
//   regex-like        -> bounded regex search
//   anything else     -> BM25 substring search
// Modifiers parsed from the query: `scope:all|session`, `mode:file|touched|hybrid`,
// `page:N`; explicit tool parameters override them. Never throws.

import type { RecallEntry, RecallMode, RecallScope, SearchHit, TouchedFile } from "./types.ts";
import { DEFAULT_RECENT, MAX_SCOPE_ENTRIES, MAX_SCOPE_SESSIONS, PAGE_SIZE } from "./types.ts";
import type { HistoryIndex } from "./history.ts";
import { searchEntries } from "./search.ts";
import { expandEntryFile, parseDrillDown } from "./drilldown.ts";
import { HEX_ID, lookupLedger } from "./ledger.ts";
import {
  formatExpandedEntry,
  formatLedgerHit,
  formatRecallOutput,
  formatTouchedOutput,
  presentHistory,
} from "./format.ts";

export interface RecallCall {
  sessionID: string | undefined;
  query?: unknown;
  page?: unknown;
  scope?: unknown;
  mode?: unknown;
}

export interface RecallOutcome {
  ok: boolean;
  text: string;
}

export interface Modifiers {
  scope: RecallScope;
  mode: RecallMode;
  page: number;
  query: string;
}

const ENTRY_PATTERN = /^#(\d+)$/;
const SCOPE_RE = /\bscope:(session|lineage|all)\b/i;
const MODE_RE = /\bmode:(hybrid|file|touched)\b/i;
const PAGE_RE = /\bpage:(\d+)\b/i;

/** Strip `scope:`, `mode:`, `page:` tokens out of a raw query string. */
export function parseModifiers(raw: string): Modifiers {
  const scope = raw.match(SCOPE_RE);
  const mode = raw.match(MODE_RE);
  const page = raw.match(PAGE_RE);
  return {
    scope: scope && scope[1].toLowerCase() === "all" ? "all" : "session",
    mode: mode ? (mode[1].toLowerCase() as RecallMode) : "hybrid",
    page: page ? Math.max(1, parseInt(page[1], 10)) : 1,
    query: raw.replace(SCOPE_RE, "").replace(MODE_RE, "").replace(PAGE_RE, "").replace(/\s+/g, " ").trim(),
  };
}

function resolveModifiers(call: RecallCall): Modifiers {
  const embedded = parseModifiers(typeof call.query === "string" ? call.query : "");
  const mode = typeof call.mode === "string" ? call.mode.toLowerCase() : "";
  const page = typeof call.page === "number" && Number.isFinite(call.page) ? Math.trunc(call.page) : 0;
  return {
    scope: call.scope === "all" ? "all" : embedded.scope,
    mode: mode === "hybrid" || mode === "file" || mode === "touched" ? mode : embedded.mode,
    page: page >= 1 ? page : embedded.page,
    query: embedded.query,
  };
}

/** Entry `n` of a contiguous, ascending entry list. */
export function entryAt(entries: ReadonlyArray<RecallEntry>, n: number): RecallEntry | undefined {
  if (entries.length === 0) return undefined;
  const e = entries[n - entries[0].index];
  return e && e.index === n ? e : undefined;
}

function touchedFiles(entries: ReadonlyArray<RecallEntry>): TouchedFile[] {
  const map = new Map<string, TouchedFile>();
  for (const entry of entries) {
    for (const call of entry.calls) {
      if (!call.contentBearing || !call.path) continue;
      let tf = map.get(call.path);
      if (!tf) map.set(call.path, (tf = { path: call.path, entries: [] }));
      tf.entries.push({ index: entry.index, toolName: call.name });
    }
  }
  return [...map.values()];
}

interface Scope {
  entries: RecallEntry[];
  sessions: number;
  trimmed: boolean;
  cwd?: string;
}

async function collect(history: HistoryIndex, sessionID: string, scope: RecallScope): Promise<Scope> {
  if (scope !== "all") {
    const s = await history.load(sessionID);
    return { entries: s.entries, sessions: 1, trimmed: s.trimmed, cwd: s.cwd };
  }
  const ids = await history.projectSessions(sessionID, MAX_SCOPE_SESSIONS);
  const all: RecallEntry[] = [];
  let trimmed = false;
  let cwd: string | undefined;
  for (const id of ids) {
    const s = await history.load(id);
    if (id === sessionID) cwd = s.cwd;
    trimmed ||= s.trimmed;
    for (const e of s.entries) all.push({ ...e });
  }
  const kept = all.length > MAX_SCOPE_ENTRIES ? all.slice(-MAX_SCOPE_ENTRIES) : all;
  if (kept !== all) trimmed = true;
  kept.forEach((e, i) => {
    e.index = i;
  });
  return { entries: kept, sessions: ids.length, trimmed, cwd };
}

export async function runRecall(call: RecallCall, history: HistoryIndex): Promise<RecallOutcome> {
  try {
    if (!call.sessionID) {
      return { ok: false, text: "No active session available to recall from. Run recall from within a conversation." };
    }
    const mods = resolveModifiers(call);
    const { entries, sessions, trimmed, cwd } = await collect(history, call.sessionID, mods.scope);
    const sessionPrefix = sessions > 1;
    const scopeSuffix = sessionPrefix ? ` (scope: all, ${sessions} sessions; #N numbering is local to this scope — repeat scope:all when drilling in)` : "";
    const trimmedNote = trimmed ? ` (older entries beyond the most recent ${MAX_SCOPE_ENTRIES} are not searchable)` : "";

    if (mods.mode === "touched") {
      return { ok: true, text: presentHistory(formatTouchedOutput(touchedFiles(entries), mods.page, cwd)) };
    }

    if (!mods.query) {
      const recent = entries.slice(-DEFAULT_RECENT);
      return {
        ok: true,
        text: presentHistory(
          formatRecallOutput(recent, { header: `Most recent ${recent.length} entries of the session history${trimmedNote}${scopeSuffix}`, sessionPrefix }),
        ),
      };
    }

    const drill = parseDrillDown(mods.query);
    if (drill) {
      const entry = entryAt(entries, drill.index);
      const body = expandEntryFile(entry, drill);
      const tag = sessionPrefix && entry ? `[session ${entry.sessionId.slice(0, 12)}]\n\n` : "";
      return { ok: true, text: presentHistory(tag + body) };
    }

    const entryMatch = mods.query.match(ENTRY_PATTERN);
    if (entryMatch) {
      const index = parseInt(entryMatch[1], 10);
      const entry = entryAt(entries, index);
      if (!entry) {
        const range = entries.length ? `${entries[0].index}-${entries[entries.length - 1].index}` : "none";
        return { ok: true, text: presentHistory(`Entry #${index} not found; the searched history has entries ${range}. Re-run recall to see valid #N indices.`) };
      }
      const full = await history.expand(entry);
      return { ok: true, text: presentHistory(formatExpandedEntry(full, index, entry.cwd, sessionPrefix)) };
    }

    if (HEX_ID.test(mods.query)) {
      const res = lookupLedger(mods.query, call.sessionID);
      if (res.status === "no-ledger") {
        return { ok: true, text: `No memory ledger exists for session ${call.sessionID} (the blackhole memory plugin has not recorded observations/reflections). Treat ${mods.query} as unknown.` };
      }
      if (res.status === "not-found") {
        return { ok: true, text: `No observation, archived observation or reflection with id ${mods.query} in the session ledger.` };
      }
      const wanted = new Set(res.hit.sourceSeqs);
      const mapped = entries.filter((e) => e.seq !== undefined && wanted.has(e.seq)).map((e) => e.index);
      let body = formatLedgerHit(mods.query, res.hit, mapped);
      if (res.hit.sourceSeqs.length && entries.length && entries.every((e) => e.seq === undefined)) {
        body += "\n(this recall instance reads history over HTTP, which carries no seq; source entries cannot be mapped)";
      }
      return { ok: true, text: presentHistory(body) };
    }

    const outcome = searchEntries(entries, mods.query, mods.mode);
    if (outcome.kind === "refused") return { ok: false, text: outcome.reason };
    if (outcome.hits.length === 0) {
      return { ok: true, text: presentHistory(`No matches for "${mods.query}" in the session history. Try fewer terms or a looser pattern.`) };
    }
    const totalPages = Math.ceil(outcome.hits.length / PAGE_SIZE);
    const page = Math.min(mods.page, totalPages);
    const pageHits: SearchHit[] = outcome.hits.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const notes = (outcome.capped ? " (results capped at 100)" : "") + (outcome.budgetExceeded ? " (regex time budget reached; results partial)" : "");
    const header = totalPages > 1
      ? `Page ${page}/${totalPages} (${outcome.hits.length} matches${notes}${scopeSuffix})`
      : `${outcome.hits.length} matches${notes}${scopeSuffix}`;
    const footer = page < totalPages ? `\n--- Use page:${page + 1} for more results ---` : "";
    return { ok: true, text: presentHistory(formatRecallOutput(pageHits, { query: mods.query, header, sessionPrefix }) + footer) };
  } catch (error) {
    return { ok: false, text: `Recall failed internally (contained): ${error instanceof Error ? error.message : String(error)}` };
  }
}
