# oc-blackhole

Memory plugin suite for OpenCode with an OpenChamber management UI.

| Package | Host | Role |
|---|---|---|
| `packages/opencode-blackhole` | OpenCode plugin | Writes memory and ledger, injects context |
| `packages/opencode-blackhole-recall` | OpenCode plugin | Recall and drill-down over the ledger |
| `packages/openchamber-blackhole-stats` | OpenChamber extension | Panel, settings, curation, stats |

The packages share only an on-disk data format (ledger and memory files). Change the format in one commit across packages.

Local install: symlink each package into `~/.config/opencode/plugins/` (as `oc-blackhole`, `oc-blackhole-recall`) and `~/.config/openchamber/extensions-local/` (as `oc-blackhole-stats`).
