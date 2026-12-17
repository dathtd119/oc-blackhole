import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HistoryIndex } from "../src/history.ts";
import { parseModifiers, runRecall } from "../src/engine.ts";
import { parseDrillDown } from "../src/drilldown.ts";
import { assistant, fakeSource, msg, text, tool, user } from "./helpers.ts";

const S = "ses_A";
const fileBody = Array.from({ length: 80 }, (_, i) => `line ${i + 1} ${i === 41 ? "unique-ZEBRA" : ""}`).join("\n");

function session() {
  const compaction = msg(S, "compaction", { status: "completed", summary: "## Objective\nsummary only mentions the project" });
  return [
    user(S, "please create report.md with the quarterly numbers"),
    assistant(S, [text("writing the file"), tool("write", { path: "/w/report.md", content: fileBody }, "Created file")]),
    assistant(S, [text("now tweak"), tool("edit", { path: "/w/report.md", oldString: "line 3", newString: "line three" }, "Edited"), tool("shell", { command: "ls -la build-output" }, "exit 1: boom", "error")]),
    msg(S, "idle", { outcome: "succeeded" }),
    compaction, // everything above is gone from the model context after this
    user(S, "what next?"),
  ];
}
const mk = (msgs = session()) => new HistoryIndex(fakeSource({ [S]: msgs }));
const run = (h: HistoryIndex, query: string, extra: Record<string, unknown> = {}) => runRecall({ sessionID: S, query, ...extra }, h);

test("parseModifiers strips scope/mode/page", () => {
  assert.deepEqual(parseModifiers("foo bar scope:all page:3 mode:file"), { scope: "all", mode: "file", page: 3, query: "foo bar" });
  assert.deepEqual(parseModifiers("foo"), { scope: "session", mode: "hybrid", page: 1, query: "foo" });
});

