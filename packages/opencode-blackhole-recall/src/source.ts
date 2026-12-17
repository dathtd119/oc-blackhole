// Raw-history sources for recall.
//
// ctx.session.context() is NOT usable: it returns only the messages after the
// last compaction. The message store keeps everything, reachable two ways:
//   1. (primary) read-only bun:sqlite on the server's own DB: tables
//      `session_message` (+ `session_part` for assistant content). Needs no
//      port or credentials and carries `seq` (ledger `sourceSeqs`).
//   2. (fallback) HTTP GET /api/session/{id}/message on the own server (port
//      from argv `--port`, basic auth from OPENCODE_SERVER_PASSWORD).
// Both are read-only and normalize into `StoredMessage`.

import { homedir } from "node:os";
import { join } from "node:path";
import type { StoredMessage } from "./types.ts";

export interface SessionInfo {
  directory?: string;
  projectID?: string;
}

export interface HistorySource {
  kind: "sqlite" | "http";
  /**
   * Messages strictly after `afterID` in order; all messages when `afterID` is
   * undefined. Returns undefined when `afterID` no longer exists (caller reloads).
   */
  messagesAfter(sessionID: string, afterID?: string): Promise<StoredMessage[] | undefined>;
  /** One message, or undefined when absent. */
  message(sessionID: string, messageID: string): Promise<StoredMessage | undefined>;
  sessionInfo(sessionID: string): Promise<SessionInfo | undefined>;
  /** Most recent sessions of the same project, oldest first. */
  projectSessions(projectID: string, limit: number): Promise<string[]>;
  close(): void;
}

type Rec = Record<string, unknown>;

export function defaultDbPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.OPENCODE_DB;
  if (explicit && explicit !== ":memory:") return explicit;
  return join(env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode", "opencode.db");
}

// ── SQLite ─────────────────────────────────────────────────────────────────

interface Db {
  query(sql: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown };
  close(): void;
}

function parseJson(text: unknown): Rec {
  try {
    const v = JSON.parse(String(text));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
  } catch {
    return {};
  }
}

export function createSqliteSource(db: Db): HistorySource {
  type Row = { id: string; session_id: string; type: string; seq: number; time_created: number; data: string };
  const assemble = (rows: Row[], parts: Map<string, Rec[]>): StoredMessage[] =>
    rows.map((row) => {
      const data = parseJson(row.data);
      if (row.type === "assistant") data.content = parts.get(row.id) ?? [];
      const time = (data.time as Rec | undefined)?.created;
      return {
        id: row.id,
        type: row.type,
        seq: row.seq,
        time: typeof time === "number" ? time : row.time_created,
        data,
        sessionID: row.session_id,
      };
    });

  const loadParts = (sessionID: string, afterSeq: number | undefined, messageID?: string): Map<string, Rec[]> => {
    const rows = (messageID
      ? db
          .query("select message_id, data from session_part where session_id = ? and message_id = ? order by message_id, ordinal")
          .all(sessionID, messageID)
      : db
          .query(
            "select message_id, data from session_part where session_id = ? and message_id in (select id from session_message where session_id = ? and seq > ?) order by message_id, ordinal",
          )
          .all(sessionID, sessionID, afterSeq ?? -1)) as Array<{ message_id: string; data: string }>;
    const map = new Map<string, Rec[]>();
    for (const r of rows) {
      const list = map.get(r.message_id) ?? [];
      list.push(parseJson(r.data));
      map.set(r.message_id, list);
    }
    return map;
  };

  return {
    kind: "sqlite",
    async messagesAfter(sessionID, afterID) {
      let afterSeq: number | undefined;
      if (afterID) {
        const row = db.query("select seq from session_message where id = ? and session_id = ?").get(afterID, sessionID) as
          | { seq: number }
          | null
          | undefined;
        if (!row) return undefined;
        afterSeq = row.seq;
      }
      const rows = db
        .query("select id, session_id, type, seq, time_created, data from session_message where session_id = ? and seq > ? order by seq")
        .all(sessionID, afterSeq ?? -1) as Row[];
      return assemble(rows, loadParts(sessionID, afterSeq));
    },
    async message(sessionID, messageID) {
      const row = db
        .query("select id, session_id, type, seq, time_created, data from session_message where session_id = ? and id = ?")
        .get(sessionID, messageID) as Row | null | undefined;
      return row ? assemble([row], loadParts(sessionID, undefined, messageID))[0] : undefined;
    },
    async sessionInfo(sessionID) {
      const row = db.query("select directory, project_id from session_v2 where id = ?").get(sessionID) as
        | { directory: string; project_id: string }
        | null
        | undefined;
      return row ? { directory: row.directory, projectID: row.project_id } : undefined;
    },
    async projectSessions(projectID, limit) {
      const rows = db
        .query("select id from session_v2 where project_id = ? order by time_created desc limit ?")
        .all(projectID, limit) as Array<{ id: string }>;
      return rows.map((r) => r.id).reverse();
    },
    close() {
      db.close();
    },
  };
}

