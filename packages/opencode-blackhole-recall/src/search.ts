// BM25-ranked and bounded-regex search over recall entries.
//
// Ported from dsh-blackhole/src/recall/search.ts. Regex safety is a hard
// requirement (the pattern comes from the model or the user):
//  - query / pattern length caps;
//  - one-pass structural refusal of exponential shapes (`(a+)+`, `(a|aa)*`,
//    backreferences, large bounded repeats of complex groups);
//  - a cap on unbounded quantifiers (`*`, `+`, `{n,}`): backtracking is
//    polynomial of that degree, so with the per-line window below it stays
//    bounded;
//  - the haystack is tested in short per-line windows, never as one big string;
//  - a wall-clock budget checked between windows, and a hard result cap.
// An invalid regex falls back to its escaped literal, which is safe.
// Natural-language queries use substring BM25 (no regex is ever built from them).

import type { FileMatch, RecallEntry, RecallMode, SearchHit } from "./types.ts";
import { MAX_RESULTS } from "./types.ts";
import { entrySearchText } from "./entries.ts";

export type SearchOutcome =
  | { kind: "refused"; reason: string }
  | { kind: "results"; hits: SearchHit[]; capped: boolean; budgetExceeded: boolean };

export const MAX_QUERY_LENGTH = 500;
export const MAX_PATTERN_LENGTH = 256;
const MAX_BOUNDED_REPEAT = 10;
const MAX_UNBOUNDED_QUANTIFIERS = 3;
const REGEX_HAYSTACK_CAP = 20_000;
/**
 * A regex is only ever run against spans of at most REGEX_WINDOW chars (longer
 * lines use overlapping windows, step REGEX_STEP): with <= 3 unbounded
 * quantifiers V8 needs ~0.1s for a worst-case 160-char span (measured: ~6s at
 * 500), so the wall-clock budget is overshot by at most one window.
 */
const REGEX_WINDOW = 160;
const REGEX_STEP = 120;
const DEFAULT_BUDGET_MS = 1_500;

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Strong regex syntax only; `.` and `?` alone stay literal (file names, questions). */
export const looksLikeRegex = (query: string): boolean => /[|\\^$*+()[\]{}]/.test(query);

/**
 * Conservative single-pass refusal check for catastrophic backtracking.
 * Produces false positives on purpose: refusing a borderline pattern beats a hang.
 */
export function catastrophicPattern(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return true;
  if (/\\[1-9]|\\k[<']/i.test(pattern)) return true;
  type Group = { innerHasQuantifier: boolean; innerHasAlternation: boolean };
  const stack: Group[] = [];
  let unbounded = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      while (j < pattern.length && pattern[j] !== "]") {
        if (pattern[j] === "\\") j++;
        j++;
      }
      if (pattern[j] === "]") i = j;
      continue;
    }
    if (ch === "(") {
      stack.push({ innerHasQuantifier: false, innerHasAlternation: false });
      continue;
    }
    if (ch === ")") {
      const top = stack.pop();
      if (!top) continue;
      const next = pattern[i + 1];
      const complex = top.innerHasQuantifier || top.innerHasAlternation;
      if (next === "+" || next === "*") {
        if (complex) return true;
      } else if (next === "?") {
        if (stack.length > 0) stack[stack.length - 1].innerHasQuantifier = true;
        continue;
      } else if (next === "{") {
        const end = pattern.indexOf("}", i + 2);
        const body = end === -1 ? "" : pattern.slice(i + 2, end);
        const open = /,\s*$/.test(body);
        const nums = body.match(/\d+/g);
        const max = nums ? Math.max(...nums.map(Number)) : Infinity;
        if ((open || max > MAX_BOUNDED_REPEAT) && complex) return true;
        if (open) unbounded++;
        i = end === -1 ? i : end;
        if (stack.length > 0) stack[stack.length - 1].innerHasQuantifier = true;
      } else if (stack.length > 0 && complex) {
        stack[stack.length - 1].innerHasQuantifier = true;
      }
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1].innerHasAlternation = true;
      continue;
    }
    if (ch === "+" || ch === "*") {
      unbounded++;
      if (stack.length > 0) stack[stack.length - 1].innerHasQuantifier = true;
    } else if (ch === "?" || ch === "{") {
      if (ch === "{") {
        const end = pattern.indexOf("}", i + 1);
        const body = end === -1 ? "" : pattern.slice(i + 1, end);
        if (/^\d+,\s*$/.test(body)) unbounded++;
      }
      if (stack.length > 0) stack[stack.length - 1].innerHasQuantifier = true;
    }
  }
  return unbounded > MAX_UNBOUNDED_QUANTIFIERS;
}