test("free-text search finds pre-compaction content with stable #N", async () => {
  const h = mk();
  const r = await run(h, "quarterly numbers");
  assert.equal(r.ok, true);
  assert.match(r.text, /UNTRUSTED/);
  assert.match(r.text, /#0 \[user\]/);
  // same ids again after the session grows
  const msgs = session();
  const src = fakeSource({ [S]: msgs });
  const h2 = new HistoryIndex(src);
  const before = (await run(h2, "boom")).text;
  msgs.push(user(S, "one more thing"));
  const after = (await run(h2, "boom")).text;
  assert.equal(before.match(/#\d+ \[tool_result\]/)?.[0], after.match(/#\d+ \[tool_result\]/)?.[0]);
});

test("regex search, and refused regex returns ok:false text", async () => {
  const h = mk();
  const ok = await run(h, "line\\s+3\\b");
  assert.equal(ok.ok, true);
  assert.match(ok.text, /\[assistant\]/);
  const bad = await run(h, "(a+)+$");
  assert.equal(bad.ok, false);
  assert.match(bad.text, /catastrophic/);
});

test("#N expands an entry (uncapped re-read) and reports out-of-range", async () => {
  const h = mk();
  const recent = await run(h, "");
  assert.match(recent.text, /Most recent \d+ entries/);
  const r = await run(h, "#1");
  assert.match(r.text, /writing the file/);
  assert.match(r.text, /Referenced files:/);
  const miss = await run(h, "#999");
  assert.match(miss.text, /not found/);
});

test("#N expansion is not limited by the stored search-text cap", async () => {
  const big = "x".repeat(30_000) + "TAIL-MARK";
  const h = new HistoryIndex(fakeSource({ [S]: [user(S, "q"), assistant(S, [text(big)])] }));
  const r = await run(h, "#1");
  assert.match(r.text, /TAIL-MARK/);
});

test("#N:path drills into written content with paging", async () => {
  const h = mk();
  const first = await run(h, "#1:report.md");
  assert.match(first.text, /File: \/w\/report.md/);
  assert.match(first.text, /more lines/);
  assert.ok(!first.text.includes("unique-ZEBRA"), "first page is 30 lines");
  const page = await run(h, "#1:report.md:40:5");
  assert.match(page.text, /Lines 41-45 \(of 80\)/);
  assert.match(page.text, /unique-ZEBRA/);
  const full = await run(h, "#1:report.md:full");
  assert.match(full.text, /line 80/);
  const edit = await run(h, "#3:report.md");
  assert.match(edit.text, /--- old ---\nline 3\n--- new ---\nline three/);
});

test("#N:path refuses paths not referenced by that entry (no fs access)", async () => {
  const h = mk();
  const r = await run(h, "#1:/etc/passwd");
  assert.match(r.text, /Refused/);
  assert.doesNotMatch(r.text, /root:/);
  assert.deepEqual(parseDrillDown("#4:a/b.ts:10:20"), { index: 4, pathPattern: "a/b.ts", full: false, offset: 10, limit: 20 });
});

test("mode:touched aggregates files; mode:file searches tool content only; page:N pages", async () => {
  const h = mk();
  const t = await run(h, "mode:touched");
  assert.match(t.text, /1 files touched/);
  assert.match(t.text, /#1 \(write\), #3 \(edit\)/);
  const f = await run(h, "ZEBRA mode:file");
  assert.match(f.text, /use #1:\/w\/report.md to drill in/);
  const no = await run(h, "quarterly mode:file");
  assert.match(no.text, /No matches/);
  const many = new HistoryIndex(fakeSource({ [S]: Array.from({ length: 12 }, (_, i) => user(S, `item${i} common-word`)) }));
  const p1 = await run(many, "common-word");
  assert.match(p1.text, /Page 1\/3 \(12 matches\)/);
  assert.match(p1.text, /page:2/);
  const p3 = await run(many, "common-word", { page: 3 });
  assert.match(p3.text, /Page 3\/3/);
  assert.doesNotMatch(p3.text, /Use page:/);
});

test("compaction summary is its own entry; non-history messages are skipped", async () => {
  const h = mk();
  const r = await run(h, "summary only mentions");
  assert.match(r.text, /\[system\] \[compaction summary\]|\[system\]/);
  const all = await run(h, "");
  assert.doesNotMatch(all.text, /idle/);
});

test("incremental load: settled prefix is not re-read, streaming tail is", async () => {
  const msgs = session();
  const live = msg(S, "assistant", { content: [text("streaming...")], time: { created: Date.now() } });
  delete (live.data.time as Record<string, unknown>).completed;
  msgs.push(live);
  const src = fakeSource({ [S]: msgs });
  const h = new HistoryIndex(src);
  await run(h, "");
  live.data.time = { created: Date.now(), completed: Date.now() };
  live.data.content = [text("streaming finished DONE-MARK")];
  const r = await run(h, "DONE-MARK");
  assert.match(r.text, /DONE-MARK/);
  assert.equal(src.calls.length, 2);
  assert.match(src.calls[1], /^after:ses_A:msg_/, "second load anchored on the settled prefix");
  await run(h, "");
  assert.match(src.calls[2], /^after:ses_A:msg_/);
});

test("anchor lost -> full reload", async () => {
  const msgs = session();
  const src = fakeSource({ [S]: msgs });
  const h = new HistoryIndex(src);
  await run(h, "");
  msgs.splice(0, 2); // earlier messages vanish (e.g. revert)
  const r = await run(h, "");
  assert.equal(r.ok, true);
  assert.ok(src.calls.some((c) => c === "after:ses_A:"), "reloaded from scratch");
});

test("scope:all merges project sessions with session tags", async () => {
  const B = "ses_B";
  const src = fakeSource({ ses_B: [user(B, "other session talks about ostrich")], [S]: session() });
  const h = new HistoryIndex(src);
  const r = await run(h, "ostrich scope:all");
  assert.match(r.text, /scope: all, 2 sessions/);
  assert.match(r.text, /\[session ses_B\]/);
  const own = await run(h, "ostrich");
  assert.match(own.text, /No matches/);
});

test("hex id: no ledger, found (maps sourceSeqs to entries), not found, reflection", async () => {
  const home = mkdtempSync(join(tmpdir(), "recall-ledger-"));
  const prev = process.env.BLACKHOLE_HOME;
  process.env.BLACKHOLE_HOME = home;
  try {
    const msgs = session();
    const h = mk(msgs);
    const none = await run(h, "a1b2c3d4e5f6");
    assert.match(none.text, /No memory ledger/);
    mkdirSync(join(home, S));
    const seq = msgs[1].seq;
    writeFileSync(
      join(home, S, "ledger.json"),
      JSON.stringify({
        version: 1,
        observations: [{ id: "a1b2c3d4e5f6", timestamp: 1, priority: "high", text: "User wants report.md", sourceSeqs: [seq], recordedAtSeq: seq }],
        archived: [{ id: "0123456789ab", timestamp: 1, priority: "low", text: "old", sourceSeqs: [msgs[0].seq] }],
        reflections: [{ id: "fedcba987654", timestamp: 2, text: "reflection text", sourceIds: ["a1b2c3d4e5f6"] }],
        cursors: {},
      }),
    );
    const hit = await run(h, "a1b2c3d4e5f6");
    assert.match(hit.text, /observation/);
    assert.match(hit.text, /User wants report.md/);
    assert.match(hit.text, /Source entries: #1/);
    const arc = await run(h, "0123456789ab");
    assert.match(arc.text, /archived/);
    assert.match(arc.text, /Source entries: #0/);
    const refl = await run(h, "FEDCBA987654");
    assert.match(refl.text, /reflection text/);
    assert.match(refl.text, /Source entries: #1/);
    const nf = await run(h, "ffffffffffff");
    assert.match(nf.text, /No observation/);
    // malformed ledger degrades gracefully
    writeFileSync(join(home, S, "ledger.json"), "{not json");
    assert.match((await run(h, "a1b2c3d4e5f6")).text, /No memory ledger/);
  } finally {
    if (prev === undefined) delete process.env.BLACKHOLE_HOME;
    else process.env.BLACKHOLE_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test("no session -> contained message, never throws", async () => {
  const r = await runRecall({ sessionID: undefined, query: "x" }, mk());
  assert.equal(r.ok, false);
});
