// bun test test   (unit tests with a fake generate and an in-memory SQLite shaped like OpenCode's history tables)
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "bh-test-"));
process.env.BLACKHOLE_HOME = HOME;

const { readConfig } = await import("../src/config.ts");
const { SessionLedger } = await import("../src/ledger.ts");
const { getCooldown, recordCooldown } = await import("../src/cooldown.ts");
const { budgetTokens, renderMemory, hashText, ENTRY_KEY } = await import("../src/injection.ts");
const { latestUserSeq, latestSeq, tokensSince, serializeAfter, listMessages } = await import("../src/history.ts");
const W = await import("../src/workers.ts");
const { BlackholeManager } = await import("../src/manager.ts");
const { readState, patchState } = await import("../src/state.ts");
const { resolveConfig } = await import("../src/config.ts");
const { ConfigStore, effectiveConfigPath, configPath } = await import("../src/settings.ts");
const { detectSignals } = await import("../src/signals.ts");
const fs = await import("node:fs");

afterAll(() => rmSync(HOME, { recursive: true, force: true }));
beforeEach(() => rmSync(join(HOME, "cooldowns.json"), { force: true }));

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run("create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)");
  db.run("create table session_part (message_id text, session_id text, ordinal integer, type text, call_id text, time_created integer, time_updated integer, data text)");
  return db;
}
let seqCounter = 0;
function addUser(db: Database, sid: string, text: string) {
  const seq = ++seqCounter;
  db.run("insert into session_message values (?,?,?,?,?,?,?)", [`m${seq}`, sid, "user", seq, 1_700_000_000_000 + seq, 0, JSON.stringify({ text })]);
  return seq;
}
function addAssistant(db: Database, sid: string, text: string, tool?: { name: string; out: string }) {
  const seq = ++seqCounter;
  db.run("insert into session_message values (?,?,?,?,?,?,?)", [`m${seq}`, sid, "assistant", seq, 1_700_000_000_000 + seq, 0, JSON.stringify({ content: [] })]);
  db.run("insert into session_part values (?,?,?,?,?,?,?,?)", [`m${seq}`, sid, 0, "text", null, 0, 0, JSON.stringify({ type: "text", text })]);
  if (tool)
    db.run("insert into session_part values (?,?,?,?,?,?,?,?)", [`m${seq}`, sid, 1, "tool", null, 0, 0, JSON.stringify({ type: "tool", name: tool.name, state: { status: "completed", input: { a: 1 }, content: [{ type: "text", text: tool.out }] } })]);
  return seq;
}

const cfg = (over: Record<string, unknown> = {}) => readConfig({ observeAfterTokens: 50, reflectAfterTokens: 100, models: "p/primary,q/secondary", ...over }, {});

describe("config", () => {
  test("DSH defaults", () => {
    const c = readConfig({}, {});
    expect([c.observeAfterTokens, c.reflectAfterTokens, c.observationsPoolMaxTokens, c.observationsPoolTargetTokens, c.observerChunkMaxTokens]).toEqual([15000, 25000, 20000, 10000, 40000]);
    expect(c.cooldownHours).toBe(1);
    expect(c.retryGateMs).toBe(30000);
    expect(c.idleCompactMinutes).toBe(55);
    expect(c.injectionBudgetRatio).toBe(0.5);
    expect(c.observerModels.map((m) => `${m.provider}/${m.model}`)).toEqual(["anthropic/claude-haiku-5-5", "hosting/combo-small"]);
  });
  test("env beats options; BLACKHOLE_MEMORY=off", () => {
    const c = readConfig({ observeAfterTokens: 10, memory: true }, { BLACKHOLE_OBSERVE_AFTER_TOKENS: "99", BLACKHOLE_MEMORY: "off", BLACKHOLE_MODELS: "a/b" });
    expect(c.observeAfterTokens).toBe(99);
    expect(c.memory).toBe(false);
    expect(c.dropperModels).toEqual([{ provider: "a", model: "b" }]);
  });
});

describe("ledger + cursors", () => {
  test("commit/reload keeps cursors, archive moves observation", () => {
    const l = new SessionLedger("s-ledger");
    const [o1, o2] = l.addObservations([
      { priority: "low", text: "one", sourceSeqs: [1], recordedAtSeq: 5 },
      { priority: "high", text: "two", sourceSeqs: [2], recordedAtSeq: 5 },
    ]);
    l.addReflections([{ text: "r", sourceIds: [o1!.id] }]);
    l.cursors.observer = { seq: 5, state: "recorded" };
    l.archiveObservation(o1!.id);
    l.commit();
    const again = new SessionLedger("s-ledger");
    expect(again.activeObservations.map((o) => o.id)).toEqual([o2!.id]);
    expect(again.archivedObservations.map((o) => o.id)).toEqual([o1!.id]);
    expect(again.cursors.observer).toEqual({ seq: 5, state: "recorded" });
    expect(again.observationsSince(4)).toHaveLength(1);
    expect(JSON.parse(require("node:fs").readFileSync(join(HOME, "s-ledger", "ledger.json"), "utf-8")).version).toBe(1);
  });
  test("lowestValueActive: low priority first, then oldest", () => {
    const l = new SessionLedger("s-low");
    l.addObservations([
      { priority: "medium", text: "m", sourceSeqs: [1], recordedAtSeq: 1 },
      { priority: "low", text: "l", sourceSeqs: [1], recordedAtSeq: 1 },
    ]);
    expect(l.lowestValueActive()!.text).toBe("l");
  });
  test("corrupt ledger falls back to empty", () => {
    require("node:fs").mkdirSync(join(HOME, "s-bad"), { recursive: true });
    require("node:fs").writeFileSync(join(HOME, "s-bad", "ledger.json"), "{not json");
    expect(new SessionLedger("s-bad").activeObservations).toHaveLength(0);
  });
});

describe("cooldown", () => {
  test("recorded for the hour, persisted, expires", () => {
    recordCooldown("observer", "p", "m", 1, "429");
    expect(getCooldown("observer", "p", "m")?.reason).toBe("429");
    expect(getCooldown("observer", "p", "m", new Date(Date.now() + 3_600_001))).toBeUndefined();
    expect(getCooldown("reflector", "p", "m")).toBeUndefined();
  });
});

describe("history", () => {
  test("renders user/assistant/tool lines with seq and counts tokens after cursor", () => {
    const db = makeDb();
    const a = addUser(db, "h1", "hello world");
    const b = addAssistant(db, "h1", "answer", { name: "read", out: "file body" });
    expect(latestSeq(db as any, "h1")).toBe(b);
    const w = serializeAfter(db as any, "h1", undefined, 1000);
    expect(w.seqs).toEqual([a, b]);
    expect(w.text).toContain(`[user #${a}`);
    expect(w.text).toContain(`[tool result (read) #${b}`);
    expect(tokensSince(db as any, "h1", b)).toBe(0);
    expect(listMessages(db as any, "h1", a)).toHaveLength(1);
  });
  test("window cap keeps the OLDEST contiguous prefix and the cursor stops at what was sent", () => {
    const db = makeDb();
    const seqs: number[] = [];
    for (let i = 0; i < 20; i++) seqs.push(addUser(db, "h2", `message number ${i} ` + "x".repeat(200)));
    const w = serializeAfter(db as any, "h2", undefined, 300);
    expect(w.lines.length).toBeLessThan(20);
    expect(w.text).toContain("message number 0 ");
    expect(w.text).not.toContain("message number 19");
    expect(w.coversUpToSeq).toBe(w.seqs[w.seqs.length - 1]!);
    expect(w.coversUpToSeq).toBeLessThan(seqs[19]!);
    expect(w.remainingTokens).toBeGreaterThan(0);
    // the next window starts right after the cursor: no gap
    const next = serializeAfter(db as any, "h2", w.coversUpToSeq, 300);
    expect(next.seqs[0]).toBe(seqs[seqs.indexOf(w.coversUpToSeq) + 1]!);
  });
  test("observer input hygiene: injected memory, harness messages and our own summaries are excluded; background results are stubbed", () => {
    const db = makeDb();
    const real = addUser(db, "h3", "please use sqlite");
    addUser(db, "h3", '<context key="blackhole-memory">\nObservational memory of this session</context>');
    addUser(db, "h3", "<system-reminder>do not mention</system-reminder>");
    addUser(db, "h3", "<system-update>new rules</system-update>");
    addUser(db, "h3", `<background-result kind="subagent" state="completed">${"body ".repeat(300)}</background-result>`);
    const seq = ++seqCounter;
    db.run("insert into session_message values (?,?,?,?,?,?,?)", [`m${seq}`, "h3", "compaction", seq, 1_700_000_000_000 + seq, 0, JSON.stringify({ status: "completed", summary: "## Decisions\n- reflection text\nSummarized by Blackhole (deterministic, no model call): 3 messages" })]);
    const w = serializeAfter(db as any, "h3", undefined, 10_000);
    expect(w.text).toContain(`[user #${real}`);
    expect(w.text).not.toContain("blackhole-memory");
    expect(w.text).not.toContain("system-reminder");
    expect(w.text).not.toContain("system-update");
    expect(w.text).not.toContain("reflection text");
    const bg = w.lines.find((l) => l.line.includes("background result"))!;
    expect(bg.line.length).toBeLessThan(300);
    expect(w.lines).toHaveLength(2);
    // token counting uses the same filter
    expect(tokensSince(db as any, "h3", 0)).toBe(w.lines.reduce((n, l) => n + l.tokens, 0));
  });
});

const OBS = (seqs: number[]) => `<blackhole-observations>\n${JSON.stringify(seqs.map((s) => ({ priority: "high", text: `fact ${s}`, sourceSeqs: [s] })))}\n</blackhole-observations>`;

function env(db: Database, sid: string, generate: any, over: Record<string, unknown> = {}) {
  return { db: db as any, sessionID: sid, config: cfg(over), generate, signal: new AbortController().signal };
}

