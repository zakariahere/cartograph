import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Assistant } from "@cartograph/claude";
import { openWorkspace } from "@cartograph/core";
import { INSTRUCTIONS, commentTools, coreTools, createServer } from "@cartograph/mcp";
import { exportTool } from "@cartograph/render-excalidraw";
import { Hub, type LiveUi, RelayChannel, type ViewLink, agentPresence, findRoom, liveTools, startLiveUi } from "@cartograph/web";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ADDONS } from "./addons.ts";
import { authorFor, providerFor } from "./providers.ts";

/**
 * Cartograph: the MCP server over stdio, and the live web view in the same process.
 *   node dist/cartograph.mjs [--root <workspace>] [--ui-port 7420] [--no-ui] [--ui-only] [--open [model]] [--lan]
 * stdout carries the protocol, so everything else goes to stderr.
 * The workspace defaults to the current directory, which is the project when Claude Code starts it.
 *
 * One room per workspace: when another Cartograph process already serves the view of this
 * workspace, this one joins it (Claude's presence is relayed there) instead of opening a second.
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
  const author = process.env.CARTOGRAPH_AUTHOR ?? "claude";
  const room = uiOff ? undefined : await findRoom(root);

  if (room && uiOnly) {
    process.stderr.write(`[cartograph] this workspace is already served at ${room.url}\n`);
    if (flag("--open")) openBrowser(withModel(room.url, arg("--open")));
    return;
  }

  const hub = new Hub();
  const live = room ? new RelayChannel(room) : hub;
  // The add-ons come from the packages cartograph.json names; this server knows none of them.
  const workspace = await openWorkspace(root, ADDONS, live);

  let ui: LiveUi | undefined;
  let view: ViewLink | undefined;
  const agent = agentPresence(workspace, live, author);
  if (room) {
    view = { link: (model, focus) => linkTo(room.url, model, focus), viewers: () => undefined };
    process.stderr.write(`[cartograph] joined the live view at ${room.url}\n`);
  } else if (!uiOff) {
    const port = Number(arg("--ui-port") ?? process.env.CARTOGRAPH_UI_PORT ?? DEFAULT_UI_PORT);
    // The agent in the room: the view's own agent loop, with the tools Claude Code gets over MCP,
    // on the provider cartograph.json names (Claude unless it says otherwise).
    // Only the process that serves the view runs it; a process that joined a room has none.
    const provider = await providerFor(workspace);
    const assistantAuthor = authorFor(provider, author);
    const assistantAgent = assistantAuthor === author ? agent : agentPresence(workspace, hub, assistantAuthor, provider.label);
    const assistant = new Assistant({
      workspace,
      tools: [...coreTools, ...commentTools, ...workspace.registry.tools, ...liveTools(() => view).filter((t) => t.name === "model_highlight")],
      instructions: INSTRUCTIONS,
      author: assistantAuthor,
      provider,
      emit: (event) => hub.send({ type: "claude", event }),
      presence: hub,
      onCall: assistantAgent.onCall,
    });
    if (provider.id !== "anthropic") process.stderr.write(`[cartograph] assistant: ${provider.label} (${provider.model}) via ${provider.id}\n`);
    ui = await startLiveUi({ workspace, hub, assets: assetsDir(), port, lan: flag("--lan"), reservedNames: [...new Set([author, assistantAuthor])], assistant });
    view = ui;
    process.stderr.write(`[cartograph] live view ${ui.url}\n`);
    if (ui.lanUrl) process.stderr.write(`[cartograph] on your network: ${ui.lanUrl}\n`);
    if (flag("--open")) openBrowser(ui.link(arg("--open")));
  }
  if (uiOnly) {
    if (!ui) throw new Error("--ui-only and --no-ui together leave nothing to run");
    process.stderr.write(`[cartograph] ui only · root ${workspace.root} · Ctrl+C to stop\n`);
    const stop = () => void ui!.close().finally(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  const server = createServer({
    workspace,
    author,
    extraTools: [exportTool, ...liveTools(() => view)],
    version: "0.3.0",
    onCall: agent.onCall,
  });
  await server.connect(new StdioServerTransport());
  // the host closing stdin means the session ended: leave the room, stop the web view with it
  process.stdin.on("end", () => {
    agent.leave();
    void (ui?.close() ?? new Promise((r) => setTimeout(r, 200))).finally(() => process.exit(0));
  });
  process.stderr.write(`[cartograph] ready · root ${workspace.root} · add-ons ${workspace.config.addons.join(",") || "none"}\n`);
};

const linkTo = (base: string, model?: string, focus?: readonly string[]) => {
  const u = new URL(base);
  if (model) u.searchParams.set("model", model);
  if (focus?.length) u.searchParams.set("focus", focus.join(","));
  return u.toString();
};
const withModel = (base: string, model?: string) => linkTo(base, model);

main().catch((e) => {
  process.stderr.write(`[cartograph] failed to start: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
