import type { Element, Finding, Model, Rule, RuleCtx, Severity } from "@cartograph/core";
import { budget } from "./budget.ts";
import { callees, capOf, effectOf, els, fmt, into, isLoopback, ms, out, pattern, topAgents } from "./graph.ts";
import { AUTONOMOUS, K, LOOPING, NO_LLM, STATELESS_MCP, revisionsOf } from "./kinds.ts";

const crit = (ctx: RuleCtx, ...xs: Element[]) => xs.some((x) => ctx.props(x).critical === true);
const sev = (critical: boolean, hi: Severity = "warn", lo: Severity = "info"): Severity => (critical ? hi : lo);
const ids = (xs: readonly Element[]) => xs.map((x) => x.id).join(", ");

/** Above this many tools, models pick the wrong one more often: split by domain behind a router. */
export const TOOL_LIMIT = 20;
/** A loop cap above this is a cap in name only. */
export const CAP_LIMIT = 30;
/**
 * How long a consumer may hold a message before the broker hands it to someone else: Kafka's
 * max.poll.interval.ms is 5 minutes by default, and SQS or Service Bus locks are shorter.
 */
export const REDELIVERY_WINDOW = 5 * 60_000;

/** Everything an agent can reach, through inner agents and router branches. */
const reach = (m: Model, id: string, seen = new Set<string>()): Element[] =>
  seen.has(id)
    ? []
    : (seen.add(id), callees(m, id).flatMap((c) => (c.kind === K.agent ? reach(m, c.id, seen) : [c])));

const finding = (rule: string, severity: Severity, subjects: string[], message: string, fix?: string): Finding => ({
  severity,
  rule,
  subjects,
  message,
  ...(fix ? { fix } : {}),
});

