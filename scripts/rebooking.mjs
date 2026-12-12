// Builds the blog example (docs/architecture/rebooking-agents.cg.jsonl) by driving the bundled server
// over stdio, as Claude Code would. Fictional: Skylark Air's rebooking desk. A flight is disrupted,
// the event goes out on Kafka, and agents take it from there: a router triages, a ReWOO planner
// rebooks, a ReAct agent looks after the passengers, a fixed pipeline tells them. Every agent pattern
// sits on an enterprise integration pattern a backend engineer already knows, and every write an
// agent makes lands as a CQRS command or a Kafka record. Two gaps are planted; the rules find them.
//   npm run build; node scripts/rebooking.mjs
import { existsSync, rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const MODEL = "rebooking-agents";
for (const f of [`docs/architecture/${MODEL}.cg.jsonl`, `.cartograph/${MODEL}.ops.jsonl`]) if (existsSync(f)) rmSync(f);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/cartograph.mjs", "--root", ".", "--no-ui"],
  env: { ...process.env, CARTOGRAPH_AUTHOR: "example" },
  stderr: "inherit",
});
const client = new Client({ name: "rebooking-example", version: "1" });
await client.connect(transport);

/** Resilience a backend engineer would declare anyway, as reliability-lens props. */
const R = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`reliability:${k}`, v]));
const backoff = R({ backoff: "exponential" });

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: { model: MODEL, ...args } });
  const text = r.content.map((c) => c.text).join("\n");
  if (r.isError) throw new Error(`${name}: ${text}`);
  return text;
};

