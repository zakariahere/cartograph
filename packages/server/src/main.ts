import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "@cartograph/core";
import { createServer } from "@cartograph/mcp";
import { exportTool } from "@cartograph/render-excalidraw";
import { Hub, type LiveUi, liveTools, startLiveUi } from "@cartograph/web";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AVAILABLE_ADDONS } from "./addons.ts";

/**
 * Cartograph: the MCP server over stdio, and the live web view in the same process.
 *   node dist/cartograph.mjs [--root <workspace>] [--ui-port 7420] [--no-ui] [--ui-only] [--open [model]]
 * stdout carries the protocol, so everything else goes to stderr.
 * The workspace defaults to the current directory, which is the project when Claude Code starts it.
 */
const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v && !v.startsWith("--") ? v : undefined;
};
const flag = (name: string): boolean => argv.includes(name);

const DEFAULT_UI_PORT = 7420;
const here = dirname(fileURLToPath(import.meta.url));

/** The built app sits next to the bundle (dist/web); from source it is dist/web at the repo root. */
const assetsDir = (): string => {
  const bundled = join(here, "web");
  return existsSync(bundled) ? bundled : join(here, "../../../dist/web");
};

const openBrowser = (url: string) => {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", '""', `"${url}"`]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true, windowsVerbatimArguments: process.platform === "win32" }).unref();
};

const main = async () => {
  const root = arg("--root") ?? process.env.CARTOGRAPH_ROOT ?? process.cwd();
  const uiOff = flag("--no-ui") || process.env.CARTOGRAPH_UI === "off";
  const uiOnly = flag("--ui-only");
  const hub = new Hub();
  const workspace = await Workspace.open(root, AVAILABLE_ADDONS, hub);

  let ui: LiveUi | undefined;
  if (!uiOff) {
    const port = Number(arg("--ui-port") ?? process.env.CARTOGRAPH_UI_PORT ?? DEFAULT_UI_PORT);
    ui = await startLiveUi({ workspace, hub, assets: assetsDir(), port });
    process.stderr.write(`[cartograph] live view ${ui.url}\n`);
    if (flag("--open")) openBrowser(ui.link(arg("--open")));
  }
  if (uiOnly) {
    if (!ui) throw new Error("--ui-only and --no-ui together leave nothing to run");
    process.stderr.write(`[cartograph] ui only · root ${workspace.root} · Ctrl+C to stop\n`);
    return;
  }

  const server = createServer({
    workspace,
    author: process.env.CARTOGRAPH_AUTHOR ?? "claude",
    extraTools: [exportTool, ...liveTools(() => ui, hub)],
    version: "0.2.0",
  });
  await server.connect(new StdioServerTransport());
  // the host closing stdin means the session ended: stop the web view with it
  process.stdin.on("end", () => void ui?.close().finally(() => process.exit(0)));
  process.stderr.write(`[cartograph] ready · root ${workspace.root} · add-ons ${workspace.config.addons.join(",") || "none"}\n`);
};

main().catch((e) => {
  process.stderr.write(`[cartograph] failed to start: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