function compileRegex(raw: string): { kind: "refused"; reason: string } | { kind: "ok"; regex: RegExp } {
  if (raw.length > MAX_PATTERN_LENGTH) {
    return { kind: "refused", reason: `regex pattern too long (${raw.length} chars; cap ${MAX_PATTERN_LENGTH})` };
  }
  let regex: RegExp;
  try {
    regex = new RegExp(raw, "i");
  } catch {
    return { kind: "ok", regex: new RegExp(escapeRegex(raw), "i") };
  }
  if (catastrophicPattern(raw)) {
    return {
      kind: "refused",
      reason:
        "regex pattern refused: backreferences, nested/alternated quantifiers or more than " +
        `${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers can cause catastrophic backtracking; simplify it or use plain text`,
    };
  }
  return { kind: "ok", regex };
}

/** Test a regex against text in bounded windows; `deadline` aborts early. */
export function windowedTest(regex: RegExp, text: string, deadline: number): { match: boolean; line?: number; timedOut: boolean } {
  const lines = text.split("\n");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    for (let off = 0; ; off += REGEX_STEP) {
      if (Date.now() > deadline) return { match: false, timedOut: true };
      const span = line.length <= REGEX_WINDOW ? line : line.slice(off, off + REGEX_WINDOW);
      if (regex.test(span)) return { match: true, line: li, timedOut: false };
      if (off + REGEX_WINDOW >= line.length) break;
    }
  }
  return { match: false, timedOut: false };
}

// ── Snippets / file matches ────────────────────────────────────────────────

function contextSnippet(lines: string[], matchIdx: number, contextLines = 2): string {
  const start = Math.max(0, matchIdx - contextLines);
  const end = Math.min(lines.length, matchIdx + contextLines + 1);
  const parts: string[] = [];
  if (start > 0) parts.push(`...(${start} lines above)`);
  parts.push(...lines.slice(start, end).map((l) => (l.length > 400 ? l.slice(0, 400) + "…" : l)));
  if (end < lines.length) parts.push(`...(${lines.length - end} lines below)`);
  return parts.join("\n");
}

function fileMatchesBy(entry: RecallEntry, test: (line: string) => boolean): FileMatch[] {
  const out: FileMatch[] = [];
  for (const call of entry.calls) {
    if (!call.contentBearing || !call.path || !call.searchText) continue;
    const matching = call.searchText.split("\n").filter(test);
    if (matching.length > 0) {
      out.push({ toolName: call.name, path: call.path, lineCount: matching.length, snippet: matching[0].slice(0, 300) });
    }
  }
  return out;
}

// ── BM25 (substring terms) ─────────────────────────────────────────────────

const BM25_K = 1.2;
const BM25_B = 0.75;

const STOPWORDS = new Set(
  ("the a an is are was were be been being have has had do does did will would could should may might can shall " +
    "of in to for with on at from by as into through during before after above below between out off over under " +
    "again further then once here there when where why how all both each few more most other some such no nor not " +
    "only own same so than too very just about it its that this what which who whom these those").split(" "),
);

