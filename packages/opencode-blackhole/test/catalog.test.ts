// bun test test   (model catalog builder + writer)
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogWriter, MAX_MODELS, buildCatalog, catalogSig, compositeSource, modelsPath, processCatalogSource, registerCatalogSource } from "../src/catalog.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "bh-cat-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const providers = { location: {}, data: [{ id: "anthropic", name: "Anthropic", activation: "auto", settings: { baseURL: "https://u:p@x" }, headers: { k: "secret" } }, { id: "off", name: "Off", activation: "disabled" }] };
const models = {
  location: {},
  data: [
    { id: "claude-haiku-5-5", modelID: "claude-haiku-5-5", providerID: "anthropic", name: "Claude Haiku 5.5", enabled: true, limit: { context: 200000, output: 8192 }, variants: [{ id: "low", settings: { x: 1 } }, { id: "high" }], headers: { a: "b" } },
    { id: "m2", providerID: "anthropic", enabled: false, limit: { context: 0, output: -1 }, variants: [] },
    { id: "z", providerID: "hosting", name: "Z" },
    { id: "bad" },
    null,
  ],
};

describe("buildCatalog", () => {
  test("maps the contract shape and drops unknown/secret fields", () => {
    const c = buildCatalog(providers, models, { now: 5 });
    expect(c.version).toBe(1);
    expect(c.updatedAt).toBe(5);
    const a = c.providers.find((p) => p.id === "anthropic")!;
    expect(a).toEqual({
      id: "anthropic",
      name: "Anthropic",
      connected: true,
      models: [
        { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", context: 200000, output: 8192, enabled: true, variants: ["low", "high"] },
        { id: "m2", name: "m2", enabled: false },
      ],
    });
    const s = JSON.stringify(c);
    for (const w of ["secret", "baseURL", "u:p", "headers", "settings"]) expect(s).not.toContain(w);
  });
  test("unconnected providers and providers only seen in models", () => {
    const c = buildCatalog(providers, models);
    expect(c.providers.find((p) => p.id === "off")).toEqual({ id: "off", name: "Off", connected: false, models: [] });
    expect(c.providers.find((p) => p.id === "hosting")).toMatchObject({ name: "hosting", connected: true });
    expect(c.providers[c.providers.length - 1]!.connected).toBe(false);
  });
  test("accepts bare arrays, SDK wrapper, empty and garbage", () => {
    expect(buildCatalog([], []).providers).toEqual([]);
    expect(buildCatalog(undefined, "x").providers).toEqual([]);
    expect(buildCatalog({ data: providers }, { data: models }).providers.length).toBe(3);
    expect(buildCatalog(providers.data, models.data).providers.length).toBe(3);
  });
  test("dedupes and caps size keeping pinned models", () => {
    const many = Array.from({ length: MAX_MODELS + 50 }, (_, i) => ({ id: `m${i}`, providerID: "p" }));
    const c = buildCatalog([], many, { pinned: [`p/m${MAX_MODELS + 10}`] });
    const ids = c.providers[0]!.models.map((m) => m.id);
    expect(ids.length).toBe(MAX_MODELS);
    expect(ids).toContain(`m${MAX_MODELS + 10}`);
    expect(buildCatalog([], [many[0], many[0]]).providers[0]!.models.length).toBe(1);
  });
  test("pinned refs absent from the payload are not invented", () => {
    const c = buildCatalog(providers, models, { pinned: ["anthropic/nope", "ghost/x"] });
    expect(JSON.stringify(c)).not.toContain("nope");
    expect(c.providers.find((p) => p.id === "ghost")).toBeUndefined();
  });
  test("signature ignores updatedAt", () => {
    expect(catalogSig(buildCatalog(providers, models, { now: 1 }))).toBe(catalogSig(buildCatalog(providers, models, { now: 2 })));
  });
});

describe("CatalogWriter", () => {
  const src = (p: unknown, m: unknown) => ({ providers: async () => p, models: async () => m });
  test("writes atomically, skips unchanged, rewrites on change", async () => {
    const root = tmp();
    let t = 1;
    const w = new CatalogWriter(src(providers, models), () => [], () => {}, () => root, () => t++);
    expect(await w.refresh()).toBe("written");
    const first = JSON.parse(readFileSync(modelsPath(root), "utf-8"));
    expect(first.updatedAt).toBe(1);
    expect(existsSync(`${modelsPath(root)}.tmp`)).toBe(false);
    expect(await w.refresh()).toBe("unchanged");
    expect(JSON.parse(readFileSync(modelsPath(root), "utf-8")).updatedAt).toBe(1);
    const w2 = new CatalogWriter(src(providers, { data: [...models.data, { id: "new", providerID: "anthropic" }] }), () => [], () => {}, () => root, () => 99);
    expect(await w2.refresh()).toBe("written");
    expect(JSON.parse(readFileSync(modelsPath(root), "utf-8")).updatedAt).toBe(99);
  });
  test("a fresh writer does not rewrite an identical file on disk", async () => {
    const root = tmp();
    await new CatalogWriter(src(providers, models), () => [], () => {}, () => root, () => 1).refresh();
    const w = new CatalogWriter(src(providers, models), () => [], () => {}, () => root, () => 2);
    expect(await w.refresh()).toBe("unchanged");
    expect(JSON.parse(readFileSync(modelsPath(root), "utf-8")).updatedAt).toBe(1);
  });
  test("failure only logs, keeps the old file, and recovers", async () => {
    const root = tmp();
    const logs: string[] = [];
    let fail = false;
    const w = new CatalogWriter({ providers: async () => { if (fail) throw new Error("boom"); return providers; }, models: async () => models }, () => [], (m) => logs.push(m), () => root);
    expect(await w.refresh()).toBe("written");
    fail = true;
    expect(await w.refresh()).toBe("error");
    expect(logs[0]).toContain("boom");
    expect(JSON.parse(readFileSync(modelsPath(root), "utf-8")).version).toBe(1);
    fail = false;
    expect(await w.refresh()).toBe("unchanged");
  });
  test("start() is non-blocking and dispose() stops refreshes", async () => {
    const root = tmp();
    let calls = 0;
    const w = new CatalogWriter({ providers: async () => { calls++; return providers; }, models: async () => models }, () => [], () => {}, () => root);
    w.start(10);
    await new Promise((r) => setTimeout(r, 60));
    w.dispose();
    const n = calls;
    expect(n).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(n);
    expect(existsSync(modelsPath(root))).toBe(true);
  });
});

describe("decision models in the catalog", () => {
  const dec = { data: [{ id: "jev", providerID: "sysone", name: "Jev", type: "decision", enabled: true, headers: { a: "b" } }] };
  test("kind decision is set from the host type; chat rows omit it", () => {
    const c = buildCatalog(providers, [...models.data, ...dec.data], { now: 1 });
    const sys = c.providers.find((p) => p.id === "sysone")!;
    expect(sys.models[0]).toEqual({ id: "jev", name: "Jev", enabled: true, kind: "decision" });
    const anth = c.providers.find((p) => p.id === "anthropic")!;
    expect(anth.models.every((m) => !("kind" in m))).toBe(true);
    expect(JSON.stringify(c)).not.toContain("secret");
  });
  test("writer merges decisionModels(); a failing decision list does not fail the refresh", async () => {
    const root = tmp();
    const w = new CatalogWriter({ providers: async () => providers, models: async () => models, decisionModels: async () => dec }, () => [], () => {}, () => root, () => 1);
    expect(await w.refresh()).toBe("written");
    const file = JSON.parse(readFileSync(modelsPath(root), "utf-8"));
    expect(file.providers.find((p: any) => p.id === "sysone").models[0].kind).toBe("decision");
    const root2 = tmp();
    const w2 = new CatalogWriter({ providers: async () => providers, models: async () => models, decisionModels: async () => { throw new Error("no types"); } }, () => [], () => {}, () => root2, () => 1);
    expect(await w2.refresh()).toBe("written");
    expect(JSON.stringify(JSON.parse(readFileSync(modelsPath(root2), "utf-8")))).not.toContain("decision");
  });
});

describe("catalogSourceFromCtx http hardening", () => {
  test("rejects non-local BLACKHOLE_SERVER_URL before sending credentials", async () => {
    const { catalogSourceFromCtx } = await import("../src/catalog.ts");
    const src = catalogSourceFromCtx({}, { BLACKHOLE_SERVER_URL: "http://evil.example:4096", OPENCODE_SERVER_PASSWORD: "pw" }, []);
    await expect(src.providers()).rejects.toThrow(/local server/);
    await expect(catalogSourceFromCtx({}, { BLACKHOLE_SERVER_URL: "not a url" }, []).models()).rejects.toThrow(/valid URL/);
  });
  test("sends redirect:error and the password only to loopback", async () => {
    const { catalogSourceFromCtx } = await import("../src/catalog.ts");
    const real = globalThis.fetch;
    const seen: any[] = [];
    (globalThis as any).fetch = async (url: string, init: any) => (seen.push({ url, init }), new Response("[]"));
    try {
      for (const base of ["http://127.0.0.1:4096", "http://localhost:4096/", "http://[::1]:4096"]) {
        await catalogSourceFromCtx({}, { BLACKHOLE_SERVER_URL: base, OPENCODE_SERVER_PASSWORD: "pw" }, []).models();
      }
    } finally {
      (globalThis as any).fetch = real;
    }
    expect(seen).toHaveLength(3);
    for (const s of seen) {
      expect(s.init.redirect).toBe("error");
      expect(s.init.headers.authorization).toStartWith("Basic ");
    }
  });
});

describe("catalog is the union of chat + decision lists and of all locations (regression: hosting missing)", () => {
  const mkModels = (pid: string, n: number, type?: string) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, providerID: pid, name: `M${i}`, ...(type ? { type } : {}) }));
  const chat = { data: [...mkModels("anthropic", 20, "chat"), ...["combo-big-ultra", "combo-big", "combo-medium", "combo-small", "combo-small-ultra", "combo-small-re"].map((id) => ({ id, providerID: "hosting" }))] };
  const decision = { data: [{ id: "jev-1.13-free", providerID: "opencode", type: "decision" }] };
  const provs = { data: [{ id: "anthropic" }, { id: "hosting" }, { id: "opencode" }] };

  test("chat {anthropic 20, hosting 6} + decision {opencode jev} -> all three providers", async () => {
    const root = tmp();
    const w = new CatalogWriter({ providers: async () => provs, models: async () => chat, decisionModels: async () => decision }, () => [], () => {}, () => root, () => 1);
    expect(await w.refresh()).toBe("written");
    const file = JSON.parse(readFileSync(modelsPath(root), "utf-8"));
    const by = Object.fromEntries(file.providers.map((p: any) => [p.id, p.models]));
    expect(by.anthropic).toHaveLength(20);
    expect(by.hosting).toHaveLength(6);
    expect(by.opencode).toEqual([{ id: "jev-1.13-free", name: "jev-1.13-free", enabled: true, kind: "decision" }]);
    expect(by.hosting.every((m: any) => !("kind" in m))).toBe(true);
  });

  test("decision list can never replace or hide the chat list; chat failure keeps the old file", async () => {
    const root = tmp();
    const sameInBoth = { data: [{ id: "m0", providerID: "anthropic", type: "decision" }] };
    const c = buildCatalog(provs, [...chat.data, ...sameInBoth.data]);
    const m0 = c.providers.find((p) => p.id === "anthropic")!.models.find((m) => m.id === "m0")!;
    expect(c.providers.find((p) => p.id === "anthropic")!.models).toHaveLength(20);
    expect(m0.kind).toBe("decision"); // decision-typed row flags the single entry
    const chatOnly = buildCatalog(provs, [...chat.data, { id: "m1", providerID: "anthropic" }]);
    expect(chatOnly.providers.find((p) => p.id === "anthropic")!.models.find((m) => m.id === "m1")!.kind).toBeUndefined();
    let fail = false;
    const w = new CatalogWriter({ providers: async () => provs, models: async () => { if (fail) throw new Error("boom"); return chat; }, decisionModels: async () => decision }, () => [], () => {}, () => root, () => 1);
    expect(await w.refresh()).toBe("written");
    fail = true;
    expect(await w.refresh()).toBe("error");
    expect(JSON.parse(readFileSync(modelsPath(root), "utf-8")).providers).toHaveLength(3);
  });

  test("per-location sources are unioned: a location without hosting does not hide it", async () => {
    const mainLoc = { providers: async () => ({ data: [{ id: "anthropic" }, { id: "hosting" }] }), models: async () => chat, decisionModels: async () => ({ data: [] }) };
    const otherLoc = { providers: async () => ({ data: [{ id: "anthropic" }, { id: "opencode" }] }), models: async () => ({ data: mkModels("anthropic", 17, "chat") }), decisionModels: async () => decision };
    for (const order of [[otherLoc, mainLoc], [mainLoc, otherLoc]]) {
      const root = tmp();
      const w = new CatalogWriter(compositeSource(() => order), () => [], () => {}, () => root, () => 1);
      expect(await w.refresh()).toBe("written");
      const file = JSON.parse(readFileSync(modelsPath(root), "utf-8"));
      expect(file.providers.map((p: any) => p.id).sort()).toEqual(["anthropic", "hosting", "opencode"]);
      expect(file.providers.find((p: any) => p.id === "anthropic").models).toHaveLength(20);
      expect(file.providers.find((p: any) => p.id === "hosting").models).toHaveLength(6);
    }
    // one location failing does not fail the union; all failing does
    const bad = { providers: async () => { throw new Error("x"); }, models: async () => { throw new Error("x"); } };
    await expect(compositeSource(() => [bad]).models()).rejects.toThrow("x");
    expect(((await compositeSource(() => [bad, mainLoc]).models()) as any).data.length).toBe(26);
  });

  test("process registry: register/unregister", async () => {
    const src = { providers: async () => provs, models: async () => chat };
    const off = registerCatalogSource(src);
    expect(((await processCatalogSource().models()) as any).data.length).toBe(26);
    off();
    await expect(processCatalogSource().models()).rejects.toThrow();
  });
});

