# Cartograph

A design is a model, not a picture. Cartograph keeps software designs as typed models in Git:
elements, edges and groups, validated by add-on schemas, checked by add-on rules, changed only
through recorded operations. Senior developers review the design in a PR. Claude reads and edits
the same model through MCP tools. Pictures are renders of the model, never the source.

A domain-free core carries five add-ons in this repo: Kafka, MongoDB, CQRS and agents as domains, and the reliability
lens, a cross-cutting add-on that reads every domain through its adapter and grades each flow
against the Well-Architected reliability pillar ([docs/reliability-lens.md](docs/reliability-lens.md)).
CQRS is the logical layer and meets Kafka topics and Mongo collections through bridge edges that
the workspace's cartograph.json wires, so no add-on names another ([docs/cqrs-and-mongo.md](docs/cqrs-and-mongo.md)).
The agents add-on designs AI agent systems with NeMo Agent Toolkit concepts: ReAct, ReWOO,
reasoning and router agents, MCP and A2A, memory, evaluation and tracing ([docs/agent-design.md](docs/agent-design.md)).

Two more add-ons live in [cartograph-addons](https://github.com/zakariahere/cartograph-addons). They draw
agents in a framework's own words and write the code skeleton a design stands for:

- [Google ADK](https://github.com/zakariahere/cartograph-addons/blob/main/docs/adk.md): apps, LLM agents,
  workflow graphs, toolsets, sessions and state; `adk_python`.
- [LangChain, LangGraph, Deep Agents and LangSmith](https://github.com/zakariahere/cartograph-addons/blob/main/docs/langchain.md):
  agents, StateGraphs, subagents, backends, middleware, persistence, deployments and evaluators;
  `langchain_python`.

![The rebooking desk in the live view: the triage agent is selected, and the agents add-on reports that it is a Kafka consumer that can run past its session timeout and repeat an irreversible voucher](docs/images/router-is-a-consumer.png)

<sub>The rebooking desk from [Your agent is a Kafka consumer](https://blog.zakaria.lu/your-agent-is-a-kafka-consumer). The triage agent is a router woken by a Kafka event, so the agents add-on asks the questions you would ask of any consumer: what happens on redelivery, and what if it runs past the session timeout.</sub>

## How it fits together

![One Node process: Claude Code, the live view and Claude in the room talk to a domain-free core; the Kafka, MongoDB, CQRS and agents add-ons plug into it, loaded by name from cartograph.json; the reliability lens reads every domain through an adapter; designs are saved to Git as text and reviewed in PRs](docs/images/how-it-fits.svg)

- **One process, add-ons as packages.** Not one MCP server per add-on: each would be another
  process to run and another tool list for Claude to wade through. The server loads the add-ons a
  workspace names and imports none of them itself.
- **Add-ons turned on per workspace.** Only the ones in `cartograph.json` expose kinds, rules and
  tools, so Claude's context stays small and its tool choice stays sharp.
- **Tools give ability, skills give judgment.** Each add-on comes with a Claude Code skill that
  says when to reach for each kind, rule and tool.
- **Reading is cheap.** Claude starts from an outline of ids and names, asks for one element in
  full or a structural query when it needs detail, and reads a diff instead of the whole model.
- **Designs are text in Git.** One canonical line per element, so a design change is reviewed in
  the same PR as the code it describes.

## The live view

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/map-dark.png">
  <img alt="The whole rebooking-agents model in the live view: flight ops on event sourcing, a content-based router agent, specialist agents, the booking domain on CQRS, the AI platform and the Kafka channels" src="docs/images/map-light.png" width="720">
</picture>

The process that serves Claude also serves a web view of the model, at http://127.0.0.1:7420/.
Ask Claude to change the design and the page follows a second later: changed boxes flash, the
findings update, and the Activity tab shows the op lines with who made them. When Claude calls
`model_highlight`, the boxes it talks about pulse and the view zooms to them.

- **No coordinates in the model.** ELK lays it out from the data flow, groups as containers,
  left to right or top to bottom, whichever fits your screen (or pick one). Nobody drags boxes.
- **Browse by group.** Pick a group to see it with its direct neighbours faded in around it.
- **Inspect.** Click a box for its kind, props (schema defaults marked), connections and findings
  with the fix. Click an arrow for the edge.

  ![Passenger care, a ReAct agent, selected: only what it touches stays lit, and the reliability lens lists the calls with no circuit breaker and the retry that is not idempotent](docs/images/react-agent-close-up.png)
- **Model by hand, in kinds.** Drag a kind from the Add palette (each add-on offers its own, with sane
  starter props) onto a group, drag from a box's right edge to another box to connect them (only the
  edge kinds the add-ons allow are offered), Del to delete, Ctrl+Z / Ctrl+Shift+Z for your own edits.
  Rename and change values in the inspector. Every change is an op under your name, checked like
  Claude's, so the rules and the lens re-run as you go. A `git pull` or a hand edit of the `.cg.jsonl`
  shows up too, as `external`.
- **Start a new model.** The + beside the model's name asks for a name and opens an empty model, saved as
  a file of its own. With more than one, the name in the header switches between them.
- **Overlays.** With the reliability lens on, every route carries badges for what protects it
  (timeout, retry and backoff, idempotency, lag alarm) and what is missing. The Reliability tab
  grades each flow, worst first; click one to light it up on the map.
- **A room, not a page.** Everyone who opens the view sees everyone's cursor and selection, a laser
  (L), and can follow someone's view by clicking their face. Comments pin to elements and are kept
  in Git next to the model, never in it. Claude is in the room too: its cursor goes to what its
  tools touch, and its edits replay under it. See [docs/live-collaboration.md](docs/live-collaboration.md).
- **Ask Claude from the page (C).** A prompt bar runs Claude in the serving process, with the same
  tools. New boxes are drawn as sketches while the tool call streams in and turn solid when the
  write is accepted. The key stays in the server and only the host can ask. See
  [docs/claude-in-the-room.md](docs/claude-in-the-room.md).
- **Loopback only by default.** It listens on 127.0.0.1 and answers only to loopback Host headers.
  `--lan` lets people on your network in through a join link.

`npm run view` serves the view without the MCP side and opens it. When Claude Code then starts its
own Cartograph on the same folder, that process joins the room instead of opening a second view.
`npm run demo` plays a short Claude session in the room (it reads, points, comments, fixes a
finding, answers its thread, then puts everything back).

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

The server uses the folder Claude Code starts it in as the workspace. It also serves the live
view on port 7420 (or a free port when that one is taken; `view_url` gives the link). Pass
`--ui-port <n>` to pick the port, or `--no-ui` to turn the view off. Pass `--root <folder>` after
the script path to point it elsewhere. Writes are recorded with the author `claude`; set
`CARTOGRAPH_AUTHOR` to change it. A connector added in claude.ai does not show up in Claude Code,
so each developer runs this line once.

## Workspace config

`cartograph.json` at the workspace root lists the enabled add-ons, each with its options. Only these
expose kinds, rules and tools, which keeps Claude's context small. The server loads each one from its
package by name (`@cartograph/addon-<id>`) and knows none of them; where add-ons meet (CQRS events on
Kafka topics, an agent's tool landing as a command) is the options here, reviewed with the model
([docs/add-on-packages.md](docs/add-on-packages.md)).

```json
{
  "models": "docs/architecture",
  "opLog": ".cartograph",
  "addons": {
    "kafka": {},
    "mongo": {},
    "cqrs": { "channels": ["kafka.topic"], "stores": ["mongo.collection"] },
    "agents": { "effects": ["cqrs.command", "kafka.topic"], "reads": ["cqrs.query", "cqrs.projection"], "triggers": ["cqrs.event", "kafka.topic"] },
    "reliability": {}
  }
}
```

`"addons": ["kafka", "reliability"]` still works, for add-ons with no options.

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
| `model_highlight(ids)` | Points at elements in the open live view. Live only, never saved. |
| `view_url(model?, focus?)` | Link to the live view, optionally zoomed on some ids. |
| `comment_list(on?, all?)`, `comment_add(text, on? \| replyTo?)`, `comment_resolve(thread)` | The design discussion people pin to elements in the view. Kept in Git beside the model, never inside it. |
| `kafka_check_ordering(topic)` | Kafka only. A per-key ordering verdict, from producers to consumers, in one call. |
| `cqrs_trace(command)` | CQRS only. One command end to end: decision, events, read models, sagas, where it turns eventual, problems on the path. |
| `mongo_plan(collection)` | MongoDB only. The index each access pattern gets (ESR), in-memory sorts, idle indexes, document size. |
| `agents_budget(agent?)` | Agents only. The worst case of one request (LLM, tool and memory calls, latency) from the pattern, caps and timeouts, against the agent's budget. |
| `reliability_score(flow?)` | Reliability lens only. Grades each flow against the reliability practices, worst first. |

Every answer uses a compact line format: `<id> <kind> ["name"] key=value ...`. Output sizes,
startup time and memory are in [docs/measurements.md](docs/measurements.md).

## Layout

| Package | Holds |
| --- | --- |
| `packages/core` | Model, ops, op log, JSONL codec, workspace, `AddOn` contract, registry, views, and the loader of add-on packages. Depends only on zod. |
| `packages/mcp` | The eight generic tools and the adapter to the MCP SDK. |
| `packages/render-excalidraw` | The generic Excalidraw writer, driven by add-on render hints. |
| `packages/addon-kafka` | Kafka kinds, edges, seven rules, `kafka_check_ordering`, and Kafka's adapter for the reliability lens. |
| `packages/addon-cqrs` | CQRS kinds in event-storming colours, the `published_on` and `stored_in` bridges, ten rules, `cqrs_trace`, and its lens adapter. |
| `packages/addon-mongo` | MongoDB kinds, embed vs reference, an ESR planner, eight rules, `mongo_plan`, and its lens adapter. |
| `packages/addon-agents` | Agent-system kinds (agents by pattern, models, tools, MCP servers, A2A agents, memory, auth, evals, tracing), eighteen rules (MCP 2026-07-28 included), `agents_budget`, and its lens adapter with NAT's defaults. |
| `packages/addon-reliability` | The reliability lens: its port (roles and facts), ten checks, derived flows, scores, badges and `reliability_score`. Names no domain. |
| `packages/web` | The live view: HTTP API, the room (presence over server-sent events, comments, page ops), file watch, and the React Flow app in `app/`. |
| `packages/claude` | Claude in the room: the agent loop on the Messages API behind the web package's `AssistantPort`, over the same tool specs as MCP. |
| `packages/server` | Entry point (MCP over stdio plus the live view). Loads the add-ons cartograph.json names, by package; imports none. |
| `plugins/cartograph` | Claude Code plugin skeleton: MCP config plus one skill per add-on. |

Writing an add-on means one `AddOn` value, exported from a package as `cartograph` with the contract it was built for (see [docs/add-on-packages.md](docs/add-on-packages.md)). It holds element and edge types with zod schemas, pure
`rules: (model) => Finding[]`, optional tools and render hints. A cross-cutting add-on adds a
`facet` (its `<id>:<key>` props on other add-ons' kinds) and an `overlay` (badges and scorecards). Importer and exporter hooks are in
the contract but empty in phase 1. [docs/core-temptations.md](docs/core-temptations.md) lists where
the core was tempted to learn Kafka, and what it does instead.

## Scripts

- `npm run view` serves the live view of this workspace and opens it in your browser.
- `npm run demo` drives Cartograph over stdio like Claude does: it joins the running view's room, so you can watch it read, point, comment and edit.
- `npm run demo:claude` shows the prompt bar without an API key, against a scripted stand-in for the API, on a throwaway copy of the shop example.
- `npm run dev` rebuilds the server and the app on every save.
- `node scripts/example.mjs` rebuilds the example model over stdio, through the same tools Claude uses, then validates and draws it.
- `node scripts/insurance.mjs` rebuilds the embedded-insurance example (CQRS on Kafka and MongoDB) the same way, then validates, traces and scores it.
- `node scripts/agents.mjs` rebuilds the claims-desk agents example (a NAT router over ReAct, ReWOO and reasoning agents), then validates, prices and scores it.
- `node scripts/measure.mjs` rewrites `docs/measurements.md`.

## Not yet

Still out of scope: the MCP App UI, rooms across machines without a shared LAN (a relay), and the
importers: reading resilience settings from code (Resilience4j, Play WS), handlers and sagas from an
application, or collections and indexes from a live database.
