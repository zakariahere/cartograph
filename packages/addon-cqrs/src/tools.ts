import { type Element, type Finding, type Model, OpError, type Registry, type RuleCtx, type ToolSpec } from "@cartograph/core";
import { z } from "zod";
import { K } from "./kinds.ts";
import {
  askersOf,
  channelsOf,
  emittersOf,
  handlersOf,
  issuedBy,
  issuersOf,
  projectionsOf,
  reactorsOf,
  resultsOf,
  servesOf,
  storesOf,
} from "./rules.ts";

const names = (xs: readonly Element[]) => xs.map((x) => x.id).join(", ");

/**
 * Why a CQRS tool at all: "what happens when a partner binds a policy?" is a walk over six edge
 * kinds, and the answer that matters (where it turns eventual, who reads it, what can go wrong
 * on the way) needs CQRS knowledge to put together. With generic tools it is a dozen calls.
 */
export const traceCommand = (m: Model, ctx: RuleCtx, commandId: string, findings: readonly Finding[] = []): string => {
  const c = m.elements.get(commandId);
  if (!c || c.kind !== K.command) throw new OpError(`not a command: ${commandId}`);
  const lines: string[] = [];
  const touched = new Set<string>();
  const seen = new Set<string>();

  const command = (cmd: Element, pad: string, verb = "") => {
    touched.add(cmd.id);
    const p = ctx.props(cmd);
    const idem = p["idempotency.key"] ? `idem=${p["idempotency.key"]}` : "no idempotency key";
    const via = channelsOf(m, cmd.id);
    lines.push(`${pad}${verb}${cmd.id} ${p.transport}, ${idem}${via.length ? `, on ${names(via)}` : ""}`);
    if (seen.has(cmd.id)) return lines.push(`${pad}  (already traced above)`);
    seen.add(cmd.id);
    const handlers = handlersOf(m, cmd.id);
    if (handlers.length === 0) lines.push(`${pad}  nobody handles it`);
    for (const a of handlers) aggregate(a, cmd, `${pad}  `, verb === "");
  };

  const aggregate = (a: Element, cmd: Element, pad: string, first: boolean) => {
    touched.add(a.id);
    const p = ctx.props(a);
    const stores = storesOf(m, a.id);
    for (const s of stores) touched.add(s.id);
    lines.push(`${pad}-> ${a.id} decides (${p.persistence}, concurrency=${p.concurrency})${stores.length ? `, saved in ${names(stores)}` : ""}`);
    if (first && ctx.props(cmd).transport === "sync") lines.push(`${pad}   the caller gets the outcome here`);
    const results = resultsOf(m, cmd.id).filter((e) => emittersOf(m, e.id).includes(a));
    if (results.length === 0) lines.push(`${pad}   emits nothing`);
    for (const e of results) event(e, `${pad}   `);
  };

  const event = (e: Element, pad: string) => {
    touched.add(e.id);
    const p = ctx.props(e);
    const via = channelsOf(m, e.id);
    for (const ch of via) touched.add(ch.id);
    lines.push(`${pad}=> ${e.id}${via.length ? ` on ${names(via)} via ${p.publication ?? "unspecified publication"}` : ""}`);
    if (seen.has(e.id)) return lines.push(`${pad}   (already traced above)`);
    seen.add(e.id);
    const readers = [...projectionsOf(m, e.id), ...reactorsOf(m, e.id)];
    if (readers.length === 0) return lines.push(`${pad}   nobody listens`);
    const async = projectionsOf(m, e.id).some((x) => ctx.props(x).consistency === "eventual") || reactorsOf(m, e.id).length > 0;
    if (async) lines.push(`${pad}   ~ eventual from here: what follows happens after the caller has its answer`);
    for (const p of projectionsOf(m, e.id)) projection(p, `${pad}   `);
    for (const pm of reactorsOf(m, e.id)) processManager(pm, `${pad}   `);
  };

  const projection = (p: Element, pad: string) => {
    touched.add(p.id);
    const pp = ctx.props(p);
    const stores = storesOf(m, p.id);
    for (const s of stores) touched.add(s.id);
    lines.push(`${pad}-> ${p.id} updates (${pp.consistency}${pp.idempotent ? ", idempotent" : ", NOT idempotent"})${stores.length ? `, saved in ${names(stores)}` : ""}`);
    for (const q of servesOf(m, p.id)) {
      touched.add(q.id);
      const qp = ctx.props(q);
      const askers = askersOf(m, q.id);
      const ryw = qp.consistency === "read-your-writes" && pp.consistency === "eventual";
      lines.push(`${pad}   serves ${q.id}${askers.length ? ` to ${names(askers)}` : ""}${ryw ? "  !! promises read-your-writes on an eventual read model" : ""}`);
    }
  };

  const processManager = (pm: Element, pad: string) => {
    touched.add(pm.id);
    const pp = ctx.props(pm);
    lines.push(`${pad}-> ${pm.id} reacts (compensates=${pp.compensates}, deadline=${pp.deadline ?? "none"})`);
    if (seen.has(pm.id)) return lines.push(`${pad}   (already traced above)`);
    seen.add(pm.id);
    for (const next of issuedBy(m, pm.id)) command(next, `${pad}   `, "issues ");
  };

  const issuers = issuersOf(m, c.id);
  lines.push(`trace ${c.id}${issuers.length ? ` issued by ${names(issuers)}` : ""}`);
  command(c, "  ");

  const onPath = findings.filter((f) => !f.rule.startsWith("reliability.") && touched.has(f.subjects[0]!) && f.severity !== "info");
  lines.push(onPath.length ? `${onPath.length} problem(s) on this path:` : "no problems on this path");
  for (const f of onPath) lines.push(`  ${f.severity === "error" ? "E" : "W"} ${f.rule} ${f.message}`);
  return lines.join("\n");
};

export const tools: ToolSpec[] = [
  {
    name: "cqrs_trace",
    description:
      "CQRS only. Follow one command end to end: who issues it, the aggregate that decides, where it is saved, the events it emits and where they are " +
      "published, the projections and queries they update, the process managers they trigger and their next commands. Marks where the flow turns " +
      "eventual and lists the problems on the path. Use it instead of chaining model_get calls when the question is 'what happens when ...'.",
    input: { command: z.string().describe("Command id."), model: z.string().optional() },
    readOnly: true,
    run: async (a, { workspace: ws }) => {
      try {
        const m = await ws.model(a.model as string | undefined);
        const reg: Registry = ws.registry;
        return { text: traceCommand(m, reg.ruleCtx, a.command as string, reg.validate(m)) };
      } catch (e) {
        if (e instanceof OpError) return { text: e.message, isError: true };
        throw e;
      }
    },
  },
];