// Each group is named after the integration pattern it is.
await call("model_upsert", {
  items: [
    { id: "ops", kind: "group", name: "Flight ops · event sourcing" },
    { id: "backbone", kind: "group", name: "Kafka · message channels" },
    { id: "triage-desk", kind: "group", name: "Content-based router" },
    { id: "specialists", kind: "group", name: "Specialists · process managers that think" },
    { id: "booking", kind: "group", name: "Booking domain · CQRS" },
    { id: "partners", kind: "group", name: "Request-reply (A2A)" },
    { id: "ai-platform", kind: "group", name: "AI platform" },

    // Where it starts: ops control reports a disruption, the flight aggregate decides, the fact goes out.
    { id: "ops-control", kind: "cqrs.actor", name: "Ops control centre", group: "ops" },
    { id: "ReportDisruption", kind: "cqrs.command", name: "ReportDisruption", group: "ops", props: { "idempotency.key": "flightId+reportId" } },
    { id: "flight", kind: "cqrs.aggregate", name: "Flight", group: "ops", props: { persistence: "event-sourced", concurrency: "optimistic", instances: 3 } },
    { id: "FlightDisrupted", kind: "cqrs.event", name: "FlightDisrupted", group: "ops", props: { publication: "outbox", version: 2 } },

    { id: "flight-events", kind: "kafka.topic", name: "flight-ops.events", group: "backbone", props: { partitions: 12, "replication.factor": 3, "min.insync.replicas": 2, retention: "7d", key: "flightId", ordering: "per-key" } },
    { id: "booking-events", kind: "kafka.topic", name: "booking.events", group: "backbone", props: { partitions: 24, "replication.factor": 3, "min.insync.replicas": 2, retention: "7d", key: "bookingId", ordering: "per-key" } },
    { id: "notifications", kind: "kafka.topic", name: "passenger.notifications", group: "backbone", props: { partitions: 12, "replication.factor": 3, "min.insync.replicas": 2, retention: "3d", key: "passengerId" } },

    // The router: one LLM call picks a specialist. Woken by every FlightDisrupted record.
    { id: "triage", kind: "agents.agent", name: "Disruption triage", group: "triage-desk", props: { pattern: "router", runtime: "nat", instances: 3, critical: true } },

    // ReWOO: plan every lookup in one call, fan out, solve in one call. A scatter-gather with a planner.
    { id: "rebooker", kind: "agents.agent", name: "Rebooking planner", group: "specialists", props: { pattern: "rewoo", runtime: "nat", "max-tool-calls": 5, "mcp-spec": "2026-07-28", instances: 3 } },
    // ReAct: think, act, observe, until the passenger is looked after. Its next step is decided at run time.
    { id: "care", kind: "agents.agent", name: "Passenger care", group: "specialists", props: { pattern: "react", runtime: "nat", approval: "writes", "max-history": 12, instances: 3 } },
    // Sequential: fixed steps, no model choosing. Pipes and filters.
    { id: "notifier", kind: "agents.agent", name: "Notify passenger", group: "specialists", props: { pattern: "sequential", instances: 3 } },

    // What the specialists can touch.
    { id: "inventory-mcp", kind: "agents.mcp_server", name: "Seat inventory MCP", group: "booking", props: { transport: "streamable-http", url: "https://inventory.skylark.internal/mcp", "call-timeout": "5s", "tool-count": 6, effect: "read", spec: "2026-07-28", instances: 3 } },
    { id: "read-itinerary", kind: "agents.tool", name: "read itinerary", group: "booking", props: { effect: "read", timeout: "2s", impl: "GET /itineraries/{pnr}" } },
    { id: "rebook", kind: "agents.tool", name: "rebook passenger", group: "booking", props: { effect: "write", idempotent: true, timeout: "5s", impl: "POST /bookings/{pnr}/rebook" } },
    { id: "issue-voucher", kind: "agents.tool", name: "issue meal & hotel voucher", group: "booking", props: { effect: "irreversible", timeout: "5s", impl: "POST /vouchers" } },
    { id: "compose", kind: "agents.tool", name: "compose message", group: "specialists", props: { effect: "read", timeout: "20s" } },
    { id: "send", kind: "agents.tool", name: "send notification", group: "specialists", props: { effect: "write", idempotent: true, timeout: "2s" } },

    // The booking domain the agents write into, through commands, like any other client.
    { id: "RebookPassenger", kind: "cqrs.command", name: "RebookPassenger", group: "booking", props: { transport: "async", "idempotency.key": "pnr+flightId" } },
    { id: "IssueVoucher", kind: "cqrs.command", name: "IssueVoucher", group: "booking", props: { transport: "sync" } },
    { id: "booking-agg", kind: "cqrs.aggregate", name: "Booking", group: "booking", props: { persistence: "state", concurrency: "optimistic", instances: 3, ...R({ "failure-path": "stop" }) } },
    { id: "wallet", kind: "cqrs.aggregate", name: "Voucher wallet", group: "booking", props: { persistence: "event-sourced", concurrency: "optimistic", instances: 2 } },
    { id: "PassengerRebooked", kind: "cqrs.event", name: "PassengerRebooked", group: "booking", props: { publication: "outbox", version: 1 } },
    { id: "VoucherIssued", kind: "cqrs.event", name: "VoucherIssued", group: "booking", props: { publication: "outbox", version: 1 } },
    { id: "itinerary-view", kind: "cqrs.projection", name: "Itinerary view", group: "booking", props: { consistency: "eventual", idempotent: true, poison: "park", instances: 2 } },
    { id: "GetItinerary", kind: "cqrs.query", name: "GetItinerary", group: "booking" },

    // A hotel partner's own agent, over A2A: delegate a task, await the reply.
    { id: "hotel-agent", kind: "agents.remote_agent", name: "Hotel partner agent", group: "partners", props: { url: "https://agents.stayfinder.example/a2a", owner: "partner", "task-timeout": "45s", effect: "write" } },
    { id: "partner-oauth", kind: "agents.auth", name: "Partner OAuth (PKCE)", group: "partners", props: { type: "oauth2", pkce: true, "per-user": true } },
    { id: "mesh-mtls", kind: "agents.auth", name: "Service mesh mTLS", group: "booking", props: { type: "mtls" } },

    // Models, memory, evaluation, tracing.
    { id: "workhorse", kind: "agents.llm", name: "Workhorse model", group: "ai-platform", props: { provider: "anthropic", model: "claude-sonnet-5-5", timeout: "30s", retries: 2, backoff: "exponential", fallback: "claude-haiku-5-5" } },
    { id: "planner-llm", kind: "agents.llm", name: "Planner (thinking)", group: "ai-platform", props: { provider: "anthropic", model: "claude-opus-5-5", thinking: true, timeout: "60s", retries: 1, backoff: "exponential" } },
    { id: "judge", kind: "agents.llm", name: "Judge model", group: "ai-platform", props: { provider: "llama.cpp", model: "qwen", hosting: "self-hosted", timeout: "60s" } },
    { id: "passenger-memory", kind: "agents.memory", name: "Passenger memory", group: "ai-platform", props: { provider: "mem0", scope: "user", pii: true, retention: "30d", timeout: "300ms", replicas: 3 } },
    { id: "trajectory-eval", kind: "agents.evaluator", name: "Trajectory eval", group: "ai-platform", props: { method: "trajectory", dataset: "evals/disruptions.jsonl" } },
    { id: "otel", kind: "agents.tracer", name: "OpenTelemetry", group: "ai-platform", props: { exporter: "otel" } },
  ],
});

