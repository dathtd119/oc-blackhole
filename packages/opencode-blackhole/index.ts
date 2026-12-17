// oc-blackhole for OpenCode 2.5.1 — memory layer port (observational memory).
//   events (session.execution.succeeded / session.idle)  -> Observer -> Reflector -> Dropper pipeline
//   session.hook("compaction")                          -> observer flush; compactionMode=blackhole: deterministic summary (event.result, no model call)
//   session.compaction.ended                            -> memory injected as instruction entry `blackhole-memory`
//   idle TTL (55 min)                                   -> ctx.session.compact()
//   /blackhole  /blackhole-memory [status|on|off]  /compact (always registered; Blackhole flow when compactionMode=blackhole, native otherwise)  /compact-native
// Summary: Blackhole's own (src/summarize.ts) in blackhole mode, else OpenCode's native model summary (opencode.jsonc `compaction`). See docs/BLACKHOLE.md.

import { CatalogWriter, catalogSourceFromCtx, localGet, processCatalogSource, registerCatalogSource } from "./src/catalog.ts";
import { fmtModels } from "./src/config.ts";
import { openHistoryDb } from "./src/history.ts";
import { BlackholeManager, type Host } from "./src/manager.ts";
import { ConfigStore } from "./src/settings.ts";
import type { ModelCandidate } from "./src/types.ts";
import { DECISION_QUESTION, decisionProbability } from "./src/workers.ts";

const EVENT_TYPES = [
  "session.execution.succeeded",
  "session.execution.started",
  "session.idle",
  "session.inbox.enqueued",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
];

