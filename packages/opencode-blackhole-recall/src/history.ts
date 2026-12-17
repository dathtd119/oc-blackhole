// Lazy, incremental per-session entry index over a HistorySource.
//
// Messages are append-only, so a session is indexed once and afterwards only
// the tail after the last "final" message is re-read (an assistant message
// still streaming, or a running compaction, is not final and is re-read until
// it settles). `#N` indices are absolute within a session: trimming old
// entries past MAX_SCOPE_ENTRIES never renumbers the survivors.

import type { HistorySource, SessionInfo } from "./source.ts";
import type { RecallEntry, StoredMessage } from "./types.ts";
import { EXPAND_MAX, MAX_SCOPE_ENTRIES } from "./types.ts";
import { messageToEntries } from "./entries.ts";

const MAX_CACHED_SESSIONS = 8;
/** An unfinished assistant message older than this is treated as final (interrupted). */
const STALE_MS = 10 * 60_000;

interface Cached {
  id: string;
  final: boolean;
  entries: RecallEntry[];
}

interface SessionCache {
  info: SessionInfo | undefined;
  messages: Cached[];
  /** Entries dropped from the front so far (keeps indices absolute). */
  dropped: number;
  trimmed: boolean;
}

export interface SessionEntries {
  sessionId: string;
  cwd?: string;
  entries: RecallEntry[];
  trimmed: boolean;
}

export function isFinal(msg: StoredMessage, now = Date.now()): boolean {
  if (msg.type === "assistant") {
    const t = msg.data.time as { completed?: number } | undefined;
    return typeof t?.completed === "number" || now - msg.time > STALE_MS;
  }
  if (msg.type === "compaction") {
    const status = msg.data.status;
    return status === undefined || status === "completed" || status === "failed";
  }
  return true;
}

export class HistoryIndex {
  private readonly sessions = new Map<string, SessionCache>();
  private readonly source: HistorySource;
  private readonly now: () => number;
  constructor(source: HistorySource, now: () => number = Date.now) {
    this.source = source;
    this.now = now;
  }

  /** Entries of one session, refreshed incrementally. */
  async load(sessionID: string): Promise<SessionEntries> {
    let cache = this.sessions.get(sessionID);
    if (!cache) {
      cache = { info: undefined, messages: [], dropped: 0, trimmed: false };
      cache.info = await this.source.sessionInfo(sessionID).catch(() => undefined);
    }
    this.sessions.delete(sessionID);
    this.sessions.set(sessionID, cache);
    if (this.sessions.size > MAX_CACHED_SESSIONS) {
      this.sessions.delete(this.sessions.keys().next().value as string);
    }

    // Keep only the settled prefix, then read everything after it.
    let keep = 0;
    while (keep < cache.messages.length && cache.messages[keep].final) keep++;
    cache.messages.length = keep;
    const anchor = keep > 0 ? cache.messages[keep - 1].id : undefined;
    let fresh = await this.source.messagesAfter(sessionID, anchor);
    if (fresh === undefined) {
      cache.messages = [];
      cache.dropped = 0;
      cache.trimmed = false;
      fresh = (await this.source.messagesAfter(sessionID)) ?? [];
    }
    const now = this.now();
    for (const msg of fresh) {
      const entries = messageToEntries(msg, { sessionId: sessionID, cwd: cache.info?.directory });
      cache.messages.push({ id: msg.id, final: isFinal(msg, now), entries });
    }
    this.trim(cache);

    const entries: RecallEntry[] = [];
    let index = cache.dropped;
    for (const m of cache.messages) {
      for (const e of m.entries) {
        e.index = index++;
        entries.push(e);
      }
    }
    return { sessionId: sessionID, cwd: cache.info?.directory, entries, trimmed: cache.trimmed };
  }

  private trim(cache: SessionCache): void {
    let total = cache.messages.reduce((n, m) => n + m.entries.length, 0);
    while (total > MAX_SCOPE_ENTRIES && cache.messages.length > 1) {
      const dropped = cache.messages.shift() as Cached;
      total -= dropped.entries.length;
      cache.dropped += dropped.entries.length;
      cache.trimmed = true;
    }
  }

  async info(sessionID: string): Promise<SessionInfo | undefined> {
    return this.sessions.get(sessionID)?.info ?? (await this.source.sessionInfo(sessionID).catch(() => undefined));
  }

  /** Sessions searched by scope:all: the caller's project, oldest first. */
  async projectSessions(sessionID: string, limit: number): Promise<string[]> {
    const info = await this.info(sessionID);
    if (!info?.projectID) return [sessionID];
    const ids = await this.source.projectSessions(info.projectID, limit).catch(() => [] as string[]);
    if (!ids.includes(sessionID)) ids.push(sessionID);
    return ids;
  }

  /** Re-read one entry's source message without the per-entry text cap. */
  async expand(entry: RecallEntry): Promise<RecallEntry> {
    try {
      const msg = await this.source.message(entry.sessionId, entry.messageID);
      if (!msg) return entry;
      const rebuilt = messageToEntries(msg, { sessionId: entry.sessionId, cwd: entry.cwd, textCap: EXPAND_MAX })[entry.sub];
      return rebuilt ? { ...rebuilt, index: entry.index } : entry;
    } catch {
      return entry;
    }
  }

  close(): void {
    this.source.close();
  }
}
