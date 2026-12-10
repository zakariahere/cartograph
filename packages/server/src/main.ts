import { Workspace } from "@cartograph/core";
import { createServer } from "@cartograph/mcp";
import { exportTool } from "@cartograph/render-excalidraw";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AVAILABLE_ADDONS } from "./addons.ts";

/**
 * Cartograph over stdio. stdout carries the protocol, so everything else goes to stderr.
 *   node dist/cartograph.mjs [--root <workspace>]
 * The workspace defaults to the current directory, which is the project when Claude Code starts it.
 */
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const main = async () => {
  const root = arg("--root") ?? process.env.CARTOGRAPH_ROOT ?? process.cwd();
  const workspace = await Workspace.open(root, AVAILABLE_ADDONS);
  const server = createServer({
    workspace,
    author: process.env.CARTOGRAPH_AUTHOR ?? "claude",
    extraTools: [exportTool],
    version: "0.1.0",
  });
  await server.connect(new StdioServerTransport());
  process.stderr.write(`[cartograph] ready · root ${workspace.root} · add-ons ${workspace.config.addons.join(",") || "none"}\n`);
};

main().catch((e) => {
  process.stderr.write(`[cartograph] failed to start: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
