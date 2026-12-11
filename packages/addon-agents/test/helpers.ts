import { type Model, type Op, type Props, type Registry, type Value, applyOp, emptyModel } from "@cartograph/core";

/** Every op is schema-checked like a real write, so tests cannot build an invalid model. */
export const build = (r: Registry, ...ops: Op[]): Model =>
  ops.reduce((m, op) => {
    const errs = r.validateOp(m, op);
    if (errs.length) throw new Error(errs.join("; "));
    return applyOp(m, op);
  }, emptyModel("t"));

export const put = (id: string, kind: string, props: Props = {}): Op => ({ op: "put", id, kind: `agents.${kind}`, name: id, props });
export const link = (from: string, kind: string, to: string, props: Props = {}): Op => ({ op: "link", id: `${from}>agents.${kind}>${to}`, kind: `agents.${kind}`, from, to, props });

/** A ReAct agent with a model and one read tool: the smallest healthy shape. An undefined prop drops a default. */
export const react = (id: string, props: Record<string, Value | undefined> = {}): Op[] => [
  put(id, "agent", Object.fromEntries(Object.entries({ pattern: "react", "max-tool-calls": 8, ...props }).filter(([, v]) => v !== undefined)) as Props),
  link(id, "uses_llm", "llm"),
  link(id, "uses_tool", "lookup"),
];
export const base = [put("llm", "llm", { provider: "nim", timeout: "30s", retries: 1 }), put("lookup", "tool", { effect: "read", timeout: "2s" })];

