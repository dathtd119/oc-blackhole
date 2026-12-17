# AGENTS.md - Blackhole for OpenChamber

OpenChamber extension for the `oc-blackhole` memory plugin
(`~/.config/opencode/plugins/oc-blackhole/`, docs `~/.config/opencode/docs/BLACKHOLE.md`).
Modeled on `royalcat/openchamber-dcp-rc-stats`. Do not modify the plugin from here.
Never edits memory data (`ledger.json` / `state.json`). It writes only `<root>/config.json` (settings) and op files in `<root>/inbox/` (curation; the plugin applies and deletes them) - plus deletes dismissed files in `<root>/inbox/failed/`.

## Commands

```bash
bun install
bun run typecheck   # tsc --noEmit
bun run test        # node:test through tsx, tests/*.test.ts
bun run build       # panel/main.js (IIFE) + service/main.js (Node ESM)
bun run smoke       # runs the built service against a temp dir (incl. config round trip)
```

`panel/main.js` and `service/main.js` are **committed build artifacts**;
OpenChamber never compiles extensions. Rebuild after every source change.

## Layout

- `panel/main.ts` - entry for three surfaces (`ctx.surface` = `panel` | `status` | `page`); polls via `host.serviceRequest` every 4s (1.5s while curation ops are pending). `/config` is fetched independently of `/stats` so a config failure never hides Settings.
  - `panel`: rail quick report. `status`: Work Status card (information only: no Settings button/hint; do not add one back), click expands inline (frame height follows content via `setHeight`, host clamps to 320 and scrolls), compact curation icons. `page`: tabs.
- `panel/curation.ts` - optimistic pending state, ack tracking via `stats.pendingOps`, failed-op banners/Dismiss. Skips poll re-renders while an edit form has focus.
- `panel/page.ts` - full page: always-rendered tab bar; Memory (session picker, priority/pinned/manual filters, search, Add form, reflection<->observation links, Show more/all), Activity (cursors, cooldowns, lastRuns, models), Settings.
- `panel/settings.ts` - grouped config form (per-field Save / Reset to default, Reset all, env-lock badge) plus the UI-only "Display" group (`recentLimit`, `host.storage`, not config.json).
- `panel/memory-view.ts`, `panel/util.ts` - shared card renderers (incl. curation buttons) and formatters (`limitRow`).
- `service/main.ts` - loopback HTTP service; bearer token on every request incl. `/health`.
- `service/stats.ts` - aggregation of `ledger.json`, `state.json` (incl. additive `lastRuns`), `cooldowns.json`. Treat JSON as untrusted: validate, skip malformed, never throw.
- `service/config-schema.ts` - pure field table, `BUILTIN_DEFAULTS` (FALLBACK copy of the plugin contract), `validateField`. Shared by service and panel.
- `service/memory-ops.ts` - op validation, `Inbox` (atomic op files, pending/failed counts, safe dismiss).
- `service/models.ts` - `/models` reader (`readModelsCatalog`, `parseModelsCatalog`): untrusted JSON, size/entry caps, never throws.
- `panel/chain.ts` (pure chain add/move/remove/reorder + catalog filter, unit-tested), `panel/model-picker.ts` (searchable inline picker: grouped by provider, type-to-filter, Up/Down/Home/End/Enter/Esc, connected providers only by default, custom provider/model entry, current effective models highlighted), `panel/icons.ts` (inline SVG, OpenSpec style).
- `service/config.ts` - `ConfigStore`: reads `config.json` + plugin's `effective-config.json`; validated atomic writes.
- `scripts/smoke.mjs` - auth, health, stats, config round trip, memory ops inbox, dismiss; asserts ledger/state are never modified.

## Service routes

| Route | Notes |
| --- | --- |
| `GET /health` | `{ok:true}` |
| `GET /stats?session=ID[&detail=1]` | backward compatible; always adds `pendingOps` and `failedOps` (inbox state of the session; also on `session`) and per observation `pinned`, `source` ("auto"\|"manual"), archived `removedBy`/`removedAt` (absent in old plugin versions -> false/"auto"/none); `detail=1` adds `session.items` (newest 200 observations / reflections / archived with `sourceSeqs` / `sourceIds`), always adds `lastRuns` and `allTime.sessionList` (50 newest) |
| `GET /models` | `{available, updatedAt, providers:[{id,name,connected,models:[{id,name,context?,output?,enabled?,variants?}]}], reason?}` from `<root>/models.json` (published by the plugin, contract `{"version":1,"updatedAt":ms,"providers":[...]}`). Path is derived from the root, never from the client. Missing/malformed/over 4 MB -> `available:false` with a `reason`; entries are sanitized (caps: 300 providers, 3000 models each). |
| `GET /config` | `{defaults, file, effective, envOverrides, pluginReported, pluginUpdatedAt, fileError}` |
| `POST /config` | `{set:{key:value}, unset:[key]}`; all-or-nothing; 400 unknown key/invalid value, 409 env-locked key (set only) or malformed config.json, 413 body > 64KB |
| `POST /config/reset` | `{keys?:[...]}`, no keys = all user-set keys |
| `POST /memory/ops` | `{sessionId, ops:[{op:"pin"\|"unpin"\|"remove"\|"restore"\|"add"\|"edit", targetId?, text?, priority?, pinned?}]}`; max 20 ops / 64KB; `sessionId` `^ses_[A-Za-z0-9]+$`, text 1-2000, priority high\|medium\|low; writes one `inbox/<ms>-<seq>-<uuid>.json` per op (`.tmp` + rename); returns `{ok, ids}` |
| `POST /memory/ops/dismiss` | `{file}` - deletes that file from `inbox/failed/` only; plain file name, no separators (400 otherwise) |

