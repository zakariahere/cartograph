import { OpError, type ToolSpec } from "@cartograph/core";
import { z } from "zod";
import { budgetText } from "./budget.ts";
import { topAgents } from "./graph.ts";

/**
 * Why an agents tool at all: "how slow and how expensive can this agent get?" depends on the
 * pattern (a ReAct loop pays an LLM call per step, ReWOO pays two), the cap, the runtime's
 * defaults and every timeout on the way down through inner agents. That is a walk no generic
 * tool does, and the answer that matters is one number against a budget.
 */
export const tools: ToolSpec[] = [
  {
    name: "agents_budget",
    description:
      "Agents only. Worst case of one request to an agent: LLM calls, tool calls, memory calls and latency, worked out from its pattern " +
      "(react, rewoo, reasoning, router, sequential, parallel), its loop cap, its runtime's defaults (runtime=nat) and the timeouts of " +
      "everything it can call, inner agents included. Compares it with the agent's latency-budget and names the gaps. " +
      "Without an agent id, reports every top-level agent.",
    input: { agent: z.string().optional().describe("Agent id. Absent: every agent no other agent calls."), model: z.string().optional() },
    readOnly: true,
    run: async (a, { workspace: ws }) => {
      const m = await ws.model(a.model as string | undefined);
      const ctx = ws.registry.ruleCtx;
      try {
        const ids = a.agent !== undefined ? [a.agent as string] : topAgents(m).map((x) => x.id);
        if (ids.length === 0) return { text: "no agents in this model" };
        return { text: ids.map((id) => budgetText(m, ctx, id)).join("\n\n") };
      } catch (e) {
        if (e instanceof OpError) return { text: e.message, isError: true };
        throw e;
      }
    },
  },
];
