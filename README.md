# Cartograph

A design is a model, not a picture. Cartograph keeps software designs as typed models in Git:
elements, edges and groups, validated by add-on schemas, checked by add-on rules, changed only
through recorded operations. Senior developers review the design in a PR. Claude reads and edits
the same model through MCP tools. Pictures are renders of the model, never the source.

Phase 1 is a domain-free core plus the Kafka add-on, which proves the core needs no Kafka concept.

![The example model, exported to Excalidraw](docs/architecture/shop.png)

## Build

Requires Node 24.

```powershell
npm install; npm run build; npm test
```

`npm run build` bundles the server into one file, `dist/cartograph.mjs`, which Claude Code starts with plain `node`.

## Use it from Claude Code

Run this from the root of the project whose design you want to model. It needs a `cartograph.json`
(see below), and models go in `docs/architecture/`.

```powershell
claude mcp add cartograph -- node --max-old-space-size=96 "C:\workspace\playground\cartograph\dist\cartograph.mjs"
```

The server uses the folder Claude Code starts it in as the workspace. Pass `--root <folder>` after
the script path to point it elsewhere. Writes are recorded with the author `claude`; set
`CARTOGRAPH_AUTHOR` to change it. A connector added in claude.ai does not show up in Claude Code,
so each developer runs this line once.

## Workspace config

`cartograph.json` at the workspace root lists the enabled add-ons. Only these expose kinds, rules
and tools, which keeps Claude's context small.

```json
{ "models": "docs/architecture", "opLog": ".cartograph", "addons": ["kafka"] }
```

- **Models** (`docs/architecture/<name>.cg.jsonl`) are committed. They use canonical JSONL: one line
  per group, element or edge, sorted by id, with keys in a fixed order. There is no version or
  timestamp in the file, so a one-property change is a one-line diff, and parallel PRs that touch
  different elements merge cleanly.
- **Op logs** (`.cartograph/<name>.ops.jsonl`) are local and gitignored. Every change is an op with
  `seq`, `opId`, `txId`, `baseVersion`, `author` and `at`. The model version is the last `seq`.
  When the snapshot changes outside Cartograph (a `git pull`, a hand edit), the difference is
  appended as ops by `external`, so replaying the log always rebuilds the snapshot.

## Tools

| Tool | What it does |
| --- | --- |
| `model_outline(scope?)` | Ids, kinds and names, grouped. Start here. |
| `model_get(id, depth)` | One element in full, plus its neighbours. `~` marks a schema default. |
| `model_query(kind?, group?, where?, edge?, from?, to?)` | Structural queries, e.g. who consumes `orders`. |
| `model_diff(sinceVersion)` | What changed, per transaction, with old -> new values. |
| `model_upsert(items)`, `model_link(items)`, `model_remove(ids)` | One transaction each. Schema-checked, all or nothing, with an optional `baseVersion` to catch concurrent edits. The answer includes any findings on what changed. |
| `model_validate(scope?)` | Findings from the enabled add-ons' rules. |
| `export_excalidraw(scope?, path?)` | Writes an `.excalidraw` file: boxes, labelled arrows in data-flow order, findings as red and amber notes. |
| `kafka_check_ordering(topic)` | Kafka only. A per-key ordering verdict, from producers to consumers, in one call. |

Every answer uses a compact line format: `<id> <kind> ["name"] key=value ...`. Output sizes,
startup time and memory are in [docs/measurements.md](docs/measurements.md).

## Layout

| Package | Holds |
| --- | --- |
| `packages/core` | Model, ops, op log, JSONL codec, workspace, `AddOn` contract, registry, views. Depends only on zod. |
| `packages/mcp` | The eight generic tools and the adapter to the MCP SDK. |
| `packages/render-excalidraw` | The generic Excalidraw writer, driven by add-on render hints. |
| `packages/addon-kafka` | Kafka kinds, edges, seven rules and `kafka_check_ordering`. |
| `packages/server` | Stdio entry point and the list of built-in add-ons. |
| `plugins/cartograph` | Claude Code plugin skeleton: MCP config plus one skill per add-on (stub). |

Writing an add-on means one `AddOn` value. It holds element and edge types with zod schemas, pure
`rules: (model) => Finding[]`, optional tools and render hints. Importer and exporter hooks are in
the contract but empty in phase 1. [docs/core-temptations.md](docs/core-temptations.md) lists where
the core was tempted to learn Kafka, and what it does instead.

## Scripts

- `npm run view` starts Cartograph and opens a local Excalidraw viewer of the `shop` model at http://127.0.0.1:8765/. Every reload asks the server for a fresh export, so changes made through the tools show up. Pass another model name with `npm run view -- <model>`.
- `node scripts/example.mjs` rebuilds the example model over stdio, through the same tools Claude uses, then validates and draws it.
- `node scripts/measure.mjs` rewrites `docs/measurements.md`.

## Not in phase 1

These are out of scope: the web app (React Flow, served by this same process), live sync, presence,
the MCP App UI, CQRS, MongoDB and the reliability lens. The hooks are in place. Presence goes through
a `LiveChannel` (no-op today), and `Workspace.highlight(ids)` publishes there. Ops are element-scoped
and server-ordered, ready for WebSocket sync.