await call("model_link", {
  items: [
    // Flight ops, event-sourced, publishing through an outbox.
    { from: "ops-control", kind: "cqrs.issues", to: "ReportDisruption", props: R({ timeout: "2s", retries: 2, backoff: "exponential", "circuit-breaker": true, fallback: "phone the duty manager" }) },
    { from: "flight", kind: "cqrs.handles", to: "ReportDisruption" },
    { from: "flight", kind: "cqrs.emits", to: "FlightDisrupted", props: { on: "ReportDisruption" } },
    { from: "FlightDisrupted", kind: "cqrs.published_on", to: "flight-events" },

    // The router is an event-driven consumer.
    { from: "triage", kind: "agents.woken_by", to: "FlightDisrupted" },
    { from: "triage", kind: "agents.uses_llm", to: "workhorse", props: { role: "router" } },
    { from: "triage", kind: "agents.routes_to", to: "rebooker" },
    { from: "triage", kind: "agents.routes_to", to: "care" },
    { from: "triage", kind: "agents.routes_to", to: "notifier" },
    { from: "triage", kind: "agents.traced_by", to: "otel" },
    { from: "trajectory-eval", kind: "agents.evaluates", to: "triage" },
    { from: "trajectory-eval", kind: "agents.uses_llm", to: "judge", props: { role: "judge" } },

    // ReWOO: plan, scatter, gather.
    { from: "rebooker", kind: "agents.uses_llm", to: "planner-llm", props: { role: "planner", ...R({ "circuit-breaker": true, fallback: "plan on the workhorse model" }) } },
    { from: "rebooker", kind: "agents.uses_llm", to: "workhorse", props: { role: "solver" } },
    { from: "rebooker", kind: "agents.uses_tool", to: "inventory-mcp", props: R({ backoff: "exponential", "circuit-breaker": true, fallback: "next flight on the same route" }) },
    { from: "rebooker", kind: "agents.uses_tool", to: "read-itinerary", props: backoff },
    { from: "rebooker", kind: "agents.uses_tool", to: "rebook", props: backoff },

    // ReAct, with memory and a partner.
    { from: "care", kind: "agents.uses_llm", to: "workhorse" },
    { from: "care", kind: "agents.uses_tool", to: "read-itinerary", props: backoff },
    { from: "care", kind: "agents.uses_tool", to: "hotel-agent", props: R({ backoff: "exponential", idempotent: true, "circuit-breaker": true, fallback: "airport hotel desk" }) },
    { from: "care", kind: "agents.uses_tool", to: "issue-voucher", props: backoff },
    { from: "care", kind: "agents.remembers", to: "passenger-memory", props: { mode: "read-write", ...R({ retries: 1, backoff: "exponential", idempotent: true }) } },

    // Pipes and filters.
    { from: "notifier", kind: "agents.uses_tool", to: "compose", props: { order: 1, ...R({ retries: 2, backoff: "exponential" }) } },
    { from: "notifier", kind: "agents.uses_tool", to: "send", props: { order: 2, ...R({ retries: 2, backoff: "exponential" }) } },
    { from: "compose", kind: "agents.uses_llm", to: "workhorse" },

    // Where the agents' calls land: commands and records, like any other client's.
    { from: "rebook", kind: "agents.lands_as", to: "RebookPassenger" },
    { from: "issue-voucher", kind: "agents.lands_as", to: "IssueVoucher" },
    { from: "send", kind: "agents.lands_as", to: "notifications" },
    { from: "read-itinerary", kind: "agents.reads_from", to: "GetItinerary" },

    { from: "inventory-mcp", kind: "agents.auth_via", to: "mesh-mtls" },
    { from: "hotel-agent", kind: "agents.auth_via", to: "partner-oauth" },

    // The booking domain.
    { from: "booking-agg", kind: "cqrs.handles", to: "RebookPassenger", props: R({ "max-lag": "2m" }) },
    { from: "wallet", kind: "cqrs.handles", to: "IssueVoucher" },
    { from: "booking-agg", kind: "cqrs.emits", to: "PassengerRebooked", props: { on: "RebookPassenger" } },
    { from: "wallet", kind: "cqrs.emits", to: "VoucherIssued", props: { on: "IssueVoucher" } },
    { from: "PassengerRebooked", kind: "cqrs.published_on", to: "booking-events" },
    { from: "VoucherIssued", kind: "cqrs.published_on", to: "booking-events" },
    { from: "itinerary-view", kind: "cqrs.projects", to: "PassengerRebooked", props: R({ "max-lag": "1m" }) },
    { from: "itinerary-view", kind: "cqrs.serves", to: "GetItinerary" },
  ],
});

for (const [tool, args] of [
  ["model_validate", {}],
  ["agents_budget", { agent: "triage" }],
  ["reliability_score", {}],
]) {
  console.log(`--- ${tool} ${JSON.stringify(args)}`);
  console.log(await call(tool, args));
  console.log();
}
await client.close();