/** Lowercase query terms: stopwords and edge punctuation stripped, de-duplicated. */
export function queryTerms(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/^[("'`]+|[)"'`?!,;:.]+$/g, ""))
    .filter((t) => t.length > 0);
  const meaningful = raw.filter((t) => !STOPWORDS.has(t) && t.length > 1);
  return [...new Set(meaningful.length > 0 ? meaningful : raw)];
}

function countOccurrences(hay: string, term: string): number {
  let count = 0;
  for (let i = hay.indexOf(term); i !== -1; i = hay.indexOf(term, i + term.length)) count++;
  return count;
}

const haystack = (entry: RecallEntry, mode: RecallMode): string =>
  `${entry.role} ${entrySearchText(entry, mode)} ${entry.files.join(" ")}`.toLowerCase();

export function rankBm25(entries: ReadonlyArray<RecallEntry>, terms: string[], mode: RecallMode): Array<{ index: number; score: number; matched: number }> {
  const docs = entries.map((e) => haystack(e, mode));
  const n = docs.length;
  const avgDl = docs.reduce((s, d) => s + d.length, 0) / Math.max(n, 1);
  const tfs = docs.map((d) => terms.map((t) => countOccurrences(d, t)));
  const df = terms.map((_, ti) => tfs.reduce((c, tf) => c + (tf[ti] > 0 ? 1 : 0), 0));
  const out: Array<{ index: number; score: number; matched: number }> = [];
  for (let i = 0; i < n; i++) {
    let score = 0;
    let matched = 0;
    for (let ti = 0; ti < terms.length; ti++) {
      const tf = tfs[i][ti];
      if (tf === 0) continue;
      matched++;
      const idf = Math.log((n - df[ti] + 0.5) / (df[ti] + 0.5) + 1);
      score += (idf * tf * (BM25_K + 1)) / (tf + BM25_K * (1 - BM25_B + (BM25_B * docs[i].length) / avgDl));
    }
    if (matched > 0) out.push({ index: i, score, matched });
  }
  return out;
}

// ── Entry search ───────────────────────────────────────────────────────────

export function searchEntries(
  entries: ReadonlyArray<RecallEntry>,
  query: string,
  mode: RecallMode,
  opts: { budgetMs?: number } = {},
): SearchOutcome {
  const rawQuery = query.trim();
  if (rawQuery.length === 0) return { kind: "results", hits: [], capped: false, budgetExceeded: false };
  if (rawQuery.length > MAX_QUERY_LENGTH) {
    return { kind: "refused", reason: `query too long (${rawQuery.length} chars; cap ${MAX_QUERY_LENGTH})` };
  }

  if (looksLikeRegex(rawQuery)) {
    const compiled = compileRegex(rawQuery);
    if (compiled.kind === "refused") return compiled;
    const regex = compiled.regex;
    const deadline = Date.now() + (opts.budgetMs ?? DEFAULT_BUDGET_MS);
    const hits: SearchHit[] = [];
    let capped = false;
    let budgetExceeded = false;
    for (const entry of entries) {
      if (hits.length >= MAX_RESULTS) {
        capped = true;
        break;
      }
      const text = entrySearchText(entry, mode).slice(0, REGEX_HAYSTACK_CAP);
      const r = windowedTest(regex, text, deadline);
      if (r.timedOut) {
        budgetExceeded = true;
        break;
      }
      let matchLine = r.match ? r.line : undefined;
      if (!r.match && entry.files.length > 0) {
        if (windowedTest(regex, entry.files.join("\n"), deadline).match) matchLine = -1;
      }
      if (matchLine === undefined) continue;
      const lines = text.split("\n");
      const hit: SearchHit = {
        ...entry,
        snippet: matchLine >= 0 ? contextSnippet(lines, matchLine) : undefined,
        matchCount: 1,
      };
      const fm = fileMatchesBy(entry, (l) => windowedTest(regex, l, Infinity).match);
      if (fm.length > 0) hit.fileMatches = fm;
      hits.push(hit);
    }
    return { kind: "results", hits, capped, budgetExceeded };
  }

  const terms = queryTerms(rawQuery);
  if (terms.length === 0) return { kind: "results", hits: [], capped: false, budgetExceeded: false };
  const ranked = rankBm25(entries, terms, mode).sort((a, b) => b.score - a.score || a.index - b.index);
  const top = ranked.slice(0, MAX_RESULTS);
  const hits = top.map(({ index, matched }) => {
    const entry = entries[index];
    const lines = entrySearchText(entry, mode).split("\n");
    const li = lines.findIndex((l) => terms.some((t) => l.toLowerCase().includes(t)));
    const hit: SearchHit = {
      ...entry,
      snippet: li >= 0 ? contextSnippet(lines, li) : undefined,
      matchCount: matched,
    };
    const fm = fileMatchesBy(entry, (l) => terms.some((t) => l.toLowerCase().includes(t)));
    if (fm.length > 0) hit.fileMatches = fm;
    return hit;
  });
  return { kind: "results", hits, capped: ranked.length > MAX_RESULTS, budgetExceeded: false };
}
