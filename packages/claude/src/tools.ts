import type Anthropic from "@anthropic-ai/sdk";
import type { ToolSpec } from "@cartograph/core";
import { z } from "zod";

/**
 * The same tools Claude Code gets over MCP, handed to the Claude API directly: one ToolSpec list,
 * two ways in. Their arguments stream (eager input streaming), which is what lets the page draw an
 * element the moment its id and kind are written. The server no longer checks streamed input, so
 * every call is checked here against the tool's own schema before it runs.
 */
export interface ApiTool {
  readonly spec: ToolSpec;
  readonly schema: z.ZodType<Record<string, unknown>>;
  readonly param: Anthropic.Beta.BetaTool;
}

export const toApiTools = (specs: readonly ToolSpec[]): ApiTool[] => {
  const seen = new Set<string>();
  return specs
    .filter((s) => !seen.has(s.name) && seen.add(s.name))
    .map((spec) => {
      const schema = z.object(spec.input);
      // "input": a field with a default is optional for the caller, as it is over MCP
      const { $schema: _, ...json } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
      return {
        spec,
        schema: schema as unknown as z.ZodType<Record<string, unknown>>,
        param: {
          name: spec.name,
          description: spec.description,
          input_schema: { ...json, type: "object" } as Anthropic.Beta.BetaTool.InputSchema,
          eager_input_streaming: true,
        },
      };
    });
};

/** Why a streamed input does not fit its tool, in words Claude can act on. */
export const describeIssues = (e: z.ZodError): string =>
  e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");

/** What a call is about to change, for the cursor: ids named in its (possibly partial) input. */
export const idsIn = (input: unknown): string[] => {
  const out: string[] = [];
  const walk = (v: unknown, key?: string) => {
    if (typeof v === "string") {
      if (key === "id" || key === "from" || key === "to" || key === "ids" || key === "on") out.push(v);
    } else if (Array.isArray(v)) for (const x of v) walk(x, key);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(input);
  return [...new Set(out.filter((s) => s.length > 0))];
};
