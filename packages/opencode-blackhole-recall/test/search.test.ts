import { test } from "node:test";
import assert from "node:assert/strict";
import { catastrophicPattern, looksLikeRegex, queryTerms, rankBm25, searchEntries, windowedTest } from "../src/search.ts";
import { messageToEntries } from "../src/entries.ts";
import { assistant, text, user } from "./helpers.ts";
import type { RecallEntry } from "../src/types.ts";

function entriesFor(texts: string[]): RecallEntry[] {
  const out: RecallEntry[] = [];
  for (const t of texts) out.push(...messageToEntries(user("s", t), { sessionId: "s" }));
  out.forEach((e, i) => (e.index = i));
  return out;
}

test("queryTerms strips stopwords, edge punctuation and duplicates", () => {
  assert.deepEqual(queryTerms("What is the Needle-7731?"), ["needle-7731"]);
  assert.deepEqual(queryTerms("the of"), ["the", "of"]); // all stopwords: keep raw
  assert.deepEqual(queryTerms("foo foo bar"), ["foo", "bar"]);
});

test("looksLikeRegex: strong syntax only", () => {
  assert.equal(looksLikeRegex("src/foo.ts"), false);
  assert.equal(looksLikeRegex("why failing?"), false);
  assert.equal(looksLikeRegex("a|b"), true);
  assert.equal(looksLikeRegex("^start"), true);
  assert.equal(looksLikeRegex("foo\\d+"), true);
});

test("BM25 ranks rarer and denser matches first", () => {
  const e = entriesFor([
    "deploy deploy deploy notes",
    "deploy checklist with zebra-marker",
    "unrelated chatter about lunch",
    "deploy once",
  ]);
  const ranked = rankBm25(e, ["zebra-marker", "deploy"], "hybrid").sort((a, b) => b.score - a.score);
  assert.equal(ranked[0].index, 1, "entry with the rare term wins");
  assert.ok(!ranked.some((r) => r.index === 2), "non-matching entry excluded");
  const out = searchEntries(e, "zebra-marker deploy", "hybrid");
  assert.equal(out.kind, "results");
  if (out.kind === "results") {
    assert.equal(out.hits[0].index, 1);
    assert.ok(out.hits[0].snippet?.includes("zebra-marker"));
  }
});

test("BM25 is substring based and case-insensitive; results capped at 100", () => {
  const many = entriesFor(Array.from({ length: 150 }, (_, i) => `Entry ${i} mentions NeedleX`));
  const out = searchEntries(many, "needlex", "hybrid");
  assert.equal(out.kind === "results" && out.hits.length, 100);
  assert.equal(out.kind === "results" && out.capped, true);
});

test("regex search matches per line and reports snippet", () => {
  const e = entriesFor(["first line\nERR-1234 happened here\nlast", "nothing"]);
  const out = searchEntries(e, "ERR-\\d{4}", "hybrid");
  assert.equal(out.kind, "results");
  if (out.kind === "results") {
    assert.equal(out.hits.length, 1);
    assert.match(out.hits[0].snippet ?? "", /ERR-1234/);
  }
});

test("catastrophic regexes are refused", () => {
  for (const p of ["(a+)+$", "(a|aa)+", "(.*a){20}", "(a+)*b", "(\\w+)\\1", "a*a*a*a*b", ".*.*.*.*x"]) {
    assert.equal(catastrophicPattern(p), true, p);
    const out = searchEntries(entriesFor(["aaaa"]), p, "hybrid");
    assert.equal(out.kind, "refused", p);
  }
  for (const p of ["foo|bar", "^abc\\d+", "(a|b)?c", "[a-z]+\\.ts", "id=\\d+.*done", "(?:ab){2}"]) {
    assert.equal(catastrophicPattern(p), false, p);
  }
});

test("overlong query and pattern are refused", () => {
  assert.equal(searchEntries([], "x".repeat(501), "hybrid").kind, "refused");
  assert.equal(searchEntries([], "(" + "a".repeat(300) + ")", "hybrid").kind, "refused");
});

test("invalid regex falls back to its literal form", () => {
  const e = entriesFor(["compile C++ code", "plain"]);
  const out = searchEntries(e, "C++", "hybrid");
  assert.equal(out.kind === "results" && out.hits.length, 1);
});

test("windowedTest honours its deadline (time budget)", () => {
  const deadline = Date.now() - 1;
  const r = windowedTest(/x/i, "xxx\nyyy", deadline);
  assert.deepEqual([r.match, r.timedOut], [false, true]);
  const ok = windowedTest(/y+/i, "xxx\nyyy", Date.now() + 1000);
  assert.deepEqual([ok.match, ok.line], [true, 1]);
});

test("a pathological-but-accepted pattern stays within the budget", () => {
  // 3 unbounded quantifiers is allowed; short windows bound the work per regex call.
  const hay = "a".repeat(5000) + "!";
  const e = entriesFor(Array.from({ length: 30 }, () => hay));
  const t0 = Date.now();
  const out = searchEntries(e, "a+a*a+b", "hybrid", { budgetMs: 300 });
  assert.equal(out.kind, "results");
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0}ms`);
});

test("mode:file searches tool-call content only", () => {
  const m = assistant("s", [text("talking about banana"), { type: "tool", id: "c1", name: "write", state: { status: "completed", input: { path: "/a.ts", content: "const kiwi = 1" }, content: [] } }]);
  const e = messageToEntries(m, { sessionId: "s" });
  e.forEach((x, i) => (x.index = i));
  const hybrid = searchEntries(e, "banana", "hybrid");
  const file = searchEntries(e, "banana", "file");
  const kiwi = searchEntries(e, "kiwi", "file");
  assert.equal(hybrid.kind === "results" && hybrid.hits.length, 1);
  assert.equal(file.kind === "results" && file.hits.length, 0);
  assert.equal(kiwi.kind === "results" && kiwi.hits[0].fileMatches?.[0].path, "/a.ts");
});

test("long lines are matched across overlapping windows", () => {
  const line = "x".repeat(400) + "NEEDLE-42" + "y".repeat(400);
  const e = entriesFor([line]);
  const out = searchEntries(e, "NEEDLE-\\d+", "hybrid");
  assert.equal(out.kind === "results" && out.hits.length, 1);
});
