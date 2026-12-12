---
name: agent-design
description: Design and review AI agent systems with Cartograph, using NeMo Agent Toolkit concepts (ReAct, ReWOO, reasoning, tool-calling and router agents, MCP and A2A, memory, evaluation, tracing). Use when modelling agents, their tools, models and memory in a Cartograph model, or when asked how slow, costly or risky an agent design is.
---

# Agent design with Cartograph

Draw decisions, not boxes. An agent without a pattern, a cap and an effect on each tool is not a
design yet.

1. Read with `model_outline` first. Pick each agent's `pattern` on purpose: `react` when each step
   depends on the last observation, `rewoo` when the steps can be planned up front (2 LLM calls
   instead of cap + 1), `router` in front of specialists, `reasoning` only on a thinking model.
2. Every loop gets `max-tool-calls`. Set `runtime: nat` only when it runs on the NeMo Agent Toolkit;
   its defaults (cap 15, tool retries 1 for ReAct, 3 for ReWOO, MCP 60s, A2A 300s) then apply.
3. Every tool says its `effect`. An irreversible tool behind an autonomous agent needs
   `approval: writes` or a fixed step a person confirms. Say which in your reply.
4. Memory says its `scope`. A multi-user agent gets `scope: user`, keyed on the authenticated user;
   shared knowledge belongs in a retriever. Personal data gets a `retention`.
5. Remote agents (A2A) and networked MCP servers get `auth_via`. When a multi-user agent writes
   through them, the auth should be `per-user`, or the remote cannot tell users apart.
6. MCP servers say the revisions they serve (`spec`); agents say the one their client speaks
   (`mcp-spec`). Prefer 2026-07-28: stateless, so instances need no sticky sessions. Calls longer
   than a minute become tasks; a server that confirms writes (`confirms`) is a valid approval.
7. Give timeouts to every model, tool and memory, then run `agents_budget` on the top agent and
   compare with its `latency-budget`. Report the number, and which multiplication makes it.
8. Top-level agents get an `evaluator` (trajectory for tool use, rag for grounding), with a judge
   from another model family, and a `tracer`.
9. With the reliability lens on, `reliability_score` grades the flow: timeouts, retries with
   backoff, idempotent writes, fallbacks on model calls. Declare those with `reliability:<key>`.
10. Run `model_validate` after each change and report errors before proposing the design.