describe("workers", () => {
  test("parsers drop invalid entries", () => {
    expect(W.parseObservations(OBS([1, 2]), new Set([1]))).toHaveLength(1);
    expect(W.parseObservations("garbage", new Set([1]))).toEqual([]);
    expect(W.parseReflections('<blackhole-reflections>[{"text":"t","sourceIds":["zz"]}]</blackhole-reflections>', new Set(["a"]))).toEqual([]);
    expect(W.parseDrops('<blackhole-drops>[{"id":"a"},{"id":"nope"}]</blackhole-drops>', new Set(["a"]))).toEqual(["a"]);
  });

  test("observer is gated by observeAfterTokens and advances the cursor", async () => {
    const db = makeDb();
    addUser(db, "w1", "tiny");
    const calls: string[] = [];
    const gen = async (c: any, prompt: string) => (calls.push(`${c.provider}/${c.model}`), OBS([...prompt.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!)));
    const l = new SessionLedger("w1");
    expect((await W.runObserver(env(db, "w1", gen), l)).advanced).toBe(false);
    expect(calls).toHaveLength(0);
    addUser(db, "w1", "a long message " + "padding ".repeat(60));
    const r = await W.runObserver(env(db, "w1", gen), l);
    expect(r.advanced).toBe(true);
    expect(calls).toEqual(["p/primary"]);
    expect(l.cursors.observer!.state).toBe("recorded");
    // nothing new -> no call
    expect((await W.runObserver(env(db, "w1", gen), l)).advanced).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("empty/invalid output does not advance the cursor", async () => {
    const db = makeDb();
    addUser(db, "w2", "x ".repeat(200));
    const l = new SessionLedger("w2");
    const r = await W.runObserver(env(db, "w2", async () => "no protocol here"), l);
    expect(r.advanced).toBe(false);
    expect(l.cursors.observer).toBeUndefined();
  });

  test("chain: retryable failure cools the model down 1h and falls through; cooled model is skipped next run", async () => {
    const db = makeDb();
    addUser(db, "w3", "x ".repeat(200));
    const seen: string[] = [];
    const gen = async (c: any, prompt: string) => {
      seen.push(c.model);
      if (c.model === "primary") throw new Error("429 rate limit");
      return OBS([...prompt.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!));
    };
    const l = new SessionLedger("w3");
    await W.runObserver(env(db, "w3", gen), l);
    expect(seen).toEqual(["primary", "secondary"]);
    const cd = getCooldown("observer", "p", "primary");
    expect(cd).toBeDefined();
    expect(new Date(cd!.until).getTime() - Date.now()).toBeGreaterThan(3_500_000);
    addUser(db, "w3", "y ".repeat(200));
    seen.length = 0;
    await W.runObserver(env(db, "w3", gen), l);
    expect(seen).toEqual(["secondary"]);
  });

  test("non-cooling failure (content refusal) skips without cooldown; all failing -> exhausted error", async () => {
    const db = makeDb();
    addUser(db, "w4", "x ".repeat(200));
    const gen = async () => {
      throw new Error("response blocked by content filter");
    };
    await expect(W.runObserver(env(db, "w4", gen), new SessionLedger("w4"))).rejects.toThrow(/all model candidates failed/);
    expect(getCooldown("observer", "p", "primary")).toBeUndefined();
  });

  test("classifyError: transient / quota+auth / skip; status codes are word-anchored", () => {
    const c = W.classifyError;
    for (const m of ["503 service unavailable", "generate timed out after 120000ms", "fetch failed", "overloaded_error", "HTTP 502", "connection refused"]) expect(c(new Error(m))).toBe("transient");
    for (const m of ["429 rate limit", "quota exceeded", "401 invalid api key", "403 forbidden", "insufficient credit balance"]) expect(c(new Error(m))).toBe("quota");
    for (const m of ["blocked by content filter", "request too large", "context length exceeded", "413 payload too large", "prompt is too long: 250000 tokens > 200000", "TypeError: x is undefined"]) expect(c(new Error(m))).toBe("skip");
    expect(c(new Error("limit is 1500 tokens"))).toBe("skip");
    expect(c(new Error("id 15030 failed"))).toBe("skip");
    expect(c(new Error("This request would exceed your organization's rate limit of 30000 input tokens per minute"))).toBe("quota");
    expect(c(new Error("429 Request rate limit exceeded"))).toBe("quota");
    expect(c(new Error("fetch failed after 401ms"))).toBe("transient");
    expect(c(new Error("1500 tokens"))).toBe("skip");
  });

  test("cooldown length per class; skip class leaves no cooldown; auth uses cooldownHours", async () => {
    const run = async (sid: string, message: string, over: Record<string, unknown> = {}) => {
      rmSync(join(HOME, "cooldowns.json"), { force: true });
      const db = makeDb();
      addUser(db, sid, "x ".repeat(200));
      await W.runObserver(env(db, sid, async () => { throw new Error(message); }, over), new SessionLedger(sid)).catch(() => {});
      const cd = getCooldown("observer", "p", "primary");
      return cd ? new Date(cd.until).getTime() - Date.now() : undefined;
    };
    const transient = await run("cc1", "503 service unavailable");
    expect(transient).toBeGreaterThan(4 * 60_000);
    expect(transient).toBeLessThanOrEqual(5 * 60_000);
    expect(await run("cc2", "503 service unavailable", { cooldownMinutesTransient: 10 })).toBeGreaterThan(9 * 60_000);
    expect(await run("cc3", "generate timed out after 120000ms")).toBeLessThanOrEqual(5 * 60_000);
    expect(await run("cc4", "401 invalid api key")).toBeGreaterThan(3_500_000);
    expect(await run("cc5", "429 rate limit")).toBeGreaterThan(3_500_000);
    expect(await run("cc6", "response blocked by content filter")).toBeUndefined();
    expect(await run("cc7", "request too large for this model")).toBeUndefined();
    expect(await run("cc8", "TypeError: boom")).toBeUndefined();
    expect(await run("cc9", "limit 1500 tokens")).toBeUndefined();
  });

  test("recordCooldown only extends: a short cooldown never shortens a longer active one", () => {
    recordCooldown("observer", "p", "x", 1, "quota");
    const long = getCooldown("observer", "p", "x")!;
    recordCooldown("observer", "p", "x", 5 / 60, "transient");
    expect(getCooldown("observer", "p", "x")).toEqual(long);
    recordCooldown("observer", "p", "x", 2, "quota again");
    expect(new Date(getCooldown("observer", "p", "x")!.until).getTime()).toBeGreaterThan(new Date(long.until).getTime());
  });

  test("config: cooldownMinutesTransient defaults to 5 and resolves env > file > options", () => {
    expect(readConfig({}, {}).cooldownMinutesTransient).toBe(5);
    expect(resolveConfig({ cooldownMinutesTransient: 7 }, {}, {}).config.cooldownMinutesTransient).toBe(7);
    expect(resolveConfig({ cooldownMinutesTransient: 7 }, {}, { cooldownMinutesTransient: 9 }).config.cooldownMinutesTransient).toBe(9);
    const r = resolveConfig({ cooldownMinutesTransient: 7 }, { BLACKHOLE_COOLDOWN_MINUTES_TRANSIENT: "2" }, { cooldownMinutesTransient: 9 });
    expect(r.config.cooldownMinutesTransient).toBe(2);
    expect(r.effective.cooldownMinutesTransient).toBe(2);
    expect(r.envOverrides.cooldownMinutesTransient).toBe("BLACKHOLE_COOLDOWN_MINUTES_TRANSIENT");
  });

  test("backlog: observer sends the oldest chunk first, drains up to 3 iterations, cursor advances only to what was sent", async () => {
    const db = makeDb();
    const seqs: number[] = [];
    for (let i = 0; i < 40; i++) seqs.push(addUser(db, "bk1", `msg ${i} ` + "y".repeat(180)));
    const prompts: string[] = [];
    const gen = async (_c: any, p: string) => (prompts.push(p), OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!).slice(0, 1)));
    const l = new SessionLedger("bk1");
    const r = await W.runObserver(env(db, "bk1", gen, { observerChunkMaxTokens: 300, observeAfterTokens: 50 }), l);
    expect(r.advanced).toBe(true);
    expect(prompts).toHaveLength(W.MAX_OBSERVER_ITERATIONS);
    expect(prompts[0]).toContain("msg 0 ");
    expect(prompts[0]).not.toContain("msg 39 ");
    const cursor = l.cursors.observer!.seq;
    expect(cursor).toBeLessThan(seqs[39]!);
    expect(cursor).toBeGreaterThan(seqs[0]!);
    // the older backlog is not skipped: the next run continues right after the cursor
    prompts.length = 0;
    await W.runObserver(env(db, "bk1", gen, { observerChunkMaxTokens: 300, observeAfterTokens: 50 }), l);
    const firstSeen = +/\[user #(\d+)/.exec(prompts[0]!)![1]!;
    expect(firstSeen).toBe(seqs[seqs.indexOf(cursor) + 1]!);
  });

  test("valid empty observation list advances the cursor; invalid output does not", async () => {
    const db = makeDb();
    addUser(db, "bk2", "x ".repeat(200));
    const l = new SessionLedger("bk2");
    const bad = await W.runObserver(env(db, "bk2", async () => "<blackhole-observations>not json</blackhole-observations>"), l);
    expect(bad.advanced).toBe(false);
    expect(l.cursors.observer).toBeUndefined();
    const empty = await W.runObserver(env(db, "bk2", async () => "<blackhole-observations>[]</blackhole-observations>"), l);
    expect(empty).toEqual({ advanced: true, count: 0 });
    expect(l.cursors.observer!.seq).toBe(seqCounter);
    expect(W.parseObservationsResult("<blackhole-observations>[]</blackhole-observations>", new Set()).valid).toBe(true);
    expect(W.parseObservationsResult("<blackhole-observations>[{\"bad\":1}]</blackhole-observations>", new Set()).valid).toBe(false);
    expect(W.parseObservationsResult("nothing", new Set()).valid).toBe(false);
  });

  test("lost trigger: a turn end skipped while the pipeline is busy is re-evaluated once when the run finishes", async () => {
    const db = makeDb();
    addUser(db, "rc1", "x ".repeat(300));
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { h } = host(db, {
      generate: async (_c: any, p: string) => {
        if (p.includes("New conversation chunk")) calls++;
        if (calls === 1) await gate;
        return OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!));
      },
    });
    const m = new BlackholeManager(cfg({ retryGateMs: 0 }), h as any);
    const first = m.runOnce("rc1");
    await new Promise((r) => setTimeout(r, 20));
    addUser(db, "rc1", "z ".repeat(300)); // arrives while the first run is in flight
    m.onTurnEnd("rc1"); // skipped: busy
    expect(calls).toBe(1);
    release();
    await first;
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toBeGreaterThanOrEqual(2); // re-evaluated after the run: new tokens fired the gate
    // no flag left behind: with nothing pending the finish does not start extra runs
    const after = calls;
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(after);
  });

  test("lost trigger: recheck never forces a run when the gate is not due", async () => {
    const db = makeDb();
    addUser(db, "rc2", "x ".repeat(300));
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { h } = host(db, {
      generate: async (_c: any, p: string) => {
        if (p.includes("New conversation chunk")) calls++;
        await gate;
        return OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!));
      },
    });
    const m = new BlackholeManager(cfg(), h as any);
    const first = m.runOnce("rc2");
    await new Promise((r) => setTimeout(r, 20));
    m.onTurnEnd("rc2"); // skipped: busy
    release();
    await first;
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toBe(1); // nothing new after the cursor -> gate not due -> no run
  });

  test("session model last resort is never cooled", async () => {
    const db = makeDb();
    addUser(db, "w5", "x ".repeat(200));
    const e = { ...env(db, "w5", async () => { throw new Error("503 service unavailable"); }), sessionModel: { provider: "s", model: "sess" } };
    await expect(W.runObserver(e, new SessionLedger("w5"))).rejects.toThrow();
    expect(getCooldown("observer", "s", "sess")).toBeUndefined();
    expect(getCooldown("observer", "q", "secondary")).toBeDefined();
  });

  test("reflector needs conversation tokens AND new observations", async () => {
    const db = makeDb();
    addUser(db, "w6", "z ".repeat(300));
    const l = new SessionLedger("w6");
    let called = 0;
    const gen = async (_c: any, p: string) => (called++, `<blackhole-reflections>[{"text":"durable","sourceIds":["${/\[([0-9a-f]{12})\]/.exec(p)![1]}"]}]</blackhole-reflections>`);
    expect((await W.runReflector(env(db, "w6", gen), l)).advanced).toBe(false); // no observations yet
    l.addObservations([{ priority: "high", text: "o", sourceSeqs: [1], recordedAtSeq: 1 }]);
    const r = await W.runReflector(env(db, "w6", gen), l);
    expect(r.advanced).toBe(true);
    expect(l.reflections).toHaveLength(1);
    expect(called).toBe(1);
  });

  test("dropper: pool > max prunes to target deterministically even when the model fails", async () => {
    const db = makeDb();
    addUser(db, "w7", "seed");
    const l = new SessionLedger("w7");
    for (let i = 0; i < 40; i++) l.addObservations([{ priority: i % 2 ? "low" : "high", text: `obs ${i} ` + "w".repeat(80), sourceSeqs: [1], recordedAtSeq: 1 }]);
    const small = { observationsPoolMaxTokens: 400, observationsPoolTargetTokens: 200 };
    const before = l.activePoolTokens();
    expect(before).toBeGreaterThan(400);
    const r = await W.runDropper(env(db, "w7", async () => { throw new Error("401 nope"); }, small), l);
    expect(r.advanced).toBe(true);
    expect(l.activePoolTokens()).toBeLessThanOrEqual(200);
    expect(l.archivedObservations.length).toBeGreaterThan(0);
    expect(l.activeObservations.some((o) => o.priority === "low")).toBe(false); // low went first
    expect((await W.runDropper(env(db, "w7", async () => "", small), l)).advanced).toBe(false); // under cap
  });
});

describe("injection budget", () => {
  test("strictly below ratio x freed; fixed cap when unknown", () => {
    expect(budgetTokens(1000, 0.5, 6000)).toBe(499);
    expect(budgetTokens(1001, 0.5, 6000)).toBeLessThan(500.5);
    expect(budgetTokens(undefined, 0.5, 6000)).toBe(6000);
    expect(budgetTokens(0, 0.5, 6000)).toBe(6000);
  });
  test("reflections first, observations newest first, oldest trimmed to fit", () => {
    const l = new SessionLedger("i1");
    l.addReflections([{ text: "REFL-A", sourceIds: [] }]);
    for (let i = 0; i < 30; i++) l.addObservations([{ priority: "medium", text: `observation-${i} ` + "p".repeat(60), sourceSeqs: [1], recordedAtSeq: 1 }]);
    const full = renderMemory(l, 100000);
    expect(full.indexOf("[reflections]")).toBeLessThan(full.indexOf("[observations]"));
    expect(full.indexOf("observation-29")).toBeLessThan(full.indexOf("observation-28"));
    const tight = renderMemory(l, 200);
    expect(tight).toContain("REFL-A");
    expect(tight).toContain("observation-29");
    expect(tight).not.toContain("observation-0 ");
    expect(Math.ceil(tight.length / 4)).toBeLessThanOrEqual(200);
    expect(renderMemory(l, 5)).toBe("");
    expect(renderMemory(new SessionLedger("i-empty"), 1000)).toBe("");
    expect(hashText(tight)).toBe(hashText(tight));
  });
});

function host(db: Database, extra: Record<string, unknown> = {}) {
  const puts: string[] = [];
  const removes: string[] = [];
  const compacts: string[] = [];
  const logs: string[] = [];
  return {
    puts, removes, compacts, logs,
    h: {
      db: db as any,
      generate: async (_c: any, p: string) => OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!)),
      putEntry: async (_s: string, k: string, v: string) => void puts.push(`${k}:${v}`),
      removeEntry: async (_s: string, k: string) => void removes.push(k),
      compact: async (s: string) => void compacts.push(s),
      sessionModel: async () => undefined,
      log: (m: string) => void logs.push(m),
      ...extra,
    },
  };
}

