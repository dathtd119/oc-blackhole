import type { HistorySource, SessionInfo } from "../src/source.ts";
import type { StoredMessage } from "../src/types.ts";

let counter = 0;
export function msg(sessionID: string, type: string, data: Record<string, unknown>, seq?: number): StoredMessage {
  counter++;
  const id = `msg_${String(counter).padStart(6, "0")}`;
  return { id, type, seq: seq ?? counter, time: 1_000 + counter, data: { time: { created: 1_000 + counter, completed: 2_000 + counter }, ...data }, sessionID };
}
export const user = (s: string, text: string) => msg(s, "user", { text });
export const assistant = (s: string, content: unknown[]) => msg(s, "assistant", { content });
export const text = (t: string) => ({ type: "text", text: t });
export const tool = (name: string, input: Record<string, unknown>, out = "ok", status = "completed") => ({
  type: "tool",
  id: `call_${++counter}`,
  name,
  state: status === "error" ? { status, input, error: { message: out }, content: [] } : { status, input, content: [{ type: "text", text: out }] },
});

/** In-memory HistorySource over fixed per-session message lists. */
export function fakeSource(sessions: Record<string, StoredMessage[]>, info: Record<string, SessionInfo> = {}): HistorySource & { calls: string[] } {
  const calls: string[] = [];
  return {
    kind: "sqlite",
    calls,
    async messagesAfter(sid, afterID) {
      calls.push(`after:${sid}:${afterID ?? ""}`);
      const all = sessions[sid] ?? [];
      if (!afterID) return [...all];
      const i = all.findIndex((m) => m.id === afterID);
      return i < 0 ? undefined : all.slice(i + 1);
    },
    async message(sid, id) {
      return (sessions[sid] ?? []).find((m) => m.id === id);
    },
    async sessionInfo(sid) {
      return info[sid] ?? { directory: "/proj", projectID: "p1" };
    },
    async projectSessions(_p, limit) {
      return Object.keys(sessions).slice(-limit);
    },
    close() {},
  };
}