## Rules

- Never write `state.json` or `ledger.json`; writes are `<root>/config.json` (temp file + rename, unknown keys preserved, `version:1`) and inbox op files (`.tmp` + rename). The plugin owns applying/deleting ops and creating `inbox/failed`.
- `recentLimit` (3-200, default 10) is a UI-only preference in `host.storage` (instance scope); it is NOT in `config.json` and has no env-lock/plugin-default logic.
- Validate in the service; the panel's validation is feedback only.
- Do not add `capabilities: ["service"]` to the manifest - the host rejects it (`contributes.service` already grants it). SDK stays pinned at 2.5.3.
- Plugin precedence: env > config.json > plugin options > defaults. Without `effective-config.json` (`pluginReported:false`) env overrides are unknown and defaults are the built-in fallback table; keep it in sync with the plugin contract.
- Root: `$OPENCHAMBER_BLACKHOLE_HOME` -> `$BLACKHOLE_HOME` -> `${XDG_DATA_HOME:-~/.local/share}/opencode/blackhole`.
- Session ids are validated (`[A-Za-z0-9_-]{1,128}`) before touching the filesystem.
- SDK limits: a status card cannot open the full page (`openSurface` only opens panel surfaces; pages open from the sidebar's Extension pages menu).

## Compaction owner

- `compactionMode` / `compactThresholdPct` are plain schema fields (Triggers group). The extension NEVER writes opencode.jsonc: `ConfigPayload.compactionConflict` (from the plugin's effective-config.json) only drives a warning banner in Settings telling the user to set `"compaction": { "auto": false, ... }` and restart oc2-server.
- `session.autoCompaction` (`AutoCompaction`|null, additive `state.json` field written by the plugin's `publishAutoCompaction`; null for old plugins/malformed) carries `{at, mode, thresholdPct, owned, idle:{dueAt|null, off|null}, context:{measured,limit}|null}`. Never re-derive the trigger logic in the panel: `panel/util.ts` (`idleCountdown`, `contextLine`, `autoCompactionRows`, `autoCompactionBrief`) only formats it; the countdown uses `dueAt` against `Date.now()`. The memory override is shown only when set (`session.memory !== null`); there is no "default" row/badge/chip.
- `session.lastCompactionFailure` ({at,error}|null) comes from state.json; the status card and page chip show it when newer than `lastCompactionAt`. On a failed poll the panel keeps the last good payload and shows the real error text plus the queried session id.
- The `idleCompactMinutes` description must keep the `experimental.location_idle_timeout` warning.

## Model chains (Settings -> Models)

- Chain fields (`models`, `observerModels`, `reflectorModels`, `dropperModels`, `smartTriageModels`, `strongModels`) are ordered chip lists: first = tried first, the rest are fallbacks. Add via the picker, reorder with up/down icon buttons or drag, remove with the close icon. Env-locked fields are read-only chips.
- Default models (`models`) are the fallback after every chat stage list (plugin merge: own list + defaults not already present). `observerModels`/`reflectorModels`/`dropperModels`/`smartTriageModels` rows show a muted "Then falls back to: ..." line from `fallbackTail` (chain.ts, pure, mirrors the plugin's `mergeModelChain`; `mergedChain` gives the full order); it follows the live `models` draft and hides when nothing is appended. Decision and strong chains are not merged.
- `smartTriageDecisionModels` is a chain with `modelKind:"decision"`: its picker lists only catalog models with `kind:"decision"` (custom typed entry for unlisted/external ones); every other chain picker hides decision models (`filterCatalog(..., kind)`). Keep `kind` in sync with the plugin's `models.json`. The field and `smartTriageDecisionThreshold` live in the Models group (right after smartTriageModels, group open by default), not Triggers: single source of truth. `renderTriage` (settings.ts) shows `Triage engine: ...` from `triageStatus` (chain.ts: smartTriggers + decision chain) and, when smartTriggers is not "model", a warning with "Enable model triage" (saves smartTriggers=model; hidden when env-locked). The decision row shows a hint when the catalog has no decision models. `lastRuns[].engine` / `.probability` (observer only) render as `triage: <engine> p=<n>` in run cards and the Activity cursors.
- Validation stays `provider/model` (service `validateField`). Ids missing from the catalog are kept and only get a warning icon; when `/models` is unavailable (old service, not published yet) the picker shows a banner and still accepts a typed `provider/model`.
- The panel never rejects on `/models` failure: `loadModels` turns any error into `available:false`. Cached 30 s; the picker has a reload button.
- Live note: a service started before `GET /models` existed answers 404 -> treated as unavailable; restart the service (oc2.target, user confirmation) to expose it.