export const rules: Rule[] = [
  {
    id: "agents.unbounded-loop",
    doc: "A ReAct, tool-calling or Responses loop needs a cap on its steps: the model decides when to stop, and a confused model never does.",
    check: (m, ctx) =>
      els(m, K.agent)
        .filter((a) => LOOPING.includes(pattern(ctx, a)))
        .flatMap((a) => {
          const cap = capOf(ctx, a);
          if (cap.value === Infinity)
            return [
              finding(
                "agents.unbounded-loop",
                sev(crit(ctx, a), "error", "warn"),
                [a.id],
                `${a.id} loops until the model says it is done: a confused model calls tools until the context, the timeout or the bill runs out`,
                `max-tool-calls on ${a.id} (NAT uses 15), and a final answer when it is reached`,
              ),
            ];
          if (cap.value > CAP_LIMIT)
            return [
              finding(
                "agents.unbounded-loop",
                "warn",
                [a.id],
                `${a.id} may take ${cap.value} steps: ${cap.value + 1} LLM calls with a growing scratchpad before it gives up`,
                `a cap under ${CAP_LIMIT}, or split the work: a planner (rewoo) or a router over narrower agents`,
              ),
            ];
          return [];
        }),
  },
  {
    id: "agents.pattern-shape",
    doc: "Each pattern has a shape: loops need tools, a reasoning agent wraps exactly one inner agent, a router needs branches, executors need steps.",
    check: (m, ctx) =>
      els(m, K.agent).flatMap((a): Finding[] => {
        const p = pattern(ctx, a);
        const cs = callees(m, a.id);
        const R = "agents.pattern-shape";
        if (!NO_LLM.includes(p) && out(m, a.id, K.usesLlm).length === 0)
          return [finding(R, "error", [a.id], `${a.id} is a ${p} agent with no model`, `uses_llm -> the model it runs on`)];
        if (NO_LLM.includes(p) && cs.length < 2)
          return [finding(R, "warn", [a.id], `${a.id} is ${p} with ${cs.length} step(s): there is nothing to orchestrate`, `uses_tool -> each step${p === "sequential" ? ", with order" : ""}`)];
        switch (p) {
          case "react":
          case "rewoo":
          case "tool-calling":
          case "responses":
            return cs.length === 0
              ? [finding(R, "warn", [a.id], `${a.id} is a ${p} agent with no tools: a chat completion with extra steps`, `uses_tool -> its tools, or make it a plain LLM call`)]
              : [];
          case "reasoning": {
            const inner = cs.filter((c) => c.kind === K.agent);
            return inner.length === 1
              ? []
              : [
                  finding(
                    R,
                    "error",
                    [a.id, ...inner.map((x) => x.id)],
                    inner.length === 0 ? `${a.id} reasons but has no agent to hand its plan to` : `${a.id} hands its plan to ${ids(inner)}: a reasoning agent wraps exactly one agent`,
                    `uses_tool -> the one agent that carries out the plan (NAT augmented_fn)`,
                  ),
                ];
          }
          case "router": {
            const branches = out(m, a.id, K.routesTo);
            return branches.length >= 2
              ? []
              : [finding(R, "warn", [a.id], `${a.id} routes to ${branches.length} branch(es): an LLM call that always picks the same answer`, `routes_to -> at least two branches, or drop the router`)];
          }
          default:
            return [];
        }
      }),
  },
  {
    id: "agents.thinking-model",
    doc: "A reasoning agent plans with a thinking model; on a plain model it plans nothing.",
    check: (m, ctx) =>
      els(m, K.agent)
        .filter((a) => pattern(ctx, a) === "reasoning")
        .flatMap((a) =>
          out(m, a.id, K.usesLlm)
            .filter((l) => ctx.props(l).thinking !== true)
            .map((l) => finding("agents.thinking-model", "error", [a.id, l.id], `${a.id} reasons with ${l.id}, which does not think`, `a thinking model, or thinking=true on ${l.id} if it is one`)),
        ),
  },
  {
    id: "agents.delegation-cycle",
    doc: "Agents that call each other in a circle recurse until a timeout stops them.",
    check: (m) => {
      const agents = els(m, K.agent);
      const next = (id: string) => callees(m, id).filter((c) => c.kind === K.agent).map((c) => c.id);
      const found = new Map<string, string[]>();
      const walk = (path: string[]) => {
        for (const n of next(path.at(-1)!)) {
          const i = path.indexOf(n);
          if (i >= 0) {
            const cycle = path.slice(i);
            const key = [...cycle].sort().join(">");
            if (!found.has(key)) found.set(key, cycle);
          } else walk([...path, n]);
        }
      };
      for (const a of agents) walk([a.id]);
      return [...found.values()].map((c) =>
        finding("agents.delegation-cycle", "error", c, `${[...c, c[0]].join(" -> ")}: the agents call each other in a circle`, "make one of them call a narrower agent, or return to its caller instead"),
      );
    },
  },
  {
    id: "agents.tool-overload",
    doc: `Past ${TOOL_LIMIT} tools, models pick the wrong tool more often and every prompt carries every schema.`,
    check: (m, ctx) =>
      els(m, K.agent).flatMap((a) => {
        const cs = callees(m, a.id);
        const n = cs.reduce((s, c) => s + (c.kind === K.mcp ? Number(ctx.props(c)["tool-count"] ?? 1) : 1), 0);
        return n > TOOL_LIMIT
          ? [finding("agents.tool-overload", "warn", [a.id], `${a.id} chooses among ${n} tools: selection gets worse and each step pays for every schema`, "a router over specialist agents, or include/exclude filters on the MCP servers")]
          : [];
      }),
  },
  {
    id: "agents.memory-scope",
    doc: "Memory says whose it is. Shared memory behind a multi-user agent hands one user's data to the next; personal data needs a retention.",
    check: (m, ctx) =>
      els(m, K.memory).flatMap((mem): Finding[] => {
        const p = ctx.props(mem);
        const users = into(m, mem.id, K.remembers);
        const many = users.filter((a) => ctx.props(a).users === "many");
        const fs: Finding[] = [];
        const R = "agents.memory-scope";
        if (p.scope === undefined)
          fs.push(finding(R, many.length ? "error" : "warn", [mem.id, ...users.map((u) => u.id)], `${mem.id} has no scope: nothing says whose memories these are`, "scope=user (or session), keyed on the authenticated user id"));
        else if ((p.scope === "global" || p.scope === "agent") && many.length)
          fs.push(
            finding(
              R,
              "error",
              [mem.id, ...many.map((u) => u.id)],
              `${mem.id} is ${p.scope}-scoped but ${ids(many)} serve${many.length === 1 ? "s" : ""} many users: what one user tells it, the next one can be told`,
              "scope=user, keyed on the authenticated user id; keep shared knowledge in a retriever instead",
            ),
          );
        if (p.pii === true && p.retention === undefined)
          fs.push(finding(R, "warn", [mem.id], `${mem.id} keeps personal data with no retention: it is kept forever, and erasure requests have nowhere to start`, "retention, e.g. 90d, and a delete-by-user path"));
        return fs;
      }),
  },
  {
    id: "agents.remote-no-auth",
    doc: "An A2A agent or an MCP server over the network must authenticate the caller: whoever reaches it can use its tools.",
    check: (m, ctx) =>
      [...els(m, K.remote), ...els(m, K.mcp).filter((s) => ctx.props(s).transport !== "stdio")].flatMap((t) => {
        if (out(m, t.id, K.authVia).length) return [];
        const local = isLoopback(ctx.props(t).url);
        const what = t.kind === K.remote ? "A2A agent" : "MCP server";
        return [
          finding(
            "agents.remote-no-auth",
            local ? "warn" : "error",
            [t.id, ...into(m, t.id, K.usesTool).map((a) => a.id)],
            local ? `${what} ${t.id} on loopback with no auth: anything on the host can call it` : `${what} ${t.id} is reached over the network with no auth: anyone who finds it can use it`,
            `auth_via -> an auth (oauth2 with PKCE, or mtls between services)`,
          ),
        ];
      }),
  },
  {
    id: "agents.oauth-pkce",
    doc: "OAuth2's authorization code flow without PKCE lets an intercepted code be redeemed (RFC 9700 requires PKCE).",
    check: (m, ctx) =>
      els(m, K.auth)
        .filter((a) => ctx.props(a).type === "oauth2" && ctx.props(a).pkce !== true)
        .map((a) => finding("agents.oauth-pkce", "warn", [a.id], `${a.id} runs the authorization code flow without PKCE (NAT's use_pkce is off by default)`, `pkce=true on ${a.id}`)),
  },
  {
    id: "agents.confused-deputy",
    doc: "A multi-user agent that changes things through a shared service credential acts for every user with the same rights: the remote side cannot tell them apart.",
    check: (m, ctx) =>
      els(m, K.agent)
        .filter((a) => ctx.props(a).users === "many")
        .flatMap((a) =>
          callees(m, a.id)
            .filter((t) => (t.kind === K.mcp || t.kind === K.remote) && effectOf(m, ctx, t) !== "read")
            .filter((t) => {
              const auths = out(m, t.id, K.authVia);
              return auths.length > 0 && auths.every((x) => ctx.props(x)["per-user"] !== true);
            })
            .map((t) =>
              finding(
                "agents.confused-deputy",
                sev(crit(ctx, a, t)),
                [t.id, a.id],
                `${a.id} serves many users but ${effectOf(m, ctx, t)}s through ${t.id} with one shared credential: any user can make it act with all its rights`,
                `pass the user's identity on (per-user=true auth, token exchange), and authorize per user on ${t.id}`,
              ),
            ),
        ),
  },
  {
    id: "agents.irreversible-needs-approval",
    doc: "An agent that picks its own tools must not reach an irreversible one without a human approving the call.",
    check: (m, ctx) =>
      els(m, K.agent)
        .filter((a) => AUTONOMOUS.includes(pattern(ctx, a)) && ctx.props(a).approval === "none")
        .flatMap((a) =>
          callees(m, a.id)
            .filter((t) => t.kind !== K.agent && effectOf(m, ctx, t) === "irreversible")
            // An MCP server that asks the user to confirm each write (input_required, or elicitation) is the approval.
            .filter((t) => !(t.kind === K.mcp && ctx.props(t).confirms === true))
            .map((t) =>
              finding(
                "agents.irreversible-needs-approval",
                "error",
                [a.id, t.id],
                `${a.id} (${pattern(ctx, a)}) can call irreversible ${t.id} with nobody approving: one misread prompt or injected instruction and it is done`,
                `approval=writes on ${a.id}, or move ${t.id} behind a fixed step that a person confirms`,
              ),
            ),
        ),
  },
  {
    id: "agents.mcp-version",
    doc: "An agent's MCP client and its servers share a revision. 2026-07-28 dropped the initialize handshake: across that line a request fails with UnsupportedProtocolVersion.",
    check: (m, ctx) =>
      els(m, K.mcp).flatMap((srv) => {
        const served = revisionsOf(ctx.props(srv).spec);
        if (served.length === 0) return [];
        return into(m, srv.id, K.usesTool)
          .filter((a) => ctx.props(a)["mcp-spec"] !== undefined && !served.includes(String(ctx.props(a)["mcp-spec"])))
          .map((a) => {
            const client = String(ctx.props(a)["mcp-spec"]);
            // Nothing served on the client's side of the stateless line: not just a version, a different protocol shape.
            const across = served.every((r) => r >= STATELESS_MCP !== client >= STATELESS_MCP);
            return finding(
              "agents.mcp-version",
              "error",
              [srv.id, a.id],
              `${a.id} speaks MCP ${client} but ${srv.id} serves ${served.join(", ")}${across ? ": one side expects an initialize handshake the other no longer has" : ""}`,
              `serve ${client} too (servers may serve several revisions, found with server/discover), or move ${a.id}'s client to ${served.at(-1)}`,
            );
          });
      }),
  },
  {
    id: "agents.mcp-sessions",
    doc: "Before 2026-07-28 a Streamable HTTP server keeps sessions (Mcp-Session-Id) in one instance: behind a load balancer, requests need sticky routing.",
    check: (m, ctx) =>
      els(m, K.mcp).flatMap((srv) => {
        const p = ctx.props(srv);
        const served = revisionsOf(p.spec);
        if (p.transport === "stdio" || Number(p.instances ?? 1) < 2 || p.sticky === true) return [];
        if (served.length > 0 && served.every((r) => r >= STATELESS_MCP)) return [];
        return [
          finding(
            "agents.mcp-sessions",
            served.length ? "warn" : "info",
            [srv.id],
            `${srv.id} runs ${p.instances} instances but ${served.length ? `serves ${served.join(", ")}, which keeps sessions` : "says no MCP revision, so it may keep sessions"}: a request routed to another instance loses its Mcp-Session-Id`,
            `route on Mcp-Session-Id (sticky=true), or serve only ${STATELESS_MCP}: stateless, any instance answers`,
          ),
        ];
      }),
  },
  {
    id: "agents.mcp-deprecated",
    doc: "Deprecated MCP features: the HTTP+SSE transport (since 2025-03-26), and Sampling in 2026-07-28.",
    check: (m, ctx) =>
      els(m, K.mcp).flatMap((srv) => {
        const p = ctx.props(srv);
        const fs: Finding[] = [];
        if (p.transport === "sse")
          fs.push(finding("agents.mcp-deprecated", "warn", [srv.id], `${srv.id} uses the HTTP+SSE transport, deprecated since 2025-03-26`, "transport=streamable-http"));
        if (p.sampling === true && revisionsOf(p.spec).includes(STATELESS_MCP))
          fs.push(
            finding(
              "agents.mcp-deprecated",
              "warn",
              [srv.id],
              `${srv.id} relies on sampling, deprecated in ${STATELESS_MCP}: it borrows the client's model, and new clients will stop lending it`,
              `give ${srv.id} its own model: uses_llm from a tool, or call the provider directly`,
            ),
          );
        return fs;
      }),
  },
  {
    id: "agents.mcp-long-call",
    doc: "A tool call longer than a minute should be a task: a handle the client polls and can cancel, not a stream held open that a dropped connection loses.",
    check: (m, ctx) =>
      els(m, K.mcp).flatMap((srv) => {
        const p = ctx.props(srv);
        const t = ms(p["call-timeout"]);
        if (t === undefined || t <= 60_000 || p.tasks === true) return [];
        return [
          finding(
            "agents.mcp-long-call",
            "info",
            [srv.id],
            `${srv.id} may hold a call open for ${fmt(t)}: a dropped stream loses it${revisionsOf(p.spec).includes(STATELESS_MCP) ? ` (${STATELESS_MCP} has no stream resumability)` : ""}, and the retry starts the work again`,
            "tasks=true: return a task handle, poll it with tasks/get, cancel it with tasks/cancel",
          ),
        ];
      }),
  },
  {
    id: "agents.no-evals",
    doc: "An agent people rely on has an evaluation: a dataset and a scorer run before each change ships.",
    check: (m, ctx) =>
      topAgents(m)
        .filter((a) => into(m, a.id, K.evaluates).length === 0)
        .map((a) =>
          finding("agents.no-evals", sev(crit(ctx, a)), [a.id], `nothing evaluates ${a.id}: a prompt or model change ships on vibes`, `an evaluator (trajectory for tool use, rag for grounding) -> evaluates ${a.id}`),
        ),
  },
  {
    id: "agents.no-tracing",
    doc: "An agent's steps are traced: without the trajectory nobody can say why it did what it did.",
    check: (m, ctx) =>
      topAgents(m)
        .filter((a) => out(m, a.id, K.tracedBy).length === 0)
        .map((a) => finding("agents.no-tracing", sev(crit(ctx, a)), [a.id], `${a.id} is not traced: a wrong answer cannot be explained or replayed`, `traced_by -> a tracer (phoenix, langfuse, an OTel collector)`)),
  },
  {
    id: "agents.self-judge",
    doc: "An LLM judge on the same model as the agent it grades favours its own answers.",
    check: (m) =>
      els(m, K.evaluator).flatMap((ev) => {
        const judges = out(m, ev.id, K.usesLlm);
        return out(m, ev.id, K.evaluates).flatMap((a) =>
          judges
            .filter((j) => out(m, a.id, K.usesLlm).some((l) => l.id === j.id))
            .map((j) => finding("agents.self-judge", "info", [ev.id, a.id, j.id], `${ev.id} grades ${a.id} with ${j.id}, the model ${a.id} runs on: it tends to like its own answers`, "a judge from another model family")),
        );
      }),
  },
  {
    id: "agents.over-budget",
    doc: "An agent's worst case, worked out from its pattern, its cap and its timeouts, fits its latency-budget.",
    check: (m, ctx) =>
      els(m, K.agent).flatMap((a) => {
        const limit = ms(ctx.props(a)["latency-budget"]);
        if (limit === undefined) return [];
        const b = budget(m, ctx, a.id);
        if (b.ms === undefined)
          return [finding("agents.over-budget", "info", [a.id], `${a.id} cannot prove its ${fmt(limit)} budget: ${b.gaps.slice(0, 3).join("; ")}`, "timeouts on every model and tool call")];
        if (b.ms <= limit) return [];
        if (b.ms === Infinity)
          return [finding("agents.over-budget", sev(crit(ctx, a)), [a.id], `${a.id} has no worst case to hold against its ${fmt(limit)} budget: ${b.gaps.slice(0, 3).join("; ")}`, "cap every loop on the way down")];
        return [
          finding(
            "agents.over-budget",
            sev(crit(ctx, a)),
            [a.id],
            `${a.id} may take ${fmt(b.ms)} against a budget of ${fmt(limit)}: ${b.llmCalls === Infinity ? "unbounded" : b.llmCalls} LLM and ${b.toolCalls === Infinity ? "unbounded" : b.toolCalls} tool calls in the worst case`,
            `a lower cap, shorter timeouts, or a plan-first pattern (rewoo) with fewer LLM round trips`,
          ),
        ];
      }),
  },
  {
    id: "agents.redelivery",
    doc:
      "An agent woken by a message is a consumer. If its worst case is longer than the broker lets a consumer hold a message " +
      "(Kafka's max.poll.interval.ms, 5 minutes by default), the message goes to another instance and the agent runs twice.",
    check: (m, ctx) =>
      els(m, K.agent).flatMap((a) => {
        const triggers = out(m, a.id, K.wokenBy);
        if (triggers.length === 0) return [];
        const b = budget(m, ctx, a.id);
        if (b.ms !== undefined && b.ms <= REDELIVERY_WINDOW) return [];
        const writes = effectOf(m, ctx, a) !== "read";
        const how = b.ms === undefined ? "has no provable worst case" : b.ms === Infinity ? "has no worst case at all" : `may run ${fmt(b.ms)}`;
        return [
          finding(
            "agents.redelivery",
            writes ? "error" : "warn",
            [a.id, ...triggers.map((t) => t.id)],
            `${a.id} is woken by ${ids(triggers)} and ${how}: past ${fmt(REDELIVERY_WINDOW)} the consumer is dropped from its group, the offset is never committed and another instance runs the same message${writes ? ", writes included" : ""}`,
            `acknowledge fast and run ${a.id} off a stored task (claim check), or cap its loop and timeouts to fit ${fmt(REDELIVERY_WINDOW)}`,
          ),
        ];
      }),
  },
  {
    id: "agents.at-least-once",
    doc:
      "A message is delivered at least once, so an agent it wakes can run twice. Every write that agent can make into the systems " +
      "around it (a command, a record on a topic) needs an idempotency key, or the duplicate goes through.",
    check: (m, ctx) =>
      els(m, K.agent).flatMap((a) => {
        const triggers = out(m, a.id, K.wokenBy);
        if (triggers.length === 0) return [];
        return reach(m, a.id)
          .filter((t) => out(m, t.id, K.landsAs).length > 0 && effectOf(m, ctx, t) !== "read" && ctx.props(t).idempotent !== true)
          .map((t) => {
            const lands = out(m, t.id, K.landsAs);
            return finding(
              "agents.at-least-once",
              effectOf(m, ctx, t) === "irreversible" ? "error" : "warn",
              [a.id, t.id, ...lands.map((l) => l.id)],
              `${ids(triggers)} reaches ${a.id} at least once, and ${t.id} lands as ${ids(lands)} with no idempotency key: a redelivered message, or a retried tool call, does it twice`,
              `idempotent=true on ${t.id}, keyed by the message id, so ${ids(lands)} drops the duplicate (an idempotent receiver)`,
            );
          });
      }),
  },
];
