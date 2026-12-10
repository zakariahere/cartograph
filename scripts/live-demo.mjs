// Plays what a Claude session does, against the running live view, so you can watch it join the room:
// its cursor reads the IoT gateway, it points, leaves a comment, fixes the finding, answers, then
// puts the model (and the comment file) back as they were.
//   npm run build; npm run view   (in one terminal, then open the view in two windows)
//   npm run demo                  (in another; --keep leaves the fix and the comment in place)
// It talks to its own Cartograph over stdio, the way Claude Code does. That process finds the view
// already serving this workspace and joins its room, so Claude's cursor, pointing and comments
// show up there. Without a running view it serves one itself.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const keep = process.argv.includes("--keep");
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const COMMENTS = "docs/architecture/shop.comments.jsonl";
const before = existsSync(COMMENTS) ? readFileSync(COMMENTS, "utf8") : undefined;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/cartograph.mjs", "--root", "."],
  env: { ...process.env, CARTOGRAPH_AUTHOR: "claude" },
  stderr: "inherit",
});
const client = new Client({ name: "live-demo", version: "1" });
await client.connect(transport);

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map((c) => c.text).join("\n");
  console.log(`\n> ${name} ${JSON.stringify(args)}\n${text}`);
  if (r.isError) throw new Error(text);
  return text;
};
const threadId = (text) => JSON.parse(text.split(" ")[0]);

const gw = (acks) => ({ id: "iot-gw", kind: "kafka.producer", name: "IoT gateway", group: "iot", props: { acks, critical: true, "key.strategy": "deviceId" } });

await call("view_url", { model: "shop" });
await pause(2500);
await call("model_outline", { model: "shop", scope: "iot" });
await pause(2500);
await call("model_get", { model: "shop", id: "iot-gw" });
await pause(2500);
await call("comment_list", { model: "shop", on: "iot-gw" });
await pause(1500);
await call("model_highlight", { model: "shop", ids: ["iot-gw", "iot-telemetry"] });
await pause(3500);
const t = threadId(
  await call("comment_add", {
    model: "shop",
    on: "iot-gw",
    text: "acks=1 on a critical producer: a leader failover silently drops records the gateway was told were written. Moving it to acks=all.",
  }),
);
await pause(3000);
await call("model_upsert", { model: "shop", items: [gw("all")] });
await pause(3000);
await call("comment_add", { model: "shop", replyTo: t, text: "Done in this version: acks=all, so kafka.critical-durability is gone. Resolving." });
await call("comment_resolve", { model: "shop", thread: t });
await pause(2500);
await call("model_validate", { model: "shop", scope: "iot" });
await pause(3000);
await call("model_highlight", { model: "shop", ids: [] });

if (!keep) {
  await call("model_upsert", { model: "shop", items: [gw("1")] });
  if (before === undefined) rmSync(COMMENTS, { force: true });
  else writeFileSync(COMMENTS, before);
  console.log(`\nput shop and ${COMMENTS} back as they were (--keep to leave them)`);
}
await client.close();