describe("manager", () => {
  test("no injection before the first compaction; compaction writes once; unchanged ledger never rewrites (cache stability)", async () => {
    const db = makeDb();
    const { h, puts } = host(db);
    const m = new BlackholeManager(cfg(), h as any);
    addUser(db, "m1", "remember ORCHID " + "pad ".repeat(80));
    const out = await m.runOnce("m1");
    expect(out!.observer.advanced).toBe(true);
    expect(await m.refreshInjection("m1")).toBe("unchanged"); // no compaction yet
    expect(puts).toHaveLength(0);
    await m.onCompactionHook("m1", 8000);
    await m.onCompactionEnded("m1", "short summary");
    expect(puts).toHaveLength(1);
    expect(puts[0]).toStartWith(`${ENTRY_KEY}:`);
    expect(puts[0]).toContain("fact ");
    expect(readState("m1").lastFreedTokens).toBe(2000 - Math.ceil("short summary".length / 4));
    // 5 more refreshes with the same ledger: zero writes
    for (let i = 0; i < 5; i++) expect(await m.refreshInjection("m1", true)).toBe("unchanged");
    await m.runOnce("m1"); // nothing new
    expect(puts).toHaveLength(1);
    // new reflection/dropper-like change -> exactly one more write
    m.ledger("m1").addReflections([{ text: "NEW-REFLECTION", sourceIds: [] }]);
    expect(await m.refreshInjection("m1")).toBe("put");
    expect(puts).toHaveLength(2);
  });

  test("injected text stays under 0.5 x freed tokens", async () => {
    const db = makeDb();
    const { h, puts } = host(db);
    const m = new BlackholeManager(cfg(), h as any);
    for (let i = 0; i < 50; i++) m.ledger("m2").addObservations([{ priority: "high", text: `obs ${i} ` + "q".repeat(100), sourceSeqs: [1], recordedAtSeq: 1 }]);
    await m.onCompactionHook("m2", 4000 * 4); // transcript 4000 tokens
    await m.onCompactionEnded("m2", "");
    const freed = readState("m2").lastFreedTokens!;
    const body = puts[0]!.slice(ENTRY_KEY.length + 1);
    expect(Math.ceil(body.length / 4)).toBeLessThan(0.5 * freed);
  });

  test("memory off removes the entry and stops workers; on restores", async () => {
    const db = makeDb();
    const { h, puts, removes } = host(db);
    const m = new BlackholeManager(cfg(), h as any);
    m.ledger("m3").addObservations([{ priority: "high", text: "kept fact", sourceSeqs: [1], recordedAtSeq: 1 }]);
    await m.onCompactionHook("m3", 4000);
    await m.onCompactionEnded("m3", "s");
    expect(puts).toHaveLength(1);
    await m.setMemory("m3", false);
    expect(removes).toEqual([ENTRY_KEY]);
    addUser(db, "m3", "x ".repeat(300));
    expect(await m.runOnce("m3")).toBeUndefined();
    await m.setMemory("m3", true);
    expect(await m.refreshInjection("m3", true)).toBe("put");
  });

  test("failed run arms the 30s retry gate; gate lifts after retryGateMs", async () => {
    const db = makeDb();
    let now = 1_000_000;
    let calls = 0;
    const { h, logs } = host(db, { generate: async () => (calls++, Promise.reject(new Error("local failure: bad state"))) });
    const m = new BlackholeManager(cfg(), h as any, () => now);
    addUser(db, "m4", "x ".repeat(300));
    await m.runOnce("m4");
    expect(calls).toBe(2); // both chain candidates tried once
    expect(logs.join()).toContain("pipeline failed");
    await m.runOnce("m4");
    expect(calls).toBe(2); // gated
    now += 31_000;
    await m.runOnce("m4");
    expect(calls).toBe(4);
  });

  test("unparsable model output arms the retry gate: two turn ends within retryGateMs make one model call", async () => {
    const db = makeDb();
    let now = 1_000_000;
    let calls = 0;
    const { h } = host(db, { generate: async () => (calls++, "no tags here") });
    const m = new BlackholeManager(cfg(), h as any, () => now);
    addUser(db, "m4b", "x ".repeat(300));
    m.onTurnEnd("m4b");
    await new Promise((r) => setTimeout(r, 50));
    const first = calls;
    expect(first).toBeGreaterThan(0);
    m.onTurnEnd("m4b");
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(first); // gated
    now += 31_000;
    m.onTurnEnd("m4b");
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBeGreaterThan(first);
  });

  test("one pipeline at a time per session (second trigger skipped, not queued)", async () => {
    const db = makeDb();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const { h } = host(db, { generate: async (_c: any, p: string) => (calls++, await gate, OBS([...p.matchAll(/\[user #(\d+)/g)].map((x) => +x[1]!))) });
    const m = new BlackholeManager(cfg({ reflectAfterTokens: 1e9 }), h as any);
    addUser(db, "m5", "x ".repeat(300));
    const first = m.runOnce("m5");
    await new Promise((r) => setTimeout(r, 10));
    expect(await m.runOnce("m5")).toBeUndefined();
    release();
    await first;
    expect(calls).toBe(1);
  });

  test("manual /blackhole guard: second refused until a new user message", async () => {
    const db = makeDb();
    const { h, compacts } = host(db);
    const m = new BlackholeManager(cfg(), h as any);
    addUser(db, "m6", "first");
    expect((await m.manualCompact("m6")).ok).toBe(true);
    expect((await m.manualCompact("m6")).ok).toBe(false);
    expect(compacts).toHaveLength(1);
    addUser(db, "m6", "second");
    expect((await m.manualCompact("m6")).message).toMatch(/already in progress/); // in-flight until ended/failed
    await m.onCompactionEnded("m6", "summary");
    expect((await m.manualCompact("m6")).ok).toBe(true);
    expect(compacts).toHaveLength(2);
  });

  test("idle TTL compaction: skipped without a new user message since the last compaction", async () => {
    const db = makeDb();
    const { h, compacts } = host(db);
    const m = new BlackholeManager(cfg(), h as any);
    expect(await m.idleFire("m7")).toBe(false); // no user messages
    addUser(db, "m7", "hello");
    expect(await m.idleFire("m7")).toBe(true);
    await m.onCompactionHook("m7", 400);
    await m.onCompactionEnded("m7", "s"); // compaction recorded at the current user seq
    expect(await m.idleFire("m7")).toBe(false);
    addUser(db, "m7", "later");
    expect(await m.idleFire("m7")).toBe(true);
    expect(compacts).toHaveLength(2);
  });

  test("event dedupe by id", () => {
    const m = new BlackholeManager(cfg(), host(makeDb()).h as any);
    expect(m.firstSeen("e1")).toBe(true);
    expect(m.firstSeen("e1")).toBe(false);
    expect(m.firstSeen(undefined)).toBe(true);
  });
});

// ====================================================================== settings file + smart behavior

const line = (label: string, text: string, seq = 1) => `[${label} #${seq} @ 2026-12-14 10:00] ${text}`;

describe("config.json layer", () => {
  test("precedence env > file > options > defaults; invalid file values fall through per key", () => {
    const file = { observeAfterTokens: 111, reflectAfterTokens: -5, cooldownHours: "abc", smartEarlyRatio: 0.1, smartTriggers: "bogus", dropperMode: "prune", memory: "nope-not-bool", unknownKey: 1 };
    const r = resolveConfig({ observeAfterTokens: 222, reflectAfterTokens: 333, cooldownHours: 4, smartEarlyRatio: 0.9 }, { BLACKHOLE_OBSERVE_AFTER_TOKENS: "999" }, file);
    const c = r.config;
    expect(c.observeAfterTokens).toBe(999); // env
    expect(c.reflectAfterTokens).toBe(333); // file invalid -> options
    expect(c.cooldownHours).toBe(4); // file invalid -> options
    expect(c.smartEarlyRatio).toBe(0.9); // file out of range (0.2-1) -> options
    expect(c.smartTriggers).toBe("heuristic"); // invalid enum -> default
    expect(c.dropperMode).toBe("prune"); // file beats default
    expect(r.envOverrides).toEqual({ observeAfterTokens: "BLACKHOLE_OBSERVE_AFTER_TOKENS" });
    expect(r.file.observeAfterTokens).toBe(111);
    expect(r.file.reflectAfterTokens).toBeUndefined();
    expect((r.file as any).unknownKey).toBeUndefined();
    expect(r.effective.observeAfterTokens).toBe(999);
    expect(r.defaults.observeAfterTokens).toBe(15000);
  });
  test("non-object file / garbage never throws; new-key defaults", () => {
    for (const f of [null, "x", 5, [], undefined]) expect(() => resolveConfig({}, {}, f)).not.toThrow();
    const c = resolveConfig({}, {}, null).config;
    expect([c.smartTriggers, c.smartEarlyRatio, c.tierStrongAboveTokens, c.reflectStrongMinObservations, c.autoReflect, c.reflectMinObservations, c.reflectMinHighPriority, c.dropperMode]).toEqual(["heuristic", 0.5, 30000, 25, true, 12, 4, "auto"]);
    expect(c.strongModels).toEqual([]);
    expect(c.smartTriageModels).toEqual(c.observerModels);
  });
  test("model lists: env stage > env all > file stage > file all > options; strongModels [] is valid", () => {
    const f = { models: ["f/all"], observerModels: ["f/obs"], strongModels: [], smartTriageModels: ["f/tri"] };
    const c = resolveConfig({ models: "o/all", strongModels: "o/strong" }, {}, f).config;
    expect(c.observerModels).toEqual([{ provider: "f", model: "obs" }, { provider: "f", model: "all" }]);
    expect(c.reflectorModels).toEqual([{ provider: "f", model: "all" }]);
    expect(c.strongModels).toEqual([]); // file [] disables over options
    expect(c.smartTriageModels).toEqual([{ provider: "f", model: "tri" }, { provider: "f", model: "all" }]);
    const e = resolveConfig({}, { BLACKHOLE_MODELS: "e/all", BLACKHOLE_REFLECTOR_MODELS: "e/refl" }, f);
    expect(e.config.observerModels).toEqual([{ provider: "e", model: "all" }]);
    expect(e.config.reflectorModels).toEqual([{ provider: "e", model: "refl" }, { provider: "e", model: "all" }]);
    expect(e.envOverrides).toMatchObject({ models: "BLACKHOLE_MODELS", observerModels: "BLACKHOLE_MODELS", reflectorModels: "BLACKHOLE_REFLECTOR_MODELS" });
    expect(resolveConfig({}, { BLACKHOLE_STRONG_MODELS: "s/big" }, {}).config.strongModels).toEqual([{ provider: "s", model: "big" }]);
  });
});

describe("default models as universal fallback", () => {
  const ids = (l: any[]) => l.map((m) => `${m.provider}/${m.model}`);
  test("own list first, defaults appended, dedupe keeps first occurrence, all four chains", () => {
    const f = {
      models: ["d/a", "d/b", "d/c"],
      observerModels: ["x/1", "d/b"],
      reflectorModels: ["d/c", "x/2", "d/a"],
      dropperModels: ["x/3"],
      smartTriageModels: ["x/4", "d/a"],
    };
    const r = resolveConfig({}, {}, f);
    expect(ids(r.config.observerModels)).toEqual(["x/1", "d/b", "d/a", "d/c"]);
    expect(ids(r.config.reflectorModels)).toEqual(["d/c", "x/2", "d/a", "d/b"]);
    expect(ids(r.config.dropperModels)).toEqual(["x/3", "d/a", "d/b", "d/c"]);
    expect(ids(r.config.smartTriageModels)).toEqual(["x/4", "d/a", "d/b", "d/c"]);
    expect(r.effective.observerModels).toEqual(["x/1", "d/b", "d/a", "d/c"]);
    expect(r.file.observerModels).toEqual(["x/1", "d/b"]); // own list untouched
    expect(r.effective.models).toEqual(["d/a", "d/b", "d/c"]);
  });
  test("unset stage = default list; unset triage = observer effective list", () => {
    const r = resolveConfig({}, {}, { models: ["d/a", "d/b"], observerModels: ["x/1"] });
    expect(ids(r.config.reflectorModels)).toEqual(["d/a", "d/b"]);
    expect(ids(r.config.smartTriageModels)).toEqual(["x/1", "d/a", "d/b"]);
  });
  test("env-locked stage keeps primary position and still gets defaults; env models is the default list", () => {
    const f = { models: ["f/a"], dropperModels: ["f/drop"] };
    const r = resolveConfig({}, { BLACKHOLE_DROPPER_MODELS: "e/drop" }, f);
    expect(ids(r.config.dropperModels)).toEqual(["e/drop", "f/a"]);
    expect(r.envOverrides.dropperModels).toBe("BLACKHOLE_DROPPER_MODELS");
    const r2 = resolveConfig({}, { BLACKHOLE_MODELS: "e/a,e/b", BLACKHOLE_OBSERVER_MODELS: "e/o" }, f);
    expect(ids(r2.config.observerModels)).toEqual(["e/o", "e/a", "e/b"]);
    expect(ids(r2.config.dropperModels)).toEqual(["e/a", "e/b"]);
  });
  test("strong models unaffected; decision chain not merged", () => {
    const r = resolveConfig({}, {}, { models: ["d/a"], strongModels: ["s/big"], smartTriageDecisionModels: ["q/dec"] });
    expect(ids(r.config.strongModels)).toEqual(["s/big"]);
    expect(ids(r.config.smartTriageDecisionModels)).toEqual(["q/dec"]);
    expect(resolveConfig({}, {}, { models: ["d/a"] }).config.smartTriageDecisionModels).toEqual([]);
  });
});

describe("ConfigStore hot reload + effective-config.json", () => {
  test("mtime-checked cache (2s), reload on change, invalid JSON ignored, effective file shape", () => {
    const root = join(HOME, "store-root");
    fs.mkdirSync(root, { recursive: true });
    let now = 10_000;
    const store = new ConfigStore({ observeAfterTokens: 70 }, { BLACKHOLE_COOLDOWN_HOURS: "7" }, () => now, () => root, () => undefined);
    expect(store.get().observeAfterTokens).toBe(70);
    const eff = () => JSON.parse(fs.readFileSync(effectiveConfigPath(root), "utf-8"));
    let e = eff();
    expect(e.version).toBe(1);
    expect(e.updatedAt).toBe(10_000);
    expect(Object.keys(e).sort()).toEqual(["compactionAutoUnknown", "compactionConflict", "defaults", "effective", "envOverrides", "file", "hostCompactionAuto", "updatedAt", "version"]);
    expect(e.file).toEqual({});
    expect(e.envOverrides).toEqual({ cooldownHours: "BLACKHOLE_COOLDOWN_HOURS" });
    expect(e.effective.cooldownHours).toBe(7);
    expect(e.defaults.observeAfterTokens).toBe(15000);
    expect(e.defaults.observerModels).toEqual(["anthropic/claude-haiku-5-5", "hosting/combo-small"]);
    expect(fs.existsSync(`${effectiveConfigPath(root)}.tmp`)).toBe(false);

    fs.writeFileSync(configPath(root), JSON.stringify({ version: 1, observeAfterTokens: 5000, cooldownHours: 2, strongModels: ["x/big"] }));
    now += 500;
    expect(store.get().observeAfterTokens).toBe(70); // within 2s: stale allowed
    now += 2000;
    const c = store.get();
    expect(c.observeAfterTokens).toBe(5000);
    expect(c.cooldownHours).toBe(7); // env still wins
    expect(c.strongModels).toEqual([{ provider: "x", model: "big" }]);
    e = eff();
    expect(e.updatedAt).toBe(12_500);
    expect(e.file).toEqual({ observeAfterTokens: 5000, cooldownHours: 2, strongModels: ["x/big"] });
    expect(e.effective.observeAfterTokens).toBe(5000);

    now += 3000; // unchanged file: no rewrite
    store.get();
    expect(eff().updatedAt).toBe(12_500);

    fs.writeFileSync(configPath(root), "{ broken json !!!");
    now += 3000;
    expect(store.get().observeAfterTokens).toBe(70); // invalid -> as absent
    fs.rmSync(configPath(root));
    now += 3000;
    expect(store.get().observeAfterTokens).toBe(70);
  });
  test("manager picks up a hot-reloaded config at run time", async () => {
    const root = join(HOME, "store-root2");
    fs.mkdirSync(root, { recursive: true });
    let now = 1000;
    const store = new ConfigStore({ observeAfterTokens: 1e9, smartTriggers: "off" }, {}, () => now, () => root);
    const db = makeDb();
    const m = new BlackholeManager(store, host(db).h as any, () => now);
    addUser(db, "hr1", "x ".repeat(100));
    expect(m.config.observeAfterTokens).toBe(1e9);
    expect((await m.runOnce("hr1"))!.observer.advanced).toBe(false);
    fs.writeFileSync(configPath(root), JSON.stringify({ observeAfterTokens: 10 }));
    now += 5000;
    expect((await m.runOnce("hr1"))!.observer.advanced).toBe(true);
  });
});

describe("signal detector (pure)", () => {
  test("detects each signal and ignores plain chatter", () => {
    expect(detectSignals([line("user", "please remember that we deploy on fridays")])).toEqual(["remember"]);
    expect(detectSignals([line("user", "No, that's wrong, I meant the other table")])).toContain("correction");
    expect(detectSignals([line("user", "let's go with postgres")])).toContain("decision");
    expect(detectSignals([line("assistant", "Here's the plan: first migrate, then verify")])).toEqual(["plan"]);
    expect(detectSignals([line("tool result (bash)", "error: ENOENT no such file")])).toEqual(["tool-failure"]);
    expect(detectSignals([line("tool call", 'write {"path":"a.ts"}')])).toEqual(["file-change"]);
    expect(detectSignals([line("tool call", "bash {\"command\":\"rm -rf build\"}")])).toEqual(["file-change"]);
    expect(detectSignals([line("user", "thanks, looks good"), line("assistant", "Done."), line("tool result (read)", "export const a = 1")])).toEqual([]);
    expect(detectSignals([line("assistant", "I always fail gracefully")])).toEqual([]); // role-scoped
    expect(detectSignals(["garbage without label"])).toEqual([]);
  });
  test("ordered by priority, deduped", () => {
    expect(detectSignals([line("tool result (bash)", "failed"), line("user", "never do that, wrong"), line("user", "remember x")])).toEqual(["remember", "correction", "tool-failure"]);
  });
});

describe("smart early-fire band", () => {
  // observeAfterTokens=50 -> band is [25, 50) tokens
  const pad = "z".repeat(90);
  test("below band: no fire; in band without signal: no fire; with signal: fires with reason", async () => {
    const db = makeDb();
    const calls: string[] = [];
    const gen = async (c: any, p: string) => (calls.push(c.model), OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!)));
    addUser(db, "sb1", "hi");
    const l = new SessionLedger("sb1");
    const records: any[] = [];
    const e = { ...env(db, "sb1", gen), record: (r: any) => records.push(r) };
    expect((await W.runObserver(e, l)).advanced).toBe(false); // below band
    addUser(db, "sb1", `plain statement ${pad}`);
    const g = W.observerGate(e, l);
    expect(g.pending).toBeGreaterThanOrEqual(25);
    expect(g.pending).toBeLessThan(50);
    expect(g.fire).toBe(false); // band, but no signal
    expect(calls).toHaveLength(0);
    addUser(db, "sb1", "remember always use bun");
    // now maybe >= 50 tokens; use a fresh, smaller session to test the pure band
    const db2 = makeDb();
    addUser(db2, "sb2", `remember to always use bun ${"y".repeat(60)}`);
    const l2 = new SessionLedger("sb2");
    const gate2 = W.observerGate(env(db2, "sb2", gen), l2);
    expect(gate2).toMatchObject({ fire: true, reason: "signal:remember" });
    const e2 = { ...env(db2, "sb2", gen), record: (r: any) => records.push(r) };
    expect((await W.runObserver(e2, l2)).advanced).toBe(true);
    expect(records.at(-1)).toMatchObject({ stage: "observer", reason: "signal:remember", model: "p/primary", ok: true });
  });
  test("smartTriggers=off disables the band; smartEarlyRatio moves it", () => {
    const db = makeDb();
    addUser(db, "sb3", `remember to always use bun ${"y".repeat(60)}`);
    const l = new SessionLedger("sb3");
    expect(W.observerGate(env(db, "sb3", async () => "", { smartTriggers: "off" }), l).fire).toBe(false);
    expect(W.observerGate(env(db, "sb3", async () => "", { smartEarlyRatio: 1 }), l).fire).toBe(false); // band starts at the threshold
    expect(W.observerGate(env(db, "sb3", async () => "", { smartEarlyRatio: 0.2 }), l).fire).toBe(true);
    expect(W.observerGate(env(db, "sb3", async () => "", { observeAfterTokens: 20 }), l)).toMatchObject({ fire: true, reason: "threshold" });
  });
});

describe("model triage", () => {
  test("parseTriage is strict", () => {
    expect(W.parseTriage('{"observe":true}')).toBe(true);
    expect(W.parseTriage(' {"observe": false} ')).toBe(false);
    expect(W.parseTriage('```json\n{"observe":true}\n```')).toBe(true);
    for (const bad of ["yes", '{"observe":"true"}', '{"observe":true,"x":1}', "[true]", 'Sure: {"observe":true}', ""]) expect(W.parseTriage(bad)).toBeUndefined();
  });
  const band = (sid: string) => {
    const db = makeDb();
    addUser(db, sid, `ordinary chatter without markers ${"z".repeat(60)}`);
    return db;
  };
  test("inconclusive heuristics in model mode -> one triage call, fires on observe:true, rate-limited", async () => {
    const db = band("tr1");
    let now = 5_000_000;
    const calls: { model: string; timeout?: number; p: string }[] = [];
    let answer = '{"observe":true}';
    const gen = async (c: any, p: string, _s: AbortSignal, t?: number) => {
      calls.push({ model: c.model, timeout: t, p });
      return p.includes("triage") || p.includes("durable facts worth") ? answer : OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!));
    };
    const records: any[] = [];
    const e = { ...env(db, "tr1", gen, { smartTriggers: "model", smartTriageModels: "t/cheap" }), now: () => now, record: (r: any) => records.push(r) };
    const l = new SessionLedger("tr1");
    expect(W.observerGate(e, l)).toMatchObject({ fire: false, band: true });
    const r = await W.runObserver(e, l);
    expect(r.advanced).toBe(true);
    expect(calls[0]).toMatchObject({ model: "cheap", timeout: W.TRIAGE_TIMEOUT_MS });
    expect(calls[1]!.model).toBe("primary");
    expect(records.at(-1)).toMatchObject({ reason: "triage", ok: true });
    // rate limit: a second band within 60s does not call the triage model again
    addUser(db, "tr1", `more ordinary chatter ${"q".repeat(60)}`);
    expect(W.observerGate(e, l).band).toBe(false);
    const before = calls.length;
    expect((await W.runObserver(e, l)).advanced).toBe(false);
    expect(calls.length).toBe(before);
    now += W.TRIAGE_MIN_INTERVAL_MS + 1;
    answer = '{"observe":false}';
    expect(W.observerGate(e, l).band).toBe(true);
    expect((await W.runObserver(e, l)).advanced).toBe(false);
    expect(calls.length).toBe(before + 1); // one triage call, no observer call
  });
  test("triage failure / garbage never fires; retryable failure cools the triage model; heuristic mode never triages", async () => {
    const db = band("tr2");
    const calls: string[] = [];
    const bad = async (c: any) => (calls.push(c.model), Promise.reject(new Error("429 rate limit")));
    const l = new SessionLedger("tr2");
    const e = env(db, "tr2", bad, { smartTriggers: "model", smartTriageModels: "t/cheap", models: "t/cheap" });
    expect((await W.runObserver(e, l)).advanced).toBe(false);
    expect(calls).toEqual(["cheap"]); // own list == default list here (default fallback is covered in config tests)
    expect(getCooldown("observer", "t", "cheap")).toBeDefined();

    const db3 = band("tr3");
    const l3 = new SessionLedger("tr3");
    const calls3: string[] = [];
    const garbage = async (c: any) => (calls3.push(c.model), "I think maybe");
    expect((await W.runObserver(env(db3, "tr3", garbage, { smartTriggers: "model" }), l3)).advanced).toBe(false);
    expect(calls3).toHaveLength(1);

    const db4 = band("tr4");
    const calls4: string[] = [];
    expect((await W.runObserver(env(db4, "tr4", async (c: any) => (calls4.push(c.model), '{"observe":true}'), { smartTriggers: "heuristic" }), new SessionLedger("tr4"))).advanced).toBe(false);
    expect(calls4).toHaveLength(0);
  });
});

describe("decision-model triage", () => {
  const band = (sid: string) => {
    const db = makeDb();
    addUser(db, sid, `ordinary chatter without markers ${"z".repeat(60)}`);
    return db;
  };
  const setup = (sid: string, decide: any, over: Record<string, unknown> = {}) => {
    const calls: string[] = [];
    const chat: string[] = [];
    const gen = async (c: any, p: string) => {
      if (p.includes("durable facts worth")) {
        chat.push(c.model);
        return '{"observe":true}';
      }
      return OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!));
    };
    const records: any[] = [];
    const e: any = { ...env(band(sid), sid, gen, { smartTriggers: "model", smartTriageModels: "t/cheap", smartTriageDecisionModels: "d/one,d/two", ...over }), record: (r: any) => records.push(r), triageTimeoutMs: 50 };
    if (decide) e.decide = (c: any, text: string, s: AbortSignal) => (calls.push(c.model), decide(c, text, s));
    return { e, calls, chat, records, ledger: new SessionLedger(sid) };
  };

  test("config: precedence, threshold range, empty default", () => {
    const d = resolveConfig({}, {}, {}).config;
    expect(d.smartTriageDecisionModels).toEqual([]);
    expect(d.smartTriageDecisionThreshold).toBe(0.6);
    const f = { smartTriageDecisionModels: ["f/dec"], smartTriageDecisionThreshold: 0.7 };
    const o = { smartTriageDecisionModels: "o/dec", smartTriageDecisionThreshold: 0.8 };
    expect(resolveConfig(o, {}, {}).config.smartTriageDecisionModels).toEqual([{ provider: "o", model: "dec" }]);
    expect(resolveConfig(o, {}, f).config).toMatchObject({ smartTriageDecisionModels: [{ provider: "f", model: "dec" }], smartTriageDecisionThreshold: 0.7 });
    const e = resolveConfig(o, { BLACKHOLE_SMART_TRIAGE_DECISION_MODELS: "e/dec", BLACKHOLE_SMART_TRIAGE_DECISION_THRESHOLD: "0.9" }, f);
    expect(e.config).toMatchObject({ smartTriageDecisionModels: [{ provider: "e", model: "dec" }], smartTriageDecisionThreshold: 0.9 });
    expect(e.envOverrides).toMatchObject({ smartTriageDecisionModels: "BLACKHOLE_SMART_TRIAGE_DECISION_MODELS", smartTriageDecisionThreshold: "BLACKHOLE_SMART_TRIAGE_DECISION_THRESHOLD" });
    // validation: out of range falls to the next layer; garbage model list ignored; file [] is valid and disables
    expect(resolveConfig({ smartTriageDecisionThreshold: 0.8 }, {}, { smartTriageDecisionThreshold: 0.3 }).config.smartTriageDecisionThreshold).toBe(0.8);
    expect(resolveConfig({}, { BLACKHOLE_SMART_TRIAGE_DECISION_THRESHOLD: "0.99" }, {}).config.smartTriageDecisionThreshold).toBe(0.6);
    expect(resolveConfig({ smartTriageDecisionModels: "o/dec" }, { BLACKHOLE_SMART_TRIAGE_DECISION_MODELS: "nonsense" }, {}).config.smartTriageDecisionModels).toEqual([{ provider: "o", model: "dec" }]);
    expect(resolveConfig({ smartTriageDecisionModels: "o/dec" }, {}, { smartTriageDecisionModels: [] }).config.smartTriageDecisionModels).toEqual([]);
    expect(resolveConfig({}, {}, {}).effective.smartTriageDecisionModels).toEqual([]);
  });

  test("decisionProbability parses the host answer shape and rejects the rest", () => {
    const ok = { answers: [{ type: "predicate", name: "observe_now", probability: 0.8 }] };
    expect(W.decisionProbability(ok, "observe_now")).toBe(0.8);
    expect(W.decisionProbability({ data: ok }, "observe_now")).toBe(0.8);
    const bad: any[] = [null, {}, { answers: [] }, { answers: [{ type: "error", name: "observe_now", reason: "x" }] }, { answers: [{ type: "choice", name: "observe_now", probability: 0.9 }] }, { answers: [{ type: "predicate", name: "other", probability: 0.9 }] }, { answers: [{ type: "predicate", name: "observe_now", probability: "0.9" }] }, { answers: [{ type: "predicate", name: "observe_now", probability: 1.5 }] }, { answers: [ok.answers[0], ok.answers[0]] }];
    for (const b of bad) expect(() => W.decisionProbability(b, "observe_now")).toThrow();
  });

  test("above threshold fires via decision; engine and probability recorded; chat never called", async () => {
    const t = setup("dt1", async () => 0.75);
    const r = await W.runObserver(t.e, t.ledger);
    expect(r.advanced).toBe(true);
    expect(t.calls).toEqual(["one"]);
    expect(t.chat).toEqual([]);
    expect(t.records.at(-1)).toMatchObject({ reason: "triage", ok: true, engine: "decision:d/one", probability: 0.75 });
  });

  test("threshold boundary: equal fires, below does not (and does not fall back to chat)", async () => {
    const eq = setup("dt2", async () => 0.6);
    expect((await W.runObserver(eq.e, eq.ledger)).advanced).toBe(true);
    const below = setup("dt3", async () => 0.59);
    expect((await W.runObserver(below.e, below.ledger)).advanced).toBe(false);
    expect(below.chat).toEqual([]);
    const custom = setup("dt3b", async () => 0.7, { smartTriageDecisionThreshold: 0.8 });
    expect((await W.runObserver(custom.e, custom.ledger)).advanced).toBe(false);
  });

  test("fail closed to chat triage: API missing, empty chain, throw, timeout, malformed", async () => {
    const missing = setup("dt4", undefined);
    expect((await W.runObserver(missing.e, missing.ledger)).advanced).toBe(true);
    expect(missing.chat).toEqual(["cheap"]);
    expect(missing.records.at(-1)).toMatchObject({ engine: "chat:t/cheap" });

    const empty = setup("dt5", async () => 0.9, { smartTriageDecisionModels: [] });
    await W.runObserver(empty.e, empty.ledger);
    expect(empty.calls).toEqual([]);
    expect(empty.chat).toEqual(["cheap"]);

    const thrown = setup("dt6", async () => {
      throw new Error("boom");
    });
    expect((await W.runObserver(thrown.e, thrown.ledger)).advanced).toBe(true);
    expect(thrown.calls).toEqual(["one", "two"]); // chain fallback, then chat
    expect(thrown.chat).toEqual(["cheap"]);

    const slow = setup("dt7", () => new Promise(() => {}));
    expect((await W.runObserver(slow.e, slow.ledger)).advanced).toBe(true);
    expect(slow.calls).toEqual(["one", "two"]);
    expect(slow.chat).toEqual(["cheap"]);

    for (const [i, v] of [NaN, 2, -1, "0.9", undefined].entries()) {
      const m = setup(`dt8${i}`, async () => v);
      expect((await W.runObserver(m.e, m.ledger)).advanced).toBe(true);
      expect(m.chat).toEqual(["cheap"]);
    }
  });

  test("chain falls through to the second decision model; retryable failure cools the first", async () => {
    const t = setup("dt9", async (c: any) => {
      if (c.model === "one") throw new Error("503 service unavailable");
      return 0.9;
    });
    const r = await W.runObserver(t.e, t.ledger);
    expect(r.advanced).toBe(true);
    expect(t.records.at(-1)).toMatchObject({ engine: "decision:d/two", probability: 0.9 });
    expect(getCooldown("observer", "d", "one")).toBeDefined();
    expect(t.chat).toEqual([]);
  });

  test("rate limit still applies and heuristic signals record engine heuristic", async () => {
    const t = setup("dt10", async () => 0.1);
    await W.runObserver(t.e, t.ledger);
    await W.runObserver(t.e, t.ledger);
    expect(t.calls).toEqual(["one"]);
    const db = makeDb();
    addUser(db, "dt11", `remember to always use tabs ${"y".repeat(60)}`);
    const records: any[] = [];
    const e: any = { ...env(db, "dt11", async (_c: any, p: string) => OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!)), { smartTriggers: "heuristic" }), record: (r: any) => records.push(r) };
    await W.runObserver(e, new SessionLedger("dt11"));
    expect(records.at(-1)).toMatchObject({ reason: "signal:remember", engine: "heuristic" });
  });

  test("prepareDecisionInput truncates to the tail and redacts secrets", () => {
    const long = "a".repeat(20000) + " END";
    const out = W.prepareDecisionInput(long, 12000);
    expect(out.length).toBeLessThanOrEqual(12000);
    expect(out.endsWith("END")).toBe(true);
    const s = W.prepareDecisionInput('Authorization: Bearer abcdefghijklmnop1234 and api_key = "hunter2hunter2" key sk-abcdefghijklmnopqrstuv');
    expect(s).not.toContain("abcdefghijklmnop1234");
    expect(s).not.toContain("hunter2");
    expect(s).not.toContain("sk-abcdefghijklmnopqrstuv");
  });
});