/** Open the server DB read-only via bun:sqlite; undefined when unavailable. */
export async function openSqliteSource(dbPath = defaultDbPath()): Promise<HistorySource | undefined> {
  try {
    const mod = (await import("bun:sqlite")) as { Database: new (p: string, o: { readonly: boolean }) => Db };
    const db = new mod.Database(dbPath, { readonly: true });
    db.query("select count(*) from session_message").get();
    return createSqliteSource(db);
  } catch {
    return undefined;
  }
}

// ── HTTP fallback ──────────────────────────────────────────────────────────

export interface HttpOptions {
  baseUrl?: string;
  password?: string;
  fetch?: typeof fetch;
}

/** `serve --port N [--hostname H]` from argv, else the default OpenCode port. */
export function guessBaseUrl(argv: readonly string[] = process.argv, env: Record<string, string | undefined> = process.env): string {
  const override = env.BLACKHOLE_SERVER_URL;
  if (override) return override.replace(/\/$/, "");
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    if (i >= 0 && argv[i + 1]) return argv[i + 1];
    const eq = argv.find((a) => a.startsWith(`${name}=`));
    return eq?.slice(name.length + 1);
  };
  const port = arg("--port") ?? "4096";
  let host = arg("--hostname") ?? "127.0.0.1";
  if (host === "0.0.0.0" || host === "::") host = "127.0.0.1";
  return `http://${host}:${port}`;
}

export function createHttpSource(opts: HttpOptions = {}): HistorySource {
  const base = (opts.baseUrl ?? guessBaseUrl()).replace(/\/$/, "");
  const password = opts.password ?? process.env.OPENCODE_SERVER_PASSWORD ?? process.env.OPENCODE_PASSWORD;
  const doFetch = opts.fetch ?? fetch;
  const headers: Record<string, string> = password
    ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
    : {};
  const get = async (path: string): Promise<Rec | undefined> => {
    const res = await doFetch(base + path, { headers, signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`recall history HTTP ${res.status} for ${path.split("?")[0]}`);
    return (await res.json()) as Rec;
  };
  const norm = (sessionID: string, m: Rec): StoredMessage => {
    const { id, type, ...rest } = m;
    const time = (m.time as Rec | undefined)?.created;
    return { id: String(id), type: String(type), time: typeof time === "number" ? time : 0, data: rest, sessionID };
  };
  return {
    kind: "http",
    async messagesAfter(sessionID, afterID) {
      // Page newest-first until the anchor (or the beginning) is reached.
      const collected: StoredMessage[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 200; page++) {
        const q = `/api/session/${encodeURIComponent(sessionID)}/message?order=desc&limit=200` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
        const body = await get(q);
        if (!body) return afterID ? undefined : [];
        const data = (body.data as Rec[]) ?? [];
        for (const m of data) {
          if (afterID && m.id === afterID) return collected.reverse();
          collected.push(norm(sessionID, m));
        }
        cursor = ((body.cursor as Rec | undefined)?.next as string | undefined) ?? undefined;
        if (!cursor || data.length === 0) break;
      }
      return afterID ? undefined : collected.reverse();
    },
    async message(sessionID, messageID) {
      const body = await get(`/api/session/${encodeURIComponent(sessionID)}/message/${encodeURIComponent(messageID)}`);
      return body?.data ? norm(sessionID, body.data as Rec) : undefined;
    },
    async sessionInfo(sessionID) {
      const body = await get(`/api/session/${encodeURIComponent(sessionID)}`);
      const d = body?.data as Rec | undefined;
      if (!d) return undefined;
      return { directory: (d.location as Rec | undefined)?.directory as string | undefined, projectID: d.projectID as string | undefined };
    },
    async projectSessions(projectID, limit) {
      const body = await get(`/api/session?limit=${Math.min(limit * 3, 200)}`);
      const list = ((body?.data as Rec[]) ?? []).filter((s) => s.projectID === projectID);
      return list
        .sort((a, b) => Number((b.time as Rec).created) - Number((a.time as Rec).created))
        .slice(0, limit)
        .map((s) => String(s.id))
        .reverse();
    },
    close() {},
  };
}

/** SQLite first, HTTP when bun:sqlite or the DB is unavailable. */
export async function openHistorySource(opts: HttpOptions & { dbPath?: string } = {}): Promise<HistorySource> {
  return (await openSqliteSource(opts.dbPath)) ?? createHttpSource(opts);
}
