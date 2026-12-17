# Blackhole for OpenChamber

An OpenChamber extension for the `oc-blackhole` observational-memory plugin:
a rail panel with a quick report, an expandable card in the chat's Work Status
panel, and a full page (sidebar -> Extension pages) with Memory, Activity and
Settings tabs. The extension never edits `ledger.json` / `state.json`. Its only
writes are the settings file `<root>/config.json` and small op files in
`<root>/inbox/` (memory curation), which the plugin applies.

## Install

1. Settings -> Extensions -> add the absolute path of this folder
   (`/home/datht/.config/openchamber/extensions-local/oc-blackhole-stats`).
2. Allow the extension's local service when prompted.

The built `panel/main.js` and `service/main.js` are committed; OpenChamber does
not compile extensions. After editing sources run `bun run build`.

## What it shows

- **Session**: observation count by priority, reflections, archived, token
  estimates (chars / 4), memory override (shown only when the session has one:
  on/off), last compaction, last freed tokens, whether memory is injected,
  observer/reflector/dropper cursors.
- **Auto compaction**: context use vs `compactThresholdPct` and the next idle
  compaction (`in 41m` / `due` / `off (reason)`; native mode: "handled by
  OpenCode"). The plugin publishes the snapshot as `autoCompaction` in
  `<sessionID>/state.json` (on turn start/end, compaction end/failure, idle
  fire); the panel only formats it. The idle countdown is computed from the
  absolute `idle.dueAt` against the browser clock on every render (poll every
  4s); the context numbers are as of `autoCompaction.at` (the last turn end /
  compaction event) and the row says `(as of Nm ago)` when older than a minute.
  Old plugin versions publish nothing: the row shows "unknown".
- **Observations / Reflections**: newest first (pinned observations first);
  the card and page show the last N (default 10, setting "Display -> Recent
  items shown"); "+N older" / "Show more" / "Show all" expand the list.
- **All-time**: sessions with ledgers and totals of observations, reflections,
  archived.
- **Cooldowns**: model cooldowns from `cooldowns.json` that are still in the
  future (stage, key, reason, remaining time).
- **Status card**: observation and reflection counts, memory on/off, last freed
  tokens. Click it to expand (inline, collapsed by default): state, why it last
  ran, reflections first, then observations (priority, age, source message
  count, linked reflections).
- **Page -> Memory**: session picker, priority / pinned / manual filters,
  search, an "Add observation" form, reflections, observations, archived;
  observation <-> reflection links via `sourceIds` (click a card to expand;
  "show linked" filters).
- **Curation** (page rows and the expanded status card, icons only on the
  card): Pin / Unpin, Edit (text + priority), Remove (inline confirm), Restore
  on archived rows, Add observation (1-2000 chars, priority, pin). Rows show
  `pinned`, `manual` and `removed by you` badges. A change shows "pending..."
  until the plugin applies it (the UI polls every ~1.5s, up to 15s, then says
  "plugin did not apply yet - is oc2-server running the new plugin?"). Ops the
  plugin rejects show with their error and a Dismiss button. Needs a plugin
  version that polls `<root>/inbox/`; older plugins simply never apply them.
- **Page -> Activity**: cursors, cooldowns with remaining time, `lastRuns` (with `triage: <engine> p=<probability>` when the plugin recorded it)
  ("why it ran"), models in use.
- **Page -> Settings**: grouped form (Memory, Triggers, Models, Dropper,
  Injection, Timing & limits) with description, default, effective value,
  "env locked" badge, Save, Reset to default, Reset all. Changes go to
  `config.json`; the plugin hot-reloads it within ~2s. Precedence in the
  plugin: env > config.json > plugin options > defaults. If the plugin has not
  written `effective-config.json` yet, the page shows a banner (restart
  oc2-server) and uses the built-in defaults table. The tab bar is always
  shown; if `/config` fails the tab shows the error with Retry. The Work
  Status card is information only (no Settings button or hint); Settings live in
  the Blackhole sidebar tab (bottom nav) or the page. The **Display** group (recent items shown, 3-200) is a UI-only
  preference stored with `host.storage` (instance scope, no capability), never
  in `config.json`.

## Model picker

Settings -> Models lists each stage's chain as ordered chips (first = tried
first, the rest are fallbacks). Default models are appended after every stage chain as a fallback; each stage shows a muted "Then falls back to: ..." line. "Add model" opens a searchable picker grouped by
provider (type to filter provider or model name, arrows / Enter / Esc, context
size and variants shown, connected providers only unless "Show unconnected
providers" is on, models already in use highlighted). Ids that are not in the
catalog can be typed as `provider/model` (custom entry; they only get a
warning). The catalog is `models.json` in the Blackhole folder, published by the
plugin and served by the extension service at `GET /models`. Until it exists
the picker shows "Model list not published yet; restart oc2-server to load the
new plugin version, or type a model manually" and still accepts typed ids.

The triage decision chain (Settings -> Models -> "Decision models (triage)", right after the triage chat chain, with the threshold slider/number, a "Triage engine: ..." status line and an "Enable model triage" button when Smart triggers is not "model") uses the same picker restricted to models the plugin marks `kind: "decision"`; chat pickers hide them. Configure the decision provider in opencode.jsonc first (external `/systemone` providers work) and type unlisted ones as `provider/model`.

## Compaction

Settings -> Triggers has "Compaction owner" (`native` | `blackhole`) and "Compact at (%)". In `blackhole` mode OpenCode's own auto compaction must be off: add `"compaction": { "auto": false, ... }` to opencode.jsonc yourself and restart oc2-server; until then Settings shows a warning and Blackhole does not trigger compaction. The sidebar shows a "last compaction" chip (time and freed tokens, or the last failure). Keep "Idle compact" below OpenCode's `experimental.location_idle_timeout` (default 60 min).

## What it reads

The local service reads files directly (no OpenCode API) under the blackhole
root: `$OPENCHAMBER_BLACKHOLE_HOME`, else `$BLACKHOLE_HOME`, else
`${XDG_DATA_HOME:-~/.local/share}/opencode/blackhole`:

- `<sessionID>/ledger.json`
- `<sessionID>/state.json`
- `cooldowns.json`
- `config.json` (read and written), `effective-config.json` (plugin-written, read)
- `inbox/*.json` (op files: written by the service, applied and deleted by the
  plugin) and `inbox/failed/*.json` (read, and deleted on Dismiss)

All JSON is treated as untrusted; malformed files are skipped. Parsed files are
cached by mtime and size.

## Limits

- Never writes `state.json` or `ledger.json`. Writes: `config.json` and inbox op
  files, both validated in the service and atomic (temp file + rename; `.tmp`
  files are ignored by readers). `POST /memory/ops` takes at most 20 ops / 64KB;
  `sessionId` must match `ses_[A-Za-z0-9]+`, text 1-2000 chars. Unknown keys are rejected (400);
  env-locked keys cannot be set (409). No `capabilities` in the manifest.
- A status card cannot open the page (SDK `openSurface` is for panel surfaces);
  open it from the sidebar's Extension pages menu.
- The host passes the service a small environment; a custom `XDG_DATA_HOME` or
  `BLACKHOLE_HOME` may not reach it. Set `OPENCHAMBER_BLACKHOLE_HOME` if the
  folder is not found.
- Token figures are estimates, not provider-measured.
- The panel polls every 4 seconds while visible.

## Development

```bash
bun install
bun run typecheck
bun run test
bun run build
bun run smoke
```