describe("model tiering", () => {
  test("strong chain first when input >= tierStrongAboveTokens; cheap first otherwise; disabled when empty", async () => {
    const mk = async (sid: string, over: Record<string, unknown>) => {
      const db = makeDb();
      addUser(db, sid, "x ".repeat(200));
      const seen: string[] = [];
      const gen = async (c: any, p: string) => (seen.push(c.model), OBS([...p.matchAll(/\[user #(\d+)/g)].map((m) => +m[1]!)));
      await W.runObserver(env(db, sid, gen, over), new SessionLedger(sid));
      return seen;
    };
    expect(await mk("t1", { strongModels: "s/strong", tierStrongAboveTokens: 10 })).toEqual(["strong"]);
    expect(await mk("t2", { strongModels: "s/strong", tierStrongAboveTokens: 1e9 })).toEqual(["primary"]);
    expect(await mk("t3", { tierStrongAboveTokens: 10 })).toEqual(["primary"]);
  });
  test("strong failure falls back to the normal chain; reflector tiers on observation count", async () => {
    const db = makeDb();
    addUser(db, "t4", "z ".repeat(300));
    const l = new SessionLedger("t4");
    for (let i = 0; i < 3; i++) l.addObservations([{ priority: "low", text: `o${i}`, sourceSeqs: [1], recordedAtSeq: 1 }]);
    const seen: string[] = [];
    const gen = async (c: any, p: string) => {
      seen.push(c.model);
      if (c.model === "strong") throw new Error("401 no key");
      return `<blackhole-reflections>[{"text":"d","sourceIds":["${/\[([0-9a-f]{12})\]/.exec(p)![1]}"]}]</blackhole-reflections>`;
    };
    const r = await W.runReflector(env(db, "t4", gen, { strongModels: "s/strong", tierStrongAboveTokens: 1e9, reflectStrongMinObservations: 3 }), l);
    expect(r.advanced).toBe(true);
    expect(seen).toEqual(["strong", "primary"]);
  });
});

describe("auto-reflect", () => {
  const reflGen = (calls: string[]) => async (c: any, p: string) => (calls.push(c.model), `<blackhole-reflections>[{"text":"d","sourceIds":["${/\[([0-9a-f]{12})\]/.exec(p)![1]}"]}]</blackhole-reflections>`);
  test("fires below reflectAfterTokens by count or by high-priority count; needs >=1 observation", async () => {
    const db = makeDb();
    addUser(db, "ar1", "tiny");
    const base = { reflectAfterTokens: 1e9, reflectMinObservations: 3, reflectMinHighPriority: 2 };
    const calls: string[] = [];
    const records: any[] = [];
    const mkEnv = (sid: string, over: Record<string, unknown> = {}) => ({ ...env(db, sid, reflGen(calls), { ...base, ...over }), record: (r: any) => records.push(r) });
    const l = new SessionLedger("ar1");
    expect((await W.runReflector(mkEnv("ar1"), l)).advanced).toBe(false); // 0 observations
    l.addObservations([{ priority: "low", text: "a", sourceSeqs: [1], recordedAtSeq: 1 }, { priority: "low", text: "b", sourceSeqs: [1], recordedAtSeq: 1 }]);
    expect((await W.runReflector(mkEnv("ar1"), l)).advanced).toBe(false); // 2 < 3, no high
    l.addObservations([{ priority: "medium", text: "c", sourceSeqs: [1], recordedAtSeq: 1 }]);
    expect((await W.runReflector(mkEnv("ar1", { autoReflect: false }), l)).advanced).toBe(false);
    expect((await W.runReflector(mkEnv("ar1"), l)).advanced).toBe(true);
    expect(records.at(-1)).toMatchObject({ stage: "reflector", reason: "auto-reflect", ok: true });

    const l2 = new SessionLedger("ar2");
    l2.addObservations([{ priority: "high", text: "h1", sourceSeqs: [1], recordedAtSeq: 1 }, { priority: "high", text: "h2", sourceSeqs: [1], recordedAtSeq: 1 }]);
    expect((await W.runReflector(mkEnv("ar2"), l2)).advanced).toBe(true);
    expect(calls).toHaveLength(2);
  });
  test("threshold still labelled threshold", async () => {
    const db = makeDb();
    addUser(db, "ar3", "z ".repeat(300));
    const l = new SessionLedger("ar3");
    l.addObservations([{ priority: "low", text: "a", sourceSeqs: [1], recordedAtSeq: 1 }]);
    expect(W.reflectorGate(env(db, "ar3", async () => ""), l)).toMatchObject({ fire: true, reason: "threshold" });
  });
});

describe("dropper auto mode", () => {
  const fill = (l: any, prios: string[]) => prios.forEach((p, i) => l.addObservations([{ priority: p, text: `obs ${i} ` + "w".repeat(80), sourceSeqs: [1], recordedAtSeq: 1 }]));
  test("archives covered low/medium first with zero LLM calls; never high; prune mode skips the step", async () => {
    const db = makeDb();
    addUser(db, "da1", "seed");
    const l = new SessionLedger("da1");
    fill(l, ["high", "low", "medium", "high", "low", "medium", "low", "high"]);
    const obs = l.activeObservations;
    // reflection covers every observation (including highs)
    l.addReflections([{ text: "r", sourceIds: obs.map((o) => o.id) }]);
    const highs = obs.filter((o) => o.priority === "high").map((o) => o.id);
    const total = l.activePoolTokens();
    const small = { observationsPoolMaxTokens: total - 10, observationsPoolTargetTokens: Math.floor(total * 0.6) };
    let calls = 0;
    const records: any[] = [];
    const e = { ...env(db, "da1", async () => (calls++, ""), small), record: (r: any) => records.push(r) };
    const r = await W.runDropper(e, l);
    expect(r.advanced).toBe(true);
    expect(calls).toBe(0);
    expect(l.activePoolTokens()).toBeLessThanOrEqual(small.observationsPoolTargetTokens);
    expect(l.archivedObservations.every((o) => o.priority !== "high")).toBe(true);
    expect(l.archivedObservations[0]!.priority).toBe("low"); // low first
    expect(highs.every((id) => l.observationById(id))).toBe(true);
    expect(records.at(-1)).toMatchObject({ stage: "dropper", reason: "pool", model: "deterministic", ok: true });

    // uncovered observations are not touched by the deterministic step -> model is consulted
    const l2 = new SessionLedger("da2");
    fill(l2, ["low", "low", "low", "low", "low", "low"]);
    expect(W.archiveCovered(l2, 0)).toBe(0);
    // prune mode: no deterministic-first step; model is asked
    let calls3 = 0;
    const l3 = new SessionLedger("da3");
    fill(l3, ["low", "medium", "low", "medium", "low", "medium"]);
    l3.addReflections([{ text: "r", sourceIds: l3.activeObservations.map((o) => o.id) }]);
    const t3 = l3.activePoolTokens();
    await W.runDropper(env(db, "da3", async () => (calls3++, ""), { dropperMode: "prune", observationsPoolMaxTokens: t3 - 5, observationsPoolTargetTokens: Math.floor(t3 / 2) }), l3);
    expect(calls3).toBe(1);
  });
});

describe("lastRuns in state.json", () => {
  test("manager records why stages fired, capped at 10, additive to old state", async () => {
    const db = makeDb();
    const { h } = host(db);
    const m = new BlackholeManager(cfg({ reflectAfterTokens: 1e9, smartTriggers: "off" }), h as any, () => 42);
    patchState("lr1", { lastFreedTokens: 5 }); // pre-existing file without lastRuns
    addUser(db, "lr1", "x ".repeat(100));
    await m.runOnce("lr1");
    const st = readState("lr1");
    expect(st.lastFreedTokens).toBe(5);
    expect(st.lastRuns).toEqual([{ stage: "observer", at: 42, reason: "threshold", model: "p/primary", ok: true }]);
    for (let i = 0; i < 14; i++) {
      addUser(db, "lr1", "y ".repeat(100));
      await m.runOnce("lr1", { ignoreGate: true }); // clock is frozen; an unparsable reflector run arms the retry gate
    }
    expect(readState("lr1").lastRuns).toHaveLength(10);
  });
  test("failed chain records ok:false with empty model", async () => {
    const db = makeDb();
    const { h } = host(db, { generate: async () => Promise.reject(new Error("401 no")) });
    const m = new BlackholeManager(cfg(), h as any);
    addUser(db, "lr2", "x ".repeat(100));
    await m.runOnce("lr2");
    expect(readState("lr2").lastRuns).toEqual([expect.objectContaining({ stage: "observer", reason: "threshold", model: "", ok: false })]);
  });
  test("onTurnEnd fires a run for an early signal in the band", async () => {
    const db = makeDb();
    let calls = 0;
    const { h } = host(db, { generate: async (_c: any, p: string) => (calls++, OBS([...p.matchAll(/\[user #(\d+)/g)].map((x) => +x[1]!))) });
    const m = new BlackholeManager(cfg({ reflectAfterTokens: 1e9 }), h as any);
    addUser(db, "lr3", `remember to always use bun ${"y".repeat(60)}`);
    m.onTurnEnd("lr3");
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(1);
    expect(readState("lr3").lastRuns![0]!.reason).toBe("signal:remember");
  });
});

describe("user curation (inbox)", () => {
  const inbox = join(HOME, "inbox");
  let n = 0;
  function drop(op: Record<string, unknown>, name?: string) {
    fs.mkdirSync(inbox, { recursive: true });
    const file = name ?? `${String(++n).padStart(6, "0")}.json`;
    fs.writeFileSync(join(inbox, `${file}.tmp`), JSON.stringify({ version: 1, id: `op-${file}-${Math.random()}`, ...op }));
    fs.renameSync(join(inbox, `${file}.tmp`), join(inbox, file));
    return file;
  }
  const seed = (sid: string, items: { text: string; priority?: "high" | "medium" | "low"; pinned?: boolean }[]) => {
    const l = new SessionLedger(sid);
    const added = l.addObservations(items.map((i) => ({ priority: i.priority ?? "medium", text: i.text, sourceSeqs: [1], recordedAtSeq: 1 })));
    added.forEach((o, i) => items[i]!.pinned && (o.pinned = true));
    l.commit();
    return added;
  };
  const mk = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const db = makeDb();
    const hh = host(db, extra);
    return { db, ...hh, m: new BlackholeManager(cfg(over), hh.h as any) };
  };
  const disk = (sid: string) => new SessionLedger(sid);

  test("pin/unpin/edit/remove/restore/add apply and persist", async () => {
    const { m } = mk();
    const [a, b] = seed("ses_u1", [{ text: "alpha" }, { text: "beta" }]);
    drop({ sessionId: "ses_u1", op: "pin", targetId: a!.id });
    expect(await m.pollInbox()).toBe(1);
    expect(disk("ses_u1").observationById(a!.id)!.pinned).toBe(true);
    drop({ sessionId: "ses_u1", op: "unpin", targetId: a!.id });
    drop({ sessionId: "ses_u1", op: "edit", targetId: b!.id, text: "beta2", priority: "high" });
    await m.pollInbox();
    expect(disk("ses_u1").observationById(a!.id)!.pinned).toBeUndefined();
    expect(disk("ses_u1").observationById(b!.id)).toMatchObject({ text: "beta2", priority: "high", id: b!.id });
    drop({ sessionId: "ses_u1", op: "pin", targetId: b!.id });
    drop({ sessionId: "ses_u1", op: "remove", targetId: b!.id });
    await m.pollInbox();
    let d = disk("ses_u1");
    expect(d.observationById(b!.id)).toBeUndefined();
    const arch = d.archivedObservations.find((o) => o.id === b!.id)!;
    expect(arch.removedBy).toBe("user");
    expect(typeof arch.removedAt).toBe("number");
    expect(arch.pinned).toBeUndefined();
    drop({ sessionId: "ses_u1", op: "restore", targetId: b!.id });
    await m.pollInbox();
    d = disk("ses_u1");
    expect(d.observationById(b!.id)!.removedBy).toBeUndefined();
    expect(d.archivedObservations).toHaveLength(0);
    drop({ sessionId: "ses_u1", op: "add", text: "manual fact", pinned: true });
    await m.pollInbox();
    const added = disk("ses_u1").activeObservations.find((o) => o.text === "manual fact")!;
    expect(added).toMatchObject({ source: "manual", pinned: true, priority: "medium", sourceSeqs: [] });
    expect(fs.readdirSync(inbox).filter((f) => f.endsWith(".json"))).toHaveLength(0);
    expect(readState("ses_u1").lastRuns).toBeUndefined();
  });

  test("add does not move reflector/observer gates", async () => {
    const { m, db } = mk({ reflectAfterTokens: 1, autoReflect: true, reflectMinObservations: 1 });
    addUser(db, "ses_u2", "hello");
    const l = m.ledger("ses_u2");
    l.cursors.observer = { seq: 7, state: "recorded" };
    l.cursors.reflector = { seq: 3, state: "recorded" };
    l.commit();
    drop({ sessionId: "ses_u2", op: "add", text: "manual", priority: "high" });
    await m.pollInbox();
    const manual = m.ledger("ses_u2").activeObservations[0]!;
    expect(manual.recordedAtSeq).toBe(7);
    expect(m.ledger("ses_u2").observationsSince(3)).toHaveLength(0);
    expect(W.reflectorGate(env(db, "ses_u2", async () => ""), m.ledger("ses_u2")).fire).toBe(false);
    expect(m.ledger("ses_u2").cursors.observer!.seq).toBe(7);
  });

  test("pinned survive deterministic and model drops; pinned over target does not loop or call the model", async () => {
    const db = makeDb();
    addUser(db, "ses_u3", "seed");
    const items = Array.from({ length: 10 }, (_, i) => ({ text: `obs ${i} ` + "p".repeat(80), priority: "low" as const, pinned: i < 2 }));
    const added = seed("ses_u3", items);
    const l = new SessionLedger("ses_u3");
    l.addReflections([{ text: "r", sourceIds: added.map((o) => o.id) }]);
    const small = { observationsPoolMaxTokens: 100, observationsPoolTargetTokens: 40 };
    const pinnedIds = added.slice(0, 2).map((o) => o.id);
    let prompt = "";
    const gen = async (_c: any, p: string) => ((prompt = p), `<blackhole-drops>${JSON.stringify(pinnedIds.map((id) => ({ id })))}</blackhole-drops>`);
    expect(W.archiveCovered(l, 40)).toBe(8);
    expect(l.activeObservations.map((o) => o.id)).toEqual(pinnedIds);
    // model path + prune: pinned never accepted/pruned
    const l2 = new SessionLedger("ses_u3");
    const r = await W.runDropper(env(db, "ses_u3", gen, { ...small, dropperMode: "prune" }), l2);
    expect(r.advanced).toBe(true);
    expect(prompt).not.toContain(pinnedIds[0]!);
    expect(l2.activeObservations.filter((o) => o.pinned)).toHaveLength(2);
    expect(W.parseDrops(`<blackhole-drops>[{"id":"${pinnedIds[0]}"}]</blackhole-drops>`, new Set(l2.activeObservations.filter((o) => !o.pinned).map((o) => o.id)))).toEqual([]);
    // only pinned left and above target: no model call, no throw/loop
    let calls = 0;
    const r2 = await W.runDropper(env(db, "ses_u3", async () => (calls++, ""), { observationsPoolMaxTokens: 10, observationsPoolTargetTokens: 5 }), l2);
    expect(r2.advanced).toBe(false);
    expect(calls).toBe(0);
    expect(l2.activeObservations).toHaveLength(2);
  });

  test("malformed / invalid / unknown-target ops move to failed/ with error", async () => {
    const { m } = mk();
    seed("ses_u4", [{ text: "x" }]);
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(join(inbox, "a-bad.json"), "{nope");
    drop({ sessionId: "ses_u4", op: "frobnicate" }, "b-unknown.json");
    drop({ sessionId: "ses_u4", op: "pin", targetId: "nonexistent" }, "c-target.json");
    drop({ sessionId: "ses_u4", op: "add", text: "" }, "d-empty.json");
    drop({ sessionId: "../etc", op: "add", text: "x" }, "e-session.json");
    expect(await m.pollInbox()).toBe(5);
    for (const f of ["a-bad.json", "b-unknown.json", "c-target.json", "d-empty.json", "e-session.json"]) {
      expect(fs.existsSync(join(inbox, f))).toBe(false);
      expect(typeof JSON.parse(fs.readFileSync(join(inbox, "failed", f), "utf-8")).error).toBe("string");
    }
    expect(disk("ses_u4").activeObservations).toHaveLength(1);
  });

  test("duplicate op id is ignored and deleted; .tmp files ignored", async () => {
    const { m } = mk();
    seed("ses_u5", []);
    const body = { version: 1, id: "dup-1", sessionId: "ses_u5", op: "add", text: "once" };
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(join(inbox, "01.json"), JSON.stringify(body));
    fs.writeFileSync(join(inbox, "02.json"), JSON.stringify(body));
    fs.writeFileSync(join(inbox, "03.json.tmp"), JSON.stringify({ ...body, id: "other" }));
    await m.pollInbox();
    expect(disk("ses_u5").activeObservations).toHaveLength(1);
    expect(fs.existsSync(join(inbox, "02.json"))).toBe(false);
    expect(fs.existsSync(join(inbox, "failed", "02.json"))).toBe(false);
    expect(fs.existsSync(join(inbox, "03.json.tmp"))).toBe(true);
    fs.rmSync(join(inbox, "03.json.tmp"));
  });

  test("busy session is skipped and retried on the next tick; other sessions proceed", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { m, db } = mk({ reflectAfterTokens: 1e9 }, { generate: async (_c: any, p: string) => (await gate, OBS([...p.matchAll(/\[user #(\d+)/g)].map((x) => +x[1]!))) });
    const [a] = seed("ses_u6", [{ text: "busy" }]);
    seed("ses_u6b", []);
    addUser(db, "ses_u6", "x ".repeat(300));
    const run = m.runOnce("ses_u6");
    await new Promise((r) => setTimeout(r, 10));
    const f = drop({ sessionId: "ses_u6", op: "pin", targetId: a!.id });
    drop({ sessionId: "ses_u6b", op: "add", text: "other" });
    await m.pollInbox();
    expect(fs.existsSync(join(inbox, f))).toBe(true);
    expect(disk("ses_u6b").activeObservations).toHaveLength(1);
    release();
    await run;
    await m.pollInbox();
    expect(fs.existsSync(join(inbox, f))).toBe(false);
    expect(m.ledger("ses_u6").observationById(a!.id)!.pinned).toBe(true);
  });

  test("injection: pinned first with [pinned] prefix; op refreshes an existing injection, unchanged -> no put", async () => {
    const { m, puts } = mk();
    const [a, b] = seed("ses_u7", [{ text: "older-fact" }, { text: "newer-fact" }]);
    patchState("ses_u7", { lastCompactionAt: 1, lastFreedTokens: 4000 });
    await m.refreshInjection("ses_u7", true);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.indexOf("newer-fact")).toBeLessThan(puts[0]!.indexOf("older-fact"));
    drop({ sessionId: "ses_u7", op: "pin", targetId: a!.id });
    await m.pollInbox();
    expect(puts).toHaveLength(2);
    const text = puts[1]!;
    expect(text).toContain("- [pinned] older-fact");
    expect(text.indexOf("[pinned] older-fact")).toBeLessThan(text.indexOf("newer-fact"));
    drop({ sessionId: "ses_u7", op: "pin", targetId: a!.id }); // idempotent: same render
    await m.pollInbox();
    expect(puts).toHaveLength(2);
    void b;
  });

  test("observer prompt lists user-removed observations (latest 20, <=1500 chars)", async () => {
    const l = new SessionLedger("ses_u8");
    const items = Array.from({ length: 30 }, (_, i) => ({ text: `removed-${i} ` + "z".repeat(100) }));
    const added = seed("ses_u8", items);
    const l2 = new SessionLedger("ses_u8");
    added.forEach((o, i) => l2.removeByUser(o.id, 1000 + i));
    const prompt = W.buildObserverInput(l2, { text: "chunk" }, 40000);
    expect(prompt).toContain("User-removed (do not re-record)");
    const section = prompt.split("User-removed (do not re-record):\n")[1]!.split("\n\nNew conversation chunk")[0]!;
    expect(section.length).toBeLessThanOrEqual(1500);
    expect(section).toContain("removed-29");
    expect(section).not.toContain("removed-5 ");
    expect(W.buildObserverInput(l, { text: "c" }, 100)).not.toContain("User-removed");
    void l;
  });

  test("backward compat: old ledger without new fields loads, pins and renders", async () => {
    fs.mkdirSync(join(HOME, "ses_u9"), { recursive: true });
    fs.writeFileSync(join(HOME, "ses_u9", "ledger.json"), JSON.stringify({ version: 1, observations: [{ id: "aaaaaaaaaaaa", timestamp: 1, priority: "low", text: "old", sourceSeqs: [1], recordedAtSeq: 1 }], archived: [{ id: "bbbbbbbbbbbb", timestamp: 1, priority: "low", text: "arch", sourceSeqs: [1], recordedAtSeq: 1 }], reflections: [], cursors: {} }));
    const { m } = mk();
    expect(m.ledger("ses_u9").activeObservations[0]!.pinned).toBeUndefined();
    expect(renderMemory(m.ledger("ses_u9"), 1000)).toContain("- old");
    drop({ sessionId: "ses_u9", op: "restore", targetId: "bbbbbbbbbbbb" });
    drop({ sessionId: "ses_u9", op: "pin", targetId: "aaaaaaaaaaaa" });
    await m.pollInbox();
    expect(disk("ses_u9").activeObservations.map((o) => o.id)).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
  });

  test("polling is safe without an inbox dir and the timer is unref'd", async () => {
    fs.rmSync(inbox, { recursive: true, force: true });
    const { m } = mk();
    expect(await m.pollInbox()).toBe(0);
    m.startInboxPolling(20);
    await new Promise((r) => setTimeout(r, 50));
    m.dispose();
  });
});

describe("idleCompactMinutes bound", () => {
  test("config: max 35791 accepted, above falls through to default", () => {
    expect(readConfig({ idleCompactMinutes: 35791 }, {}).idleCompactMinutes).toBe(35791);
    expect(readConfig({ idleCompactMinutes: 35792 }, {}).idleCompactMinutes).toBe(55);
    expect(readConfig({ idleCompactMinutes: 1e9 }, {}).idleCompactMinutes).toBe(55);
    expect(readConfig({}, { BLACKHOLE_IDLE_COMPACT_MINUTES: "99999999" }).idleCompactMinutes).toBe(55);
    expect(readConfig({ idleCompactMinutes: 35792 }, { BLACKHOLE_IDLE_COMPACT_MINUTES: "10" }).idleCompactMinutes).toBe(10);
  });
  test("timer delay is clamped to 2^31-1 even if the provider hands out a huge value", () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    (globalThis as any).setTimeout = (fn: any, ms?: number, ...rest: any[]) => (delays.push(ms as number), real(fn, 1e9, ...rest));
    const m = new BlackholeManager({ get: () => ({ ...cfg(), idleCompactMinutes: 1e9 }) } as any, host(makeDb()).h as any);
    try {
      m.armIdleCompaction("ses_idle1");
    } finally {
      (globalThis as any).setTimeout = real;
      m.onActivity("ses_idle1");
      m.dispose();
    }
    expect(delays).toEqual([2 ** 31 - 1]);
  });
});

describe("inbox hardening", () => {
  test("reserved / non-ses_ session ids are rejected", async () => {
    const { parseOp } = await import("../src/inbox.ts");
    const mk = (sessionId: string) => parseOp(JSON.stringify({ version: 1, id: "x", sessionId, op: "add", text: "t" }));
    for (const bad of ["inbox", "models.json", "u1", "ses_", "ses_/x", "ses_" + "a".repeat(125)]) expect("error" in mk(bad)).toBe(true);
    expect("op" in mk("ses_abc-DEF_1")).toBe(true);
    expect("op" in mk("ses_" + "a".repeat(124))).toBe(true);
  });
});

describe("shared per-process runtime (two plugin instances)", () => {
  const g = globalThis as Record<symbol, unknown>;
  const inbox = join(HOME, "inbox");
  let n = 0;
  const drop = (op: Record<string, unknown>) => {
    fs.mkdirSync(inbox, { recursive: true });
    const file = `zz${String(++n).padStart(6, "0")}.json`;
    fs.writeFileSync(join(inbox, `${file}.tmp`), JSON.stringify({ version: 1, id: `sh-${file}-${Math.random()}`, ...op }));
    fs.renameSync(join(inbox, `${file}.tmp`), join(inbox, file));
    return file;
  };
  const SHARED_KEY = Symbol.for("oc-blackhole.shared");
  beforeEach(() => {
    // earlier tests leak managers; start from a clean per-process object
    const old = g[SHARED_KEY] as any;
    if (old?.inboxTimer) clearInterval(old.inboxTimer);
    delete g[SHARED_KEY];
  });
  const pair = () => {
    const db = makeDb();
    const a = new BlackholeManager(cfg(), host(db).h as any);
    const b = new BlackholeManager(cfg(), host(db).h as any);
    return { a, b, db };
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("one SessionLedger per session per process, stored on globalThis", () => {
    const { a, b } = pair();
    expect(a.shared).toBe(b.shared);
    expect(g[SHARED_KEY]).toBe(a.shared);
    expect(a.shared.refs).toBe(2);
    expect(a.ledger("ses_sh1")).toBe(b.ledger("ses_sh1"));
    expect(a.ledger("ses_sh1")).not.toBe(a.ledger("ses_sh2"));
    a.dispose();
    b.dispose();
  });

  test("pin by instance B is not undone by instance A's dropper", async () => {
    const { a, b } = pair();
    const sid = "ses_sh_pin";
    const seeded = new SessionLedger(sid);
    const [x, y] = seeded.addObservations([
      { priority: "low", text: "keep me " + "k".repeat(80), sourceSeqs: [1], recordedAtSeq: 1 },
      { priority: "low", text: "drop me " + "d".repeat(80), sourceSeqs: [1], recordedAtSeq: 1 },
    ]);
    seeded.addReflections([{ text: "r", sourceIds: [x!.id, y!.id] }]);
    seeded.commit();
    a.ledger(sid); // A caches the ledger before B pins
    drop({ sessionId: sid, op: "pin", targetId: x!.id });
    expect(await b.pollInbox()).toBe(1);
    const l = a.ledger(sid);
    expect(l.observationById(x!.id)!.pinned).toBe(true);
    expect(W.archiveCovered(l, 1)).toBe(1);
    l.commit();
    const disk = new SessionLedger(sid);
    expect(disk.activeObservations.map((o) => o.id)).toEqual([x!.id]);
    expect(disk.observationById(x!.id)!.pinned).toBe(true);
    expect(disk.archivedObservations.map((o) => o.id)).toEqual([y!.id]);
    a.dispose();
    b.dispose();
  });

  test("op apply on B keeps A's recorded fact and observer cursor; out-of-process writes are re-read", async () => {
    const { a, b } = pair();
    const sid = "ses_sh_cursor";
    const la = a.ledger(sid);
    const [f] = la.addObservations([{ priority: "high", text: "fact from A", sourceSeqs: [4], recordedAtSeq: 9 }]);
    la.cursors.observer = { seq: 9, state: "recorded" };
    la.commit();
    drop({ sessionId: sid, op: "pin", targetId: f!.id });
    drop({ sessionId: sid, op: "add", text: "manual from UI" });
    expect(await b.pollInbox()).toBe(2);
    let disk = new SessionLedger(sid);
    expect(disk.cursors.observer).toEqual({ seq: 9, state: "recorded" });
    expect(disk.observationById(f!.id)!.pinned).toBe(true);
    expect(disk.activeObservations.some((o) => o.text === "manual from UI")).toBe(true);
    // another process writes the file behind the shared runtime's back
    const other = new SessionLedger(sid);
    const [g2] = other.addObservations([{ priority: "high", text: "fact from other process", sourceSeqs: [5], recordedAtSeq: 12 }]);
    other.cursors.observer = { seq: 12, state: "recorded" };
    other.commit();
    drop({ sessionId: sid, op: "edit", targetId: f!.id, text: "fact from A (edited)" });
    expect(await a.pollInbox()).toBe(1);
    disk = new SessionLedger(sid);
    expect(disk.observationById(g2!.id)).toBeDefined();
    expect(disk.cursors.observer).toEqual({ seq: 12, state: "recorded" });
    expect(disk.observationById(f!.id)!.text).toBe("fact from A (edited)");
    expect(b.ledger(sid)).toBe(a.ledger(sid));
    a.dispose();
    b.dispose();
  });

  test("a session mutex is shared: instance B cannot run while A holds the session", async () => {
    const { a, b } = pair();
    const sid = "ses_sh_mutex";
    expect(a.shared.mutex.tryAcquire(a.shared.key(sid))).toBe(true);
    expect(await b.runOnce(sid)).toBeUndefined();
    drop({ sessionId: sid, op: "add", text: "queued" });
    expect(await b.pollInbox()).toBe(0); // busy session skipped
    a.shared.mutex.release(a.shared.key(sid));
    expect(await b.pollInbox()).toBe(1);
    a.dispose();
    b.dispose();
  });

  test("only one poller runs per process and it survives the first dispose", async () => {
    const { a, b } = pair();
    a.startInboxPolling(15);
    b.startInboxPolling(15);
    expect(a.shared.pollerStarts).toBe(1);
    const sid = "ses_sh_poll";
    drop({ sessionId: sid, op: "add", text: "one" });
    await sleep(80);
    expect(new SessionLedger(sid).activeObservations.map((o) => o.text)).toEqual(["one"]);
    a.dispose();
    expect(a.shared.inboxTimer).toBeDefined();
    drop({ sessionId: sid, op: "add", text: "two" });
    await sleep(80);
    expect(new SessionLedger(sid).activeObservations.map((o) => o.text)).toEqual(["one", "two"]);
    b.dispose();
  });

  test("dispose is reference counted; only the last one stops timers", () => {
    const { a, b } = pair();
    const shared = a.shared;
    a.startInboxPolling(1000);
    const catalogs: string[] = [];
    const mkCat = (name: string) => () => ({ start: () => void catalogs.push(`start:${name}`), dispose: () => void catalogs.push(`dispose:${name}`) });
    a.startCatalog(mkCat("a"));
    b.startCatalog(mkCat("b"));
    expect(catalogs).toEqual(["start:a"]); // one writer per process
    a.armIdleCompaction("ses_sh_rc");
    const rt = shared.peek("ses_sh_rc")!;
    expect(rt.idleTimer).toBeDefined();
    a.dispose();
    a.dispose(); // idempotent
    expect(shared.refs).toBe(1);
    expect(shared.inboxTimer).toBeDefined();
    expect(rt.controller.signal.aborted).toBe(false);
    expect(rt.idleTimer).toBeUndefined(); // timers armed by the disposed instance are cleared
    expect(catalogs).toEqual(["start:a", "dispose:a", "start:b"]); // writer handed to the survivor
    expect(g[SHARED_KEY]).toBe(shared);
    b.dispose();
    expect(shared.refs).toBe(0);
    expect(shared.inboxTimer).toBeUndefined();
    expect(rt.controller.signal.aborted).toBe(true);
    expect(catalogs).toEqual(["start:a", "dispose:a", "start:b", "dispose:b"]);
    expect(g[SHARED_KEY]).toBeUndefined();
  });
});

describe("compaction ownership", () => {
  const mk = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, conflict = false, nowRef = { t: 1_000_000 }) => {
    const db = makeDb();
    const hh = host(db, extra);
    const c = cfg({ compactionMode: "blackhole", ...over });
    const m = new BlackholeManager({ get: () => c, conflict: () => conflict } as any, hh.h as any, () => nowRef.t);
    return { db, m, ...hh, nowRef };
  };

  test("config: compactionMode / compactThresholdPct precedence and validation", () => {
    const d = resolveConfig({}, {}, {}).config;
    expect([d.compactionMode, d.compactThresholdPct]).toEqual(["native", 70]);
    expect(resolveConfig({ compactionMode: "blackhole" }, {}, {}).config.compactionMode).toBe("blackhole");
    expect(resolveConfig({ compactionMode: "blackhole" }, {}, { compactionMode: "native" }).config.compactionMode).toBe("native");
    const e = resolveConfig({}, { BLACKHOLE_COMPACTION_MODE: "blackhole", BLACKHOLE_COMPACT_THRESHOLD_PCT: "85" }, { compactionMode: "native", compactThresholdPct: 50 });
    expect(e.config).toMatchObject({ compactionMode: "blackhole", compactThresholdPct: 85 });
    expect(e.envOverrides).toMatchObject({ compactionMode: "BLACKHOLE_COMPACTION_MODE", compactThresholdPct: "BLACKHOLE_COMPACT_THRESHOLD_PCT" });
    expect(resolveConfig({}, {}, { compactionMode: "auto" }).config.compactionMode).toBe("native");
    for (const bad of [39, 96, "x"]) expect(resolveConfig({ compactThresholdPct: 60 }, {}, { compactThresholdPct: bad }).config.compactThresholdPct).toBe(60);
  });

  test("in-flight guard: duplicates blocked, cleared by ended and by failed, expires after 10 min", async () => {
    const t = mk();
    addUser(t.db, "cg1", "one");
    expect((await t.m.manualCompact("cg1")).ok).toBe(true);
    expect(readState("cg1").compactedAtUserSeq).toBeGreaterThan(0); // set on request
    expect(t.m.compactInFlight("cg1")).toBe(true);
    addUser(t.db, "cg1", "two");
    expect(await t.m.idleFire("cg1")).toBe(false); // idle blocked
    expect((await t.m.manualCompact("cg1")).message).toMatch(/in progress/);
    expect(t.compacts).toHaveLength(1);
    await t.m.onCompactionEnded("cg1", "s");
    expect(t.m.compactInFlight("cg1")).toBe(false);
    expect(await t.m.idleFire("cg1")).toBe(false); // nothing new since the compaction
    addUser(t.db, "cg1", "three");
    expect(await t.m.idleFire("cg1")).toBe(true);
    expect(t.compacts).toHaveLength(2);
    // failed clears, records the failure, restores the user-seq so a retry is possible
    t.m.onCompactionFailed("cg1", "Compaction cancelled");
    expect(t.m.compactInFlight("cg1")).toBe(false);
    expect(readState("cg1").lastCompactionFailure).toMatchObject({ error: "Compaction cancelled" });
    expect(await t.m.idleFire("cg1")).toBe(false); // failure back-off (5 min)
    t.nowRef.t += 5 * 60_000 + 1;
    expect(await t.m.idleFire("cg1")).toBe(true);
    // expiry
    expect(t.m.compactInFlight("cg1")).toBe(true);
    t.nowRef.t += 10 * 60_000 + 1;
    expect(t.m.compactInFlight("cg1")).toBe(false);
    // a later success clears the recorded failure
    await t.m.onCompactionEnded("cg1", "s");
    expect(readState("cg1").lastCompactionFailure).toBeUndefined();
  });

  test("adoptManualCompaction: external manual compact gets guard + back-off; own request, native bypass and native mode are not adopted", async () => {
    const t = mk();
    addUser(t.db, "ad1", "one");
    expect(t.m.adoptManualCompaction("ad1")).toBe("adopted");
    expect(t.m.compactInFlight("ad1")).toBe(true);
    expect(readState("ad1").manualCompactUserSeq).toBeGreaterThan(0);
    expect(t.compacts).toHaveLength(0); // adoption never calls host.compact
    expect(t.m.adoptManualCompaction("ad1")).toBe("inflight");
    expect((await t.m.manualCompact("ad1")).ok).toBe(false);
    t.m.onCompactionFailed("ad1", "boom"); // back-off bookkeeping applies
    expect(t.m.compactInFlight("ad1")).toBe(false);
    expect(readState("ad1").lastCompactionFailure).toMatchObject({ error: "boom" });
    // our own request (/blackhole, /compact in blackhole mode): the started event does not re-adopt
    addUser(t.db, "ad2", "one");
    expect((await t.m.manualCompact("ad2")).ok).toBe(true);
    expect(t.m.adoptManualCompaction("ad2")).toBe("inflight");
    // /compact-native: one bypass, then normal adoption resumes
    addUser(t.db, "ad3", "one");
    await t.m.compactNative("ad3");
    expect(t.compacts).toEqual(["ad2", "ad3"]);
    expect(t.m.compactInFlight("ad3")).toBe(false);
    expect(t.m.adoptManualCompaction("ad3")).toBe("native");
    expect(t.m.adoptManualCompaction("ad3")).toBe("adopted");
    await t.m.onCompactionEnded("ad3", "s");
    // a stale bypass (no manual started event within 60 s) expires and does not swallow a later manual compaction
    await t.m.compactNative("ad3");
    t.nowRef.t += 61_000;
    expect(t.m.adoptManualCompaction("ad3")).toBe("adopted");
    // native mode: never adopted
    const n = mk({ compactionMode: "native" });
    addUser(n.db, "ad4", "one");
    expect(n.m.adoptManualCompaction("ad4")).toBe("off");
    expect(n.m.compactInFlight("ad4")).toBe(false);
  });

  test("compactCommand: blackhole mode runs manualCompact (guarded); native mode is plain native with no adoption or guard", async () => {
    const b = mk();
    addUser(b.db, "cc1", "one");
    expect(await b.m.compactCommand("cc1")).toBeUndefined(); // success posts nothing (a synthetic message would start a model turn)
    expect(b.m.compactInFlight("cc1")).toBe(true);
    expect(await b.m.compactCommand("cc1")).toMatch(/refused|Refused/);
    expect(b.compacts).toEqual(["cc1"]);
    const n = mk({ compactionMode: "native" });
    addUser(n.db, "cc2", "one");
    expect(await n.m.compactCommand("cc2")).toBeUndefined();
    expect(n.compacts).toEqual(["cc2"]);
    expect(n.m.compactInFlight("cc2")).toBe(false); // no Blackhole guard
    expect(readState("cc2").manualCompactUserSeq).toBeUndefined();
    expect(n.m.adoptManualCompaction("cc2")).toBe("off"); // started event not adopted; bypass consumed
    expect(await n.m.compactCommand("cc2")).toBeUndefined(); // repeatable: no manual-guard refusal
    expect(n.compacts).toEqual(["cc2", "cc2"]);
  });

  test("compactNative: a host.compact() rejection clears the bypass", async () => {
    const t = mk({}, { compact: async () => { throw new Error("nope"); } });
    addUser(t.db, "ad5", "one");
    await expect(t.m.compactNative("ad5")).rejects.toThrow("nope");
    expect(t.m.adoptManualCompaction("ad5")).toBe("adopted");
  });

  test("a host.compact() rejection releases the guard", async () => {
    const t = mk({}, { compact: async () => { throw new Error("nope"); } });
    addUser(t.db, "cg2", "one");
    await expect(t.m.manualCompact("cg2")).rejects.toThrow("nope");
    expect(t.m.compactInFlight("cg2")).toBe(false);
  });

  test("threshold trigger: usage >= pct fires once; below/unknown/native/conflict do not", async () => {
    const usage = { measured: 800, limit: 1000 };
    const t = mk({ compactThresholdPct: 70 }, { contextUsage: async () => usage });
    addUser(t.db, "th1", "hello");
    usage.measured = 600;
    expect(await t.m.thresholdCompact("th1")).toBe("below");
    usage.measured = 700;
    expect(await t.m.thresholdCompact("th1")).toBe("requested");
    expect(await t.m.thresholdCompact("th1")).toBe("inflight");
    expect(t.compacts).toHaveLength(1);
    await t.m.onCompactionEnded("th1", "s");
    expect(await t.m.thresholdCompact("th1")).toBe("nothing-new"); // no new user message since
    addUser(t.db, "th1", "more");
    usage.limit = 0;
    expect(await t.m.thresholdCompact("th1")).toBe("unknown");
    const native = mk({ compactionMode: "native" }, { contextUsage: async () => ({ measured: 999, limit: 1000 }) });
    addUser(native.db, "th2", "x");
    expect(await native.m.thresholdCompact("th2")).toBe("off");
    const conflicted = mk({}, { contextUsage: async () => ({ measured: 999, limit: 1000 }) }, true);
    addUser(conflicted.db, "th3", "x");
    expect(await conflicted.m.thresholdCompact("th3")).toBe("backoff");
    expect(conflicted.compacts).toHaveLength(0);
    expect(conflicted.m.compactionOwned()).toBe(false);
    expect(t.m.compactionOwned()).toBe(true);
  });

  test("status: memory marker, idle countdown, threshold line, native wording", async () => {
    const usage = { measured: 480, limit: 1000 };
    const t = mk({ compactThresholdPct: 70, idleCompactMinutes: 55 }, { contextUsage: async () => usage });
    addUser(t.db, "st1", "hello");
    let s = await t.m.status("st1");
    expect(s).toContain("blackhole memory: on\n");
    expect(s).not.toContain("(default)");
    expect(s).toContain("context 48% of window, auto compaction at 70% (about 220 tokens left)");
    expect(s).toContain("idle compaction: off (not armed");
    await t.m.setMemory("st1", false);
    expect(await t.m.status("st1")).toContain("blackhole memory: off (session override)");
    await t.m.setMemory("st1", true);
    expect(await t.m.status("st1")).toContain("blackhole memory: on (session override)");
    // idle armed: remaining measured from the timer's own due time
    t.m.armIdleCompaction("st1");
    t.nowRef.t += 14 * 60_000;
    expect(await t.m.status("st1")).toContain("idle compaction in 41m");
    t.nowRef.t += 41 * 60_000;
    expect(await t.m.status("st1")).toContain("idle compaction: due");
    // conditions that make the real trigger skip are reflected
    t.nowRef.t -= 2 * 60_000; // 53 min after arming, 2 min before due
    patchState("st1", { lastCompactionFailure: { at: t.nowRef.t - 1000, error: "x" } });
    expect(await t.m.status("st1")).toContain("idle compaction: off (will be skipped: last compaction failed");
    patchState("st1", { lastCompactionFailure: { at: t.nowRef.t - 30 * 60_000, error: "x" } }); // back-off over before it fires
    expect(await t.m.status("st1")).toContain("idle compaction in 2m");
    patchState("st1", { lastCompactionFailure: undefined, compactedAtUserSeq: latestUserSeq(t.db, "st1") });
    expect(await t.m.status("st1")).toContain("idle compaction: off (nothing new");
    t.m.onActivity("st1");
    // idle disabled
    const off = mk({ idleCompactMinutes: 0 });
    addUser(off.db, "st2", "x");
    expect(await off.m.status("st2")).toContain("idle compaction: off (idleCompactMinutes=0)");
    // threshold reached / unknown usage
    usage.measured = 750;
    expect(await t.m.status("st1")).toContain("context 75% of window, auto compaction at 70% (threshold reached)");
    usage.limit = 0;
    expect(await t.m.status("st1")).toContain("context: unknown, auto compaction at 70%");
    const noHost = mk();
    addUser(noHost.db, "st3", "x");
    expect(await noHost.m.status("st3")).toContain("context: unknown, auto compaction at 70%");
    // native mode: no numbers for the threshold
    const n = mk({ compactionMode: "native" }, { contextUsage: async () => ({ measured: 480, limit: 1000 }) });
    addUser(n.db, "st4", "x");
    n.m.armIdleCompaction("st4");
    const ns = await n.m.status("st4");
    expect(ns).toContain("auto compaction: handled by OpenCode (native mode)");
    expect(ns).not.toContain("context 48%");
    n.m.onActivity("st4");
    expect(ns).toContain("idle compaction in 55m"); // idle TTL also applies in native mode
  });

  test("publishAutoCompaction writes the panel snapshot (state.json autoCompaction) from the same helpers as status", async () => {
    const usage = { measured: 480, limit: 1000 };
    const t = mk({ compactThresholdPct: 70, idleCompactMinutes: 55 }, { contextUsage: async () => usage });
    addUser(t.db, "pub1", "hello");
    await t.m.publishAutoCompaction("pub1");
    expect(readState("pub1").autoCompaction).toEqual({
      at: t.nowRef.t, mode: "blackhole", thresholdPct: 70, owned: true,
      idle: { dueAt: null, off: "not armed: arms when the session goes idle" }, context: { measured: 480, limit: 1000 },
    });
    t.m.armIdleCompaction("pub1");
    await t.m.publishAutoCompaction("pub1");
    expect(readState("pub1").autoCompaction!.idle).toEqual({ dueAt: t.nowRef.t + 55 * 60_000, off: null }); // absolute timestamp
    // idleFire's own publish keeps the last usage and does not call the host
    const spy = mk({}, { contextUsage: async () => { throw new Error("must not be called"); } });
    addUser(spy.db, "pub2", "x");
    patchState("pub2", { autoCompaction: { at: 1, mode: "blackhole", thresholdPct: 70, owned: true, idle: { dueAt: null, off: "x" }, context: { measured: 5, limit: 10 } } });
    await spy.m.publishAutoCompaction("pub2", false);
    expect(readState("pub2").autoCompaction!.context).toEqual({ measured: 5, limit: 10 });
    // unknown usage / thrown host call -> null; invalid limit -> null
    usage.limit = 0;
    await t.m.publishAutoCompaction("pub1");
    expect(readState("pub1").autoCompaction!.context).toBeNull();
    const boom = mk({}, { contextUsage: async () => { throw new Error("down"); } });
    addUser(boom.db, "pub3", "x");
    await boom.m.publishAutoCompaction("pub3");
    expect(readState("pub3").autoCompaction!.context).toBeNull();
    // native mode: not owned, no usage numbers, idle still reported
    const n = mk({ compactionMode: "native" }, { contextUsage: async () => ({ measured: 480, limit: 1000 }) });
    addUser(n.db, "pub4", "x");
    n.m.armIdleCompaction("pub4");
    await n.m.publishAutoCompaction("pub4");
    expect(readState("pub4").autoCompaction).toMatchObject({ mode: "native", owned: false, context: null, idle: { dueAt: n.nowRef.t + 55 * 60_000 } });
    // idle disabled
    const off = mk({ idleCompactMinutes: 0 });
    addUser(off.db, "pub5", "x");
    await off.m.publishAutoCompaction("pub5");
    expect(readState("pub5").autoCompaction!.idle).toEqual({ dueAt: null, off: "idleCompactMinutes=0" });
    for (const id of ["pub1", "pub4"]) (id === "pub1" ? t : n).m.onActivity(id);
  });

  test("id-less events are deduplicated across two managers", async () => {
    const { eventKey } = await import("../src/manager.ts");
    const a = new BlackholeManager(cfg(), host(makeDb()).h as any, () => 5000);
    const b = new BlackholeManager(cfg(), host(makeDb()).h as any, () => 5000);
    const ev = { type: "session.compaction.ended", data: { sessionID: "ses_x", inputID: "inp1" } };
    expect(a.firstSeenEvent({ ...ev })).toBe(true);
    expect(b.firstSeenEvent({ ...ev })).toBe(false);
    expect(a.firstSeenEvent({ ...ev, data: { ...ev.data, inputID: "inp2" } })).toBe(true);
    const idle = { type: "session.idle", data: { sessionID: "ses_x" } };
    expect(a.firstSeenEvent(idle)).toBe(true);
    expect(b.firstSeenEvent({ ...idle })).toBe(false); // same 2 s bucket
    expect(eventKey({ id: "e1", type: "t" })).toBe("e1");
    expect(eventKey({ type: "session.idle", data: { sessionID: "s" } }, 1000)).not.toBe(eventKey({ type: "session.idle", data: { sessionID: "s" } }, 9000));
    expect(eventKey({})).toBeUndefined();
    a.dispose();
    b.dispose();
  });

  test("conflict detection: JSONC strip, host compaction.auto, ConfigStore publishes compactionConflict", async () => {
    const { stripJsonc, detectHostCompactionAuto } = await import("../src/hostconfig.ts");
    const text = '{ // c\n "a": "x // not a comment", /* b */ "compaction": { "auto": true, "keep": { "tokens": 1, }, }, }';
    expect(JSON.parse(stripJsonc(text)).compaction.auto).toBe(true);
    const dir = join(HOME, "hostcfg");
    fs.mkdirSync(dir, { recursive: true });
    const f = join(dir, "opencode.jsonc");
    fs.writeFileSync(f, text);
    expect(detectHostCompactionAuto([f])).toBe(true);
    fs.writeFileSync(f, '{ "compaction": { "auto": false } }');
    expect(detectHostCompactionAuto([f])).toBe(false);
    fs.writeFileSync(f, "{}");
    expect(detectHostCompactionAuto([f])).toBe(true);
    fs.writeFileSync(f, "{ broken");
    expect(detectHostCompactionAuto([f])).toBeUndefined();
    expect(detectHostCompactionAuto([join(dir, "missing.jsonc")])).toBeUndefined();

    const root = join(HOME, "conflict-root");
    fs.mkdirSync(root, { recursive: true });
    const eff = () => JSON.parse(fs.readFileSync(effectiveConfigPath(root), "utf-8"));
    const mkStore = (mode: string, auto: boolean | undefined) => new ConfigStore({ compactionMode: mode }, {}, () => 1, () => root, () => auto);
    const s1 = mkStore("blackhole", true);
    expect(s1.conflict()).toBe(true);
    expect(eff()).toMatchObject({ compactionConflict: true, hostCompactionAuto: true });
    const s2 = mkStore("blackhole", false);
    expect(s2.conflict()).toBe(false);
    expect(eff()).toMatchObject({ compactionConflict: false, hostCompactionAuto: false });
    expect(mkStore("native", true).conflict()).toBe(false);
    expect(mkStore("blackhole", undefined).conflict()).toBe(false);
    expect(eff().hostCompactionAuto).toBeNull();
    expect(eff().compactionAutoUnknown).toBe(true); // blackhole + unreadable host config
    expect(mkStore("blackhole", undefined).autoUnknown()).toBe(true);
    expect(mkStore("blackhole", false).autoUnknown()).toBe(false);
    expect(mkStore("native", undefined).autoUnknown()).toBe(false);
  });

  test("unknown host compaction.auto: threshold trigger fails safe (backoff, no usage fetch)", async () => {
    let fetched = 0;
    const db = makeDb();
    const hh = host(db, { contextUsage: async () => (fetched++, { measured: 999, limit: 1000 }) });
    const c = cfg({ compactionMode: "blackhole" });
    const m = new BlackholeManager({ get: () => c, conflict: () => false, autoUnknown: () => true } as any, hh.h as any);
    addUser(db, "au1", "x");
    expect(await m.thresholdCompact("au1")).toBe("backoff");
    expect(fetched).toBe(0);
    expect(hh.compacts).toHaveLength(0);
  });

  test("failure back-off: no re-request within 5 min (threshold and idle), retry after, success clears", async () => {
    let fetched = 0;
    const t = mk({}, { contextUsage: async () => (fetched++, { measured: 900, limit: 1000 }) });
    addUser(t.db, "fb1", "one");
    expect(await t.m.thresholdCompact("fb1")).toBe("requested");
    t.m.onCompactionFailed("fb1", "Compaction cancelled");
    expect(readState("fb1").lastCompactionFailure).toBeDefined();
    const before = fetched;
    // immediate turn end: backed off, no usage fetch, no request
    expect(await t.m.thresholdCompact("fb1")).toBe("backoff");
    expect(await t.m.idleFire("fb1")).toBe(false);
    expect(fetched).toBe(before);
    expect(t.compacts).toHaveLength(1);
    // just under 5 minutes: still backed off
    t.nowRef.t += 5 * 60_000 - 1;
    expect(await t.m.thresholdCompact("fb1")).toBe("backoff");
    // after 5 minutes it may retry
    t.nowRef.t += 2;
    expect(await t.m.thresholdCompact("fb1")).toBe("requested");
    expect(t.compacts).toHaveLength(2);
    // a successful compaction clears the failure
    await t.m.onCompactionEnded("fb1", "s");
    expect(readState("fb1").lastCompactionFailure).toBeUndefined();
    // idle retry also allowed after the window
    t.m.onCompactionFailed("fb1", "x");
    addUser(t.db, "fb1", "two");
    expect(await t.m.idleFire("fb1")).toBe(false);
    t.nowRef.t += 5 * 60_000 + 1;
    expect(await t.m.idleFire("fb1")).toBe(true);
  });
});

describe("deterministic compaction summary (hook decision)", () => {
  const mk = (over: Record<string, unknown> = {}, nowRef = { t: 1_000_000 }) => {
    const db = makeDb();
    const hh = host(db);
    const c = cfg({ compactionMode: "blackhole", ...over });
    const m = new BlackholeManager({ get: () => c, conflict: () => false } as any, hh.h as any, () => nowRef.t);
    return { db, m, ...hh, nowRef };
  };
  const msgs = [
    { role: "user", content: [{ type: "text", text: "Goal: fix /srv/app/a.ts" }] },
    { role: "assistant", content: [{ type: "text", text: "on it" }] },
  ];

  test("config: deterministicSummary (default true) and summaryMaxTokens (default 6000, 500..50000) through env/file/options + effective-config", () => {
    const d = resolveConfig({}, {}, {});
    expect([d.config.deterministicSummary, d.config.summaryMaxTokens]).toEqual([true, 6000]);
    expect(resolveConfig({ deterministicSummary: false }, {}, {}).config.deterministicSummary).toBe(false);
    expect(resolveConfig({ deterministicSummary: false }, {}, { deterministicSummary: true }).config.deterministicSummary).toBe(true);
    const e = resolveConfig({}, { BLACKHOLE_DETERMINISTIC_SUMMARY: "off", BLACKHOLE_SUMMARY_MAX_TOKENS: "9000" }, { summaryMaxTokens: 700 });
    expect([e.config.deterministicSummary, e.config.summaryMaxTokens]).toEqual([false, 9000]);
    expect(e.envOverrides.deterministicSummary).toBe("BLACKHOLE_DETERMINISTIC_SUMMARY");
    expect(resolveConfig({}, {}, { summaryMaxTokens: 100 }).config.summaryMaxTokens).toBe(6000); // below 500: invalid
    expect(d.effective.deterministicSummary).toBe(true);
    expect(d.defaults.summaryMaxTokens).toBe(6000);
  });

  test("blackhole mode + deterministicSummary: a summary with the engine metadata (same result on every call: idempotent)", () => {
    const t = mk();
    const r = t.m.deterministicSummary("ds1", msgs as any)!;
    expect(r.summary).toContain("## Objective\nGoal: fix /srv/app/a.ts");
    expect(r.metadata).toMatchObject({ engine: "blackhole-deterministic", sourceMessages: 2 });
    expect(t.m.deterministicSummary("ds1", msgs as any)).toEqual(r);
  });

  test("native mode, deterministicSummary=false, summaryMaxTokens: decided from the live config", () => {
    expect(mk({ compactionMode: "native" }).m.deterministicSummary("ds2", msgs as any)).toBeUndefined();
    expect(mk({ deterministicSummary: false }).m.deterministicSummary("ds2", msgs as any)).toBeUndefined();
    const big = Array.from({ length: 200 }, (_, i) => ({ role: "user", content: [{ type: "text", text: `request ${i} ${"pad ".repeat(60)}` }] }));
    const r = mk({ summaryMaxTokens: 500 }).m.deterministicSummary("ds2", big as any)!;
    expect(r.summary.length).toBeLessThanOrEqual(2000);
    expect(r.summary).toContain("199");
  });

  test("/compact-native bypass leaves event.result unset until the compaction ends, fails or 60 s pass; the next compaction is Blackhole's again", async () => {
    const t = mk();
    await t.m.compactNative("ds3");
    expect(t.m.deterministicSummary("ds3", msgs as any)).toBeUndefined();
    expect(t.m.deterministicSummary("ds3", msgs as any)).toBeUndefined(); // not consumed: the second plugin instance decides the same
    await t.m.onCompactionEnded("ds3", "## Objective\nx");
    expect(t.m.deterministicSummary("ds3", msgs as any)).toBeDefined();
    await t.m.compactNative("ds3");
    t.m.onCompactionFailed("ds3", "boom");
    expect(t.m.deterministicSummary("ds3", msgs as any)).toBeDefined();
    await t.m.compactNative("ds3");
    t.nowRef.t += 61_000;
    expect(t.m.deterministicSummary("ds3", msgs as any)).toBeDefined();
    // a rejected native request does not leave the bypass behind
    const bad = mk({}, { t: 1 });
    (bad.m as any).host.compact = async () => {
      throw new Error("nope");
    };
    await expect(bad.m.compactNative("ds3b")).rejects.toThrow("nope");
    expect(bad.m.deterministicSummary("ds3b", msgs as any)).toBeDefined();
  });

  test("builder failure or an empty/too-short result: undefined (native summary) and logged", () => {
    const t = mk();
    const boom = [{ get role(): string { throw new Error("bad message"); }, content: [] }];
    expect(t.m.deterministicSummary("ds4", boom as any)).toBeUndefined();
    expect(t.logs.join("\n")).toMatch(/deterministic summary failed for ds4, native summary used: Error: bad message/);
    expect(t.m.deterministicSummary("ds4", [] as any)).toBeUndefined();
    expect(t.logs.join("\n")).toMatch(/empty\/too short for ds4/);
  });

  test("summary text feeds the freed-token estimate and the hook bookkeeping is untouched", async () => {
    const t = mk();
    addUser(t.db, "ds5", "hello");
    await t.m.onCompactionHook("ds5", 4000 * 4);
    const r = t.m.deterministicSummary("ds5", msgs as any)!;
    await t.m.onCompactionEnded("ds5", r.summary);
    expect(readState("ds5").lastFreedTokens).toBe(4000 - Math.ceil(r.summary.length / 4));
  });
});
