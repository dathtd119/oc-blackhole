// Hex-id lookup in the memory ledger written by the oc-blackhole plugin.
//
// Ledger: <root>/<sessionID>/ledger.json, DSH-compatible
//   { version: 1, observations[], archived[], reflections[], cursors }
// observation: { id, timestamp, priority, text, sourceSeqs[], recordedAtSeq }
// reflection:  { id, timestamp, text, sourceIds[] (observation ids) }
// `sourceSeqs` are session_message.seq values. Read-only, size-bounded; an
// absent or malformed ledger degrades to a "no ledger" answer.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_LEDGER_BYTES = 20 * 1024 * 1024;
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
export const HEX_ID = /^[a-f0-9]{12}$/i;

export interface LedgerHit {
  kind: "observation" | "archived" | "reflection";
  fields: Record<string, unknown>;
  /** sourceSeqs of the record (reflections: union over the observations they cite). */
  sourceSeqs: number[];
}

export type LedgerLookup =
  | { status: "no-ledger"; path: string }
  | { status: "not-found"; path: string }
  | { status: "found"; path: string; hit: LedgerHit };

export function ledgerRoot(env: Record<string, string | undefined> = process.env): string {
  if (env.BLACKHOLE_HOME) return env.BLACKHOLE_HOME;
  return join(env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode", "blackhole");
}

const asRecords = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object") : [];
const seqsOf = (r: Record<string, unknown>): number[] =>
  Array.isArray(r.sourceSeqs) ? r.sourceSeqs.filter((n): n is number => typeof n === "number") : [];

export function lookupLedger(memoryId: string, sessionID: string, root = ledgerRoot()): LedgerLookup {
  if (!SAFE_SEGMENT.test(sessionID)) return { status: "no-ledger", path: "" };
  const path = join(root, sessionID, "ledger.json");
  let doc: Record<string, unknown>;
  try {
    if (statSync(path).size > MAX_LEDGER_BYTES) return { status: "no-ledger", path };
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { status: "no-ledger", path };
  }
  const id = memoryId.toLowerCase();
  const observations = asRecords(doc.observations);
  const archived = asRecords(doc.archived);
  const find = (list: Array<Record<string, unknown>>) => list.find((r) => String(r.id).toLowerCase() === id);

  const obs = find(observations);
  if (obs) return { status: "found", path, hit: { kind: "observation", fields: obs, sourceSeqs: seqsOf(obs) } };
  const arc = find(archived);
  if (arc) return { status: "found", path, hit: { kind: "archived", fields: arc, sourceSeqs: seqsOf(arc) } };
  const refl = find(asRecords(doc.reflections));
  if (refl) {
    const cited = new Set((Array.isArray(refl.sourceIds) ? refl.sourceIds : []).map((x) => String(x).toLowerCase()));
    const union = new Set<number>();
    for (const o of [...observations, ...archived]) {
      if (cited.has(String(o.id).toLowerCase())) seqsOf(o).forEach((n) => union.add(n));
    }
    return { status: "found", path, hit: { kind: "reflection", fields: refl, sourceSeqs: [...union].sort((a, b) => a - b) } };
  }
  return { status: "not-found", path };
}
