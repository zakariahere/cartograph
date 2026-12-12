// Starts the built server the way Claude Code does (plain node, stdio) on this repo and checks that
// every add-on cartograph.json enables was loaded from its package and answers. Tests run the
// TypeScript sources; this runs what ships: dist/cartograph.mjs and packages/*/dist.
//   npm run build && node scripts/smoke.mjs
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const config = JSON.parse(readFileSync("cartograph.json", "utf8"));
const enabled = Array.isArray(config.addons) ? config.addons : Object.keys(config.addons);

const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/cartograph.mjs", "--root", ".", "--no-ui"], stderr: "pipe" });
let log = "";
transport.stderr?.on("data", (d) => (log += d));
const client = new Client({ name: "smoke", version: "1" });
const fail = (why) => {
  console.error(`smoke: ${why}\n--- server log ---\n${log}`);
  process.exit(1);
};

const t0 = Date.now();
await client.connect(transport).catch((e) => fail(`the server did not start: ${e.message}`));
const { tools } = await client.listTools();
const ms = Date.now() - t0;

if (!log.includes(`add-ons ${enabled.join(",")}`)) fail(`expected the add-ons ${enabled.join(",")} to load`);
// Every add-on that ships a tool names it "<id>_…": seeing one proves its package was imported.
const own = (id) => tools.filter((t) => t.name.startsWith(`${id}_`)).map((t) => t.name);
const withTools = enabled.filter((id) => own(id).length);
if (withTools.length < enabled.length) fail(`no tools from ${enabled.filter((id) => !own(id).length).join(", ")}`);

const r = await client.callTool({ name: "reliability_score", arguments: { model: "insurance" } });
const text = r.content.map((c) => c.text).join("\n");
if (r.isError || !/flow\(s\), worst first/.test(text)) fail(`reliability_score did not grade the insurance flows:\n${text}`);

console.log(`smoke: ok in ${ms} ms, ${tools.length} tools, add-ons ${withTools.map((id) => `${id} (${own(id).join(", ")})`).join("; ")}`);
await client.close();
