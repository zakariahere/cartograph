# Agent design

An add-on for designing AI agent systems: which agents exist, by which pattern, what they think
with, what they can touch, what they remember, who they trust, and how anyone would know they
work. Most agent "designs" today are a box called "Agent" with six arrows on a whiteboard. That
box hides the decisions that sink agents in production: how many steps the loop may take, whose
memory it reads, which tool can move money, which remote agent answers to whom. Here those
decisions are props, and rules read them.

The concepts follow NVIDIA's NeMo Agent Toolkit (NAT): its agent types, its function groups for
MCP and A2A, its memory, auth, evaluation and tracing components. The vocabulary is vendor-neutral
on purpose: ReAct and ReWOO are papers, MCP and A2A are open protocols, and NAT is one runtime
among several. That is also a practical choice. NVIDIA deprecated NAT in October 2026, with end of
life at the end of 2026; NeMo Fabric (an execution layer for agent harnesses) and NeMo Platform's
agent spec take over, and NAT workflow configs remain supported there. A design should outlive its
runtime. `runtime: nat` on an agent brings NAT's defaults in; everything else stays the same.

## Kinds (`packages/addon-agents`, id `agents`)

| Kind | Is | Key props |
| --- | --- | --- |
| `agent` | an agent, named by its pattern | `pattern`, `runtime`, `max-tool-calls`, `tool-retries`, `approval`, `users`, `latency-budget` |
| `llm` | a model endpoint | `provider`, `hosting`, `thinking`, `timeout`, `retries`, `backoff`, `fallback` |
| `tool` | a function an agent can call | `effect` (required: read/write/irreversible), `idempotent`, `timeout` |
| `mcp_server` | an MCP server: a group of tools | `transport`, `url`, `call-timeout`, `tool-count`, `effect` |
| `remote_agent` | an agent reached over A2A | `url`, `task-timeout`, `owner`, `effect` |
| `memory` | long-term memory | `scope` user/session/agent/global, `pii`, `retention`, `timeout` |
| `retriever` | RAG over a store | `store`, `embedder`, `top-k`, `timeout` |
| `auth` | how a call proves who it is | `type`, `pkce`, `per-user` |
| `evaluator` | an offline evaluation | `method` trajectory/rag/llm-judge, `dataset` |
| `tracer` | where traces go | `exporter` |