describe("catalogSourceFromCtx: HTTP view is primary, ctx is the fallback (regression: narrower ctx view hid hosting)", () => {
  test("uses the location-scoped HTTP routes and ignores a narrower ctx list", async () => {
    const { catalogSourceFromCtx } = await import("../src/catalog.ts");
    const seen: string[] = [];
    const full = { data: [{ id: "claude-mythos-5", providerID: "anthropic" }, { id: "combo-big", providerID: "hosting" }] };
    const ctx = {
      location: { directory: "/home/datht" },
      provider: { list: async () => ({ data: [{ id: "opencode" }] }) },
      model: { list: async () => ({ data: [{ id: "big-pickle", providerID: "opencode" }] }) },
    };
    const get = async (path: string) => (seen.push(path), path.startsWith("/api/provider") ? { data: [{ id: "anthropic" }, { id: "hosting" }] } : path.includes("types=decision") ? { data: [] } : full);
    const src = catalogSourceFromCtx(ctx, {}, [], get as any);
    const root = tmp();
    const w = new CatalogWriter(src, () => [], () => {}, () => root, () => 1);
    expect(await w.refresh()).toBe("written");
    const file = JSON.parse(readFileSync(modelsPath(root), "utf-8"));
    expect(file.providers.map((p: any) => p.id).sort()).toEqual(["anthropic", "hosting"]);
    expect(seen).toContain("/api/model?location[directory]=%2Fhome%2Fdatht");
    expect(seen).toContain("/api/model?types=decision&location[directory]=%2Fhome%2Fdatht");
    expect(seen.every((x) => !x.includes("secret"))).toBe(true);
  });
  test("falls back to ctx when HTTP fails, and rejects when neither is available", async () => {
    const { catalogSourceFromCtx } = await import("../src/catalog.ts");
    const down = async () => { throw new Error("no port"); };
    const ctx = { model: { list: async () => ({ data: [{ id: "m", providerID: "p" }] }) }, provider: { list: async () => ({ data: [{ id: "p" }] }) } };
    const src = catalogSourceFromCtx(ctx, {}, [], down as any);
    expect(((await src.models()) as any).data[0].id).toBe("m");
    await expect(catalogSourceFromCtx({}, {}, [], down as any).models()).rejects.toThrow("no port");
  });
  test("start() schedules warm-up refreshes that dispose() cancels", async () => {
    const root = tmp();
    let calls = 0;
    const w = new CatalogWriter({ providers: async () => { calls++; return providers; }, models: async () => models }, () => [], () => {}, () => root);
    w.start(1e6, [15, 30]);
    await new Promise((r) => setTimeout(r, 80));
    w.dispose();
    expect(calls).toBeGreaterThanOrEqual(1); // later refreshes are skipped as unchanged but still fetch
    const n = calls;
    expect(n).toBeGreaterThanOrEqual(3);
    const w2 = new CatalogWriter({ providers: async () => { calls++; return providers; }, models: async () => models }, () => [], () => {}, () => root);
    const before = calls;
    w2.start(1e6, [40]);
    w2.dispose();
    await new Promise((r) => setTimeout(r, 70));
    expect(calls - before).toBeLessThanOrEqual(1); // only the immediate refresh
  });
});
