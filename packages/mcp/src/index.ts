import type { ToolSpec, Workspace } from "@cartograph/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { coreTools } from "./tools.ts";

export { coreTools } from "./tools.ts";

export const INSTRUCTIONS = [
  "Cartograph holds software designs as typed models (elements, edges, groups) stored as text in Git.",
  "Read in layers: model_outline first, then model_get or model_query for detail. Never ask for everything.",
  "Write with model_upsert, model_link and model_remove; each call is one transaction checked against the add-on schemas.",
  "Run model_validate to get findings from the enabled add-ons' rules.",
  "Output is a compact line format: '<id> <kind> [\"name\"] key=value ...'.",
].join(" ");

export interface ServerOptions {
  readonly workspace: Workspace;
  readonly author: string;
  /** Generic tools outside the core list, e.g. exporters. */
  readonly extraTools?: readonly ToolSpec[];
  readonly version?: string;
}

/** Builds the MCP server: core tools, extra tools, and the tools of enabled add-ons only. */
export const createServer = (opts: ServerOptions): McpServer => {
  const server = new McpServer({ name: "cartograph", version: opts.version ?? "0.1.0" }, { instructions: INSTRUCTIONS });
  const ctx = { workspace: opts.workspace, author: opts.author };
  const tools = [...coreTools, ...(opts.extraTools ?? []), ...opts.workspace.registry.tools];
  for (const t of tools) {
    server.registerTool(
      t.name,
      {
        description: t.description,
        inputSchema: t.input,
        annotations: { readOnlyHint: t.readOnly ?? false, destructiveHint: false, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => {
        try {
          const out = await t.run(args, ctx);
          return { content: [{ type: "text" as const, text: out.text }], ...(out.isError ? { isError: true } : {}) };
        } catch (e) {
          process.stderr.write(`[cartograph] ${t.name} failed: ${e instanceof Error ? e.stack : String(e)}\n`);
          return { content: [{ type: "text" as const, text: `internal error in ${t.name}: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
        }
      },
    );
  }
  return server;
};