Edges: `uses_llm` (with `role` planner/solver/router/judge), `uses_tool` (tools, MCP servers, A2A
agents, retrievers, inner agents; `order` for sequential steps), `remembers` (`mode`), `routes_to`
(a router's branches), `auth_via`, `evaluates`, `traced_by`.

### MCP revisions, and the stateless one

People call it MCP 2.0; the spec calls it `2026-07-28`, because MCP revisions are dated. It is a
different protocol shape: no `initialize` handshake and no sessions (`Mcp-Session-Id` is gone), so
any instance behind a plain load balancer can answer any request. Server-initiated requests are
replaced by multi round-trip requests (`input_required`, retried with the answers), tasks moved to
an extension (`tasks/get`, `tasks/update`, `tasks/cancel`), stream resumability is gone, and
Roots, Sampling and Logging are deprecated. A server may serve several revisions; clients find
them with `server/discover`.

So an MCP server says `spec` (the revisions it serves, comma-separated), `instances`, `sticky`,
`tasks`, `confirms` (it asks the user before a write, which counts as the approval for an
irreversible tool) and `sampling`. An agent says `mcp-spec`, the revision its client speaks.

### The patterns, and why the choice matters

| Pattern | How it runs | LLM calls per request |
| --- | --- | --- |
| `react` | think, act, observe, repeat until done | up to cap + 1, each re-reading the growing scratchpad |
| `tool-calling`, `responses` | native function calling in a loop | up to cap + 1 |
| `rewoo` | plan every step in one call, run the tools, solve in one call | 2, whatever the number of steps |
| `reasoning` | a thinking model plans, one inner agent carries it out | 1 + the inner agent's |
| `router` | one call picks a branch | 1 + the worst branch |
| `sequential`, `parallel` | fixed steps, no model | the sum of the steps |

ReAct adapts to what each observation says. ReWOO cannot react to a surprise halfway through, but
pays two LLM round trips instead of a dozen. That trade is a design decision, and `agents_budget`
puts a number on it.

## Rules

| Rule | Fires when |
| --- | --- |
| `agents.unbounded-loop` | a looping agent has no cap (NAT's default of 15 counts as one), or a cap above 30 |
| `agents.pattern-shape` | an agent without a model, a loop without tools, a reasoner without exactly one inner agent, a router with one branch, an executor with one step |
| `agents.thinking-model` | a reasoning agent plans on a model that does not think |
| `agents.delegation-cycle` | agents call each other in a circle |
| `agents.tool-overload` | an agent chooses among more than 20 tools (an MCP server counts its `tool-count`) |
| `agents.memory-scope` | memory with no scope; global or agent-wide memory behind a multi-user agent; personal data with no retention |
| `agents.remote-no-auth` | an A2A agent, or an MCP server over the network, with no auth |
| `agents.oauth-pkce` | the OAuth2 authorization code flow without PKCE (NAT's `use_pkce` is off by default) |
| `agents.confused-deputy` | a multi-user agent writes through a remote with one shared credential |
| `agents.irreversible-needs-approval` | an agent that picks its own tools can call an irreversible one with `approval: none` |
| `agents.mcp-version` | an agent's MCP client speaks a revision its server does not serve (across 2026-07-28, the handshake itself differs) |
| `agents.mcp-sessions` | a pre-2026-07-28 server runs several instances with no sticky routing: sessions get lost |
| `agents.mcp-deprecated` | the HTTP+SSE transport, or sampling on a 2026-07-28 server |
| `agents.mcp-long-call` | an MCP call that may last over a minute and is not a task |
| `agents.no-evals`, `agents.no-tracing` | a top-level agent nothing evaluates or traces |
| `agents.self-judge` | an LLM judge runs on the model of the agent it grades |
| `agents.over-budget` | the worst case, worked out from the pattern, caps and timeouts, exceeds `latency-budget` |

The thresholds (30 steps, 20 tools) are opinions, written as constants next to the rules.

## The reliability lens

`agentsReliability` maps every model call, tool call, MCP call, A2A delegation and memory read to
a lens `call`, and inner agents and router branches to a `handoff`. The lens's own checks then
apply as they are, so "a tool with no timeout" and "a retried write tool" are lens findings, graded
in the flow's scorecard, and not rules of this add-on. What only the agent domain knows stays in
the adapter:

- On NAT, a ReAct agent retries a failed tool once and a ReWOO agent three times
  (`tool_call_max_retries`), an MCP call gets 60s (`tool_call_timeout`) and an A2A task 300s
  (`task_timeout`). Each fact carries that source.
- A tool with `effect: read` is safe to retry. An MCP server or A2A agent with no declared effect is
  assumed to write, so NAT's default retry on it is flagged as non-idempotent.
- A model call changes nothing; a hosted API's replicas are the provider's.
- An evaluator's judge runs offline and is left out of every flow.

## `agents_budget`

The worst case of one request: LLM calls, tool calls, memory calls and latency, down through inner
agents, against the agent's `latency-budget`. In the example, the claims desk router has a 45s
budget and no worst case at all, because its payout agent has no loop cap. Cap it at 4 and the
answer becomes 14 minutes, because timeouts multiply: a 30s model timeout with two retries is 90s
per call, and the intake agent can make seven of them. That is the conversation the board should
start.

## The example

`node scripts/agents.mjs` (after `npm run build`) rebuilds `docs/architecture/claims-agents.cg.jsonl`:
Ohmstead's claims desk, a NAT router over intake (ReAct with an MCP server and memory), payout
(tool-calling with a refund tool), repair quotes (ReWOO with a partner's A2A agent) and coverage
checks (a reasoning agent over a policy reader with RAG). Planted problems: an uncapped payout loop
that can refund with nobody approving, a global scratchpad behind a multi-user agent, a partner
agent with no auth, OAuth without PKCE, a shared credential for writes, an intake agent moved to
MCP 2026-07-28 while its server still serves 2025-11-25 on three instances, and a budget it
cannot keep.

## Bridges: agents on the patterns you already know

An agent does not live alone. Its write tools land as commands in a domain, or as records on a
topic; its read tools ask a query; an event-driven agent is woken by a message. The add-on takes
those kinds as options from the workspace's `cartograph.json` (`effects`, `reads`, `triggers`), as CQRS
does, so it names no other:

| Edge | From | To (in this repo's `cartograph.json`) |
| --- | --- | --- |
| `lands_as` | tool, MCP server, A2A agent | `cqrs.command`, `kafka.topic` |
| `reads_from` | tool, retriever, MCP server | `cqrs.query`, `cqrs.projection` |
| `woken_by` | agent | `cqrs.event`, `kafka.topic` |

Once an agent is woken by a message, it is a consumer, and two old rules come back:

| Rule | Fires when |
| --- | --- |
| `agents.redelivery` | its worst case (from `agents_budget`) is past the redelivery window, 5 minutes (Kafka's `max.poll.interval.ms`): the message goes to another instance and the agent runs twice |
| `agents.at-least-once` | it can reach a write tool that lands as a command or a record with no idempotency key: a redelivery issues it twice |

`node scripts/rebooking.mjs` (after `npm run build`) rebuilds `docs/architecture/rebooking-agents.cg.jsonl`:
Skylark Air's rebooking desk. A `FlightDisrupted` event, published through an outbox onto Kafka, wakes
a router agent (a content-based router), which hands it to a ReWOO planner (scatter-gather), a ReAct
agent (a process manager whose next step is decided at run time) or a fixed pipeline (pipes and
filters). Their writes land as CQRS commands; partners answer over A2A (request-reply). Planted: a
voucher tool with no idempotency key, and a router whose ReAct branch on NAT's default cap of 15 may
run 48 minutes while the broker waits 5.

## Later

- `agents.nat-yaml`: import and export NAT workflow configs (`functions`, `function_groups` with
  `mcp_client` and `a2a_client`, `llms`, `memory`, `authentication`, `workflow`, `eval`,
  `general.telemetry`). It needs a YAML parser dependency. NeMo Platform's agent spec would be a
  second dialect.