function withTimeout<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`generate timed out after ${ms}ms`)), ms);
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export default {
  id: "oc-blackhole",
  async setup(ctx: any) {
    const log = (message: string) => console.error(`[oc-blackhole] ${message}`);
    // Hot-reloaded: <root>/config.json > plugin options (env still wins); also writes <root>/effective-config.json.
    const store = new ConfigStore((ctx.options ?? {}) as Record<string, unknown>);
    const config = store.get();
    const sessionModelFallback = /^(on|1|true|yes)$/i.test(process.env.BLACKHOLE_SESSION_MODEL_FALLBACK ?? "");

    let db;
    try {
      db = await openHistoryDb();
    } catch (error) {
      log(`history DB unavailable, memory layer disabled: ${String(error)}`);
      return;
    }

    const childCache = new Map<string, boolean>();
    const isChild = async (sessionID: string): Promise<boolean> => {
      if (childCache.has(sessionID)) return childCache.get(sessionID)!;
      let child = false;
      try {
        const r: any = await ctx.session.get({ sessionID });
        const info = r?.data ?? r;
        child = Boolean(info?.parentID);
      } catch {
        /* treat as root */
      }
      childCache.set(sessionID, child);
      return child;
    };

    const host: Host = {
      db,
      log,
      async generate(candidate: ModelCandidate, prompt: string, signal: AbortSignal, timeoutMs?: number) {
        const r: any = await withTimeout(
          ctx.experimental.generate.text({ model: { providerID: candidate.provider, id: candidate.model }, prompt }),
          timeoutMs ?? store.get().generateTimeoutMs,
          signal,
        );
        const text = typeof r === "string" ? r : (r?.data?.text ?? r?.text);
        if (typeof text !== "string") throw new Error("generate returned no text");
        return text;
      },
      // Only defined when the host exposes generate.decisions (OpenCode >= 2.2); otherwise triage uses the chat chain.
      decide:
        typeof ctx.experimental?.generate?.decisions === "function"
          ? async (candidate: ModelCandidate, text: string, signal: AbortSignal) => {
              const r: any = await ctx.experimental.generate.decisions({
                model: { providerID: candidate.provider, id: candidate.model },
                input: [{ type: "text", text }],
                questions: [{ type: "predicate", name: DECISION_QUESTION.name, instructions: DECISION_QUESTION.instructions, criteria: DECISION_QUESTION.criteria }],
              });
              return decisionProbability(r, DECISION_QUESTION.name);
            }
          : undefined,
      async putEntry(sessionID, key, value) {
        await ctx.session.instructions.entry.put({ sessionID, key, value });
      },
      async removeEntry(sessionID, key) {
        await ctx.session.instructions.entry.remove({ sessionID, key });
      },
      async compact(sessionID) {
        await ctx.session.compact({ sessionID });
      },
      async contextUsage(sessionID) {
        try {
          const r: any = await localGet(`/api/experimental/session/${encodeURIComponent(sessionID)}/context/usage`);
          const w = (r?.data ?? r)?.window;
          if (typeof w?.measured === "number" && typeof w?.limit === "number") return { measured: w.measured, limit: w.limit };
        } catch {
          /* unknown usage never triggers */
        }
        return undefined;
      },
      async sessionModel(sessionID) {
        if (!sessionModelFallback) return undefined;
        try {
          const r: any = await ctx.session.get({ sessionID });
          const m = (r?.data ?? r)?.model;
          if (m?.providerID && m?.id) return { provider: m.providerID, model: m.id };
        } catch {
          /* none */
        }
        return undefined;
      },
    };

    const mgr = new BlackholeManager(store, host);

    // models.json for the UI model picker (non-blocking; failures only log)
    // (one writer per process: the manager registers it in the shared runtime)
    // every location registers its own ctx source; the single process-wide writer publishes their union
    const unregisterCatalogSource = registerCatalogSource(catalogSourceFromCtx(ctx));
    mgr.startCatalog(
      () =>
        new CatalogWriter(
          processCatalogSource(),
          () => {
            const c = store.get();
            return fmtModels([...c.observerModels, ...c.reflectorModels, ...c.dropperModels, ...c.smartTriageModels, ...c.smartTriageDecisionModels, ...c.strongModels]);
          },
          log,
        ),
    );

    mgr.startInboxPolling();

    // ---- events
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ types: EVENT_TYPES, signal: controller.signal })) {
          try {
            const sessionID: string | undefined = ev?.data?.sessionID;
            if (!sessionID || !mgr.firstSeenEvent(ev)) continue;
            switch (ev.type) {
              case "session.execution.started":
                mgr.onActivity(sessionID);
                void mgr.publishAutoCompaction(sessionID);
                break;
              case "session.inbox.enqueued":
                mgr.onActivity(sessionID);
                void mgr.publishAutoCompaction(sessionID);
                break;
              case "session.execution.succeeded":
              case "session.idle":
                if (await isChild(sessionID)) break;
                mgr.onTurnEnd(sessionID);
                mgr.armIdleCompaction(sessionID);
                void mgr.publishAutoCompaction(sessionID);
                mgr.thresholdCompact(sessionID).catch((e) => log(`threshold compaction error: ${String(e)}`));
                break;
              case "session.compaction.started":
                if (ev.data?.reason === "manual") mgr.adoptManualCompaction(sessionID);
                break;
              case "session.compaction.ended":
                await mgr.onCompactionEnded(sessionID, String(ev.data.text ?? ""));
                void mgr.publishAutoCompaction(sessionID);
                break;
              case "session.compaction.failed":
                log(`compaction failed for ${sessionID}: ${ev.data?.error?.message ?? "unknown"}`);
                mgr.onCompactionFailed(sessionID, String(ev.data?.error?.message ?? "unknown"));
                void mgr.publishAutoCompaction(sessionID);
                break;
            }
          } catch (error) {
            log(`event handler error: ${String(error)}`);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) log(`event stream ended: ${String(error)}`);
      }
    })();

    // ---- compaction hook: observer flush (bounded) + transcript size for the freed-token estimate, then (compactionMode=blackhole
    // + deterministicSummary) the Blackhole summary as `event.result`, which makes the host skip its summarization request.
    // The hook is registered once per plugin instance (per location): an `event.result` another instance already set is kept.
    await ctx.session.hook("compaction", async (event: any) => {
      try {
        const chars = JSON.stringify(event.messages ?? []).length;
        await mgr.onCompactionHook(event.sessionID, chars);
      } catch (error) {
        log(`compaction hook error: ${String(error)}`);
      }
      try {
        if (event.result !== undefined) return;
        const r = mgr.deterministicSummary(event.sessionID, event.messages ?? []);
        if (r) {
          event.result = { summary: r.summary, metadata: r.metadata };
          log(`compaction summary by blackhole for ${event.sessionID} (${r.summary.length} chars from ${(event.messages ?? []).length} messages)`);
        }
      } catch (error) {
        log(`compaction summary error, native summary used: ${String(error)}`);
      }
    });

    // ---- commands
    // /compact ownership: `compact` and `compact-native` are ALWAYS registered (a typed /compact with no server command of
    // that name would be sent as plain prompt text). The handler decides by the current mode at run time:
    // blackhole -> manualCompact (guard, back-off, chip); native -> plain native compact with the one-shot bypass.
    await ctx.command.transform((editor: any) => {
      editor.add({
        name: "compact",
        description: "Compact this session. compactionMode=blackhole: via Blackhole (in-flight guard, failure back-off); native: OpenCode's native compact. /compact-native always runs the native compact.",
        execute: async ({ sessionID }: any) => {
          let text: string | undefined;
          try {
            text = await mgr.compactCommand(sessionID);
          } catch (error) {
            text = `compact error: ${error instanceof Error ? error.message : String(error)}`;
          }
          // only refusals/errors are posted (resume:false = no model turn); a success posts nothing (see docs/BLACKHOLE.md 3.2b)
          if (text) await ctx.session.synthetic({ sessionID, text, resume: false });
        },
      });
      editor.add({
        name: "compact-native",
        description: "Compact this session with OpenCode's native compaction (bypasses Blackhole's compaction ownership).",
        execute: async ({ sessionID }: any) => {
          try {
            await mgr.compactNative(sessionID);
          } catch (error) {
            await ctx.session.synthetic({ sessionID, text: `compact-native error: ${error instanceof Error ? error.message : String(error)}`, resume: false });
          }
        },
      });
      editor.add({
        name: "blackhole",
        description: "Compact this session now. Refused until a new user message arrives after the previous manual compaction.",
        execute: async ({ sessionID }: any) => {
          let text: string | undefined;
          try {
            const r = await mgr.manualCompact(sessionID);
            if (r.ok) log(`/blackhole: ${r.message} (${sessionID})`);
            else text = `blackhole: ${r.message}`;
          } catch (error) {
            text = `blackhole error: ${error instanceof Error ? error.message : String(error)}`;
          }
          // success posts nothing: a synthetic message starts a model turn (verified); refusals use resume:false
          if (text) await ctx.session.synthetic({ sessionID, text, resume: false });
        },
      });
      editor.add({
        name: "blackhole-memory",
        description: "Observational memory: /blackhole-memory [status|on|off] (per-session toggle; status shows ledger and cursors).",
        execute: async ({ sessionID, prompt }: any) => {
          const arg = String(prompt?.text ?? "").trim().toLowerCase();
          let text: string;
          try {
            if (arg === "on" || arg === "off") {
              await mgr.setMemory(sessionID, arg === "on");
              text = `blackhole memory ${arg} for this session.`;
            } else if (arg === "" || arg === "status") {
              text = await mgr.status(sessionID);
            } else {
              text = "Usage: /blackhole-memory [status|on|off]";
            }
          } catch (error) {
            text = `blackhole-memory error: ${error instanceof Error ? error.message : String(error)}`;
          }
          await ctx.session.synthetic({ sessionID, text });
        },
      });
    });

    log(`loaded (memory=${config.memory}, observer>=${config.observeAfterTokens}, models=${config.observerModels.map((m) => `${m.provider}/${m.model}`).join(",")})`);
    return () => {
      controller.abort();
      unregisterCatalogSource();
      mgr.dispose();
    };
  },
};
