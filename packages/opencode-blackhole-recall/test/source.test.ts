import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHttpSource, createSqliteSource, guessBaseUrl } from "../src/source.ts";
import { HistoryIndex } from "../src/history.ts";

function memDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`create table session_v2 (id text primary key, project_id text, directory text, time_created integer);
    create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);
    create table session_part (message_id text, session_id text, ordinal integer, type text, call_id text, time_created integer, time_updated integer, data text);`);
  return db;
}
const adapt = (db: DatabaseSync) => ({
  query: (sql: string) => {
    const st = db.prepare(sql);
    return { all: (...p: unknown[]) => st.all(...(p as never[])), get: (...p: unknown[]) => st.get(...(p as never[])) };
  },
  close: () => db.close(),
});

test("sqlite source assembles assistant content from parts, in seq order, incrementally", async () => {
  const db = memDb();
  db.prepare("insert into session_v2 values ('s1','p1','/work',1),('s2','p1','/work',2),('s3','p2','/x',3)").run();
  const ins = db.prepare("insert into session_message values (?,?,?,?,?,?,?)");
  ins.run("m1", "s1", "user", 1, 10, 10, JSON.stringify({ time: { created: 10 }, text: "hello needle" }));
  ins.run("m2", "s1", "assistant", 5, 11, 11, JSON.stringify({ time: { created: 11, completed: 12 }, content: [] }));
  ins.run("m3", "s1", "compaction", 9, 13, 13, JSON.stringify({ status: "completed", time: { created: 13 }, summary: "sum" }));
  const part = db.prepare("insert into session_part values (?,?,?,?,?,?,?,?)");
  part.run("m2", "s1", 1, "tool", "c1", 1, 1, JSON.stringify({ type: "tool", id: "c1", name: "write", state: { status: "completed", input: { path: "/work/a.txt", content: "A\nB" }, content: [{ type: "text", text: "Created" }] } }));
  part.run("m2", "s1", 0, "text", null, 1, 1, JSON.stringify({ type: "text", text: "writing" }));
  const src = createSqliteSource(adapt(db));

  const all = (await src.messagesAfter("s1"))!;
  assert.deepEqual(all.map((m) => [m.id, m.seq]), [["m1", 1], ["m2", 5], ["m3", 9]]);
  const content = all[1].data.content as Array<{ type: string }>;
  assert.deepEqual(content.map((c) => c.type), ["text", "tool"], "parts ordered by ordinal");
  assert.deepEqual((await src.messagesAfter("s1", "m2"))!.map((m) => m.id), ["m3"]);
  assert.equal(await src.messagesAfter("s1", "nope"), undefined);
  assert.equal((await src.message("s1", "m2"))!.type, "assistant");
  assert.equal(await src.message("s1", "zzz"), undefined);
  assert.deepEqual(await src.sessionInfo("s1"), { directory: "/work", projectID: "p1" });
  assert.deepEqual(await src.projectSessions("p1", 10), ["s1", "s2"]);

  const h = new HistoryIndex(src);
  const s = await h.load("s1");
  assert.deepEqual(s.entries.map((e) => `${e.index}:${e.role}`), ["0:user", "1:assistant", "2:tool_result", "3:system"]);
  assert.equal(s.entries[1].files[0], "/work/a.txt");
  assert.equal(s.entries[1].seq, 5);
  src.close();
});

test("http source pages newest-first until the anchor and sends basic auth", async () => {
  const seen: Array<{ url: string; auth?: string }> = [];
  const pages: Record<string, unknown> = {
    "": { data: [{ id: "m5", type: "user", time: { created: 5 }, text: "e" }, { id: "m4", type: "idle", time: { created: 4 } }], cursor: { next: "c1" } },
    c1: { data: [{ id: "m3", type: "user", time: { created: 3 }, text: "c" }, { id: "m2", type: "user", time: { created: 2 }, text: "b" }], cursor: {} },
  };
  const fakeFetch = (async (url: string, init: { headers: Record<string, string> }) => {
    const u = new URL(url);
    seen.push({ url: u.pathname + u.search, auth: init.headers.authorization });
    const body = pages[u.searchParams.get("cursor") ?? ""];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const src = createHttpSource({ baseUrl: "http://127.0.0.1:1234/", password: "pw", fetch: fakeFetch });
  const after = (await src.messagesAfter("ses_x", "m3"))!;
  assert.deepEqual(after.map((m) => m.id), ["m4", "m5"]);
  assert.equal(seen[0].auth, `Basic ${Buffer.from("opencode:pw").toString("base64")}`);
  assert.match(seen[0].url, /order=desc&limit=200/);
  assert.equal(await src.messagesAfter("ses_x", "missing"), undefined);
  assert.deepEqual((await src.messagesAfter("ses_x"))!.map((m) => m.id), ["m2", "m3", "m4", "m5"]);
});

test("guessBaseUrl: argv port/hostname, env override, default", () => {
  assert.equal(guessBaseUrl(["bun", "x", "serve", "--hostname", "0.0.0.0", "--port", "3084"], {}), "http://127.0.0.1:3084");
  assert.equal(guessBaseUrl(["serve", "--port=7000"], {}), "http://127.0.0.1:7000");
  assert.equal(guessBaseUrl([], {}), "http://127.0.0.1:4096");
  assert.equal(guessBaseUrl([], { BLACKHOLE_SERVER_URL: "http://h:1/" }), "http://h:1");
});
