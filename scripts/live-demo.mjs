// Plays what a Claude session does, against the running live view, so you can watch it react:
// points at a finding, fixes it, then puts the model back as it was.
//   npm run build; npm run view   (in one terminal)
//   npm run demo                  (in another)
// It talks to its own Cartograph over stdio, the way Claude Code does. The view picks the
// changes up from the snapshot on disk; the pointing goes through the view's own process,
// so it shows only when this script is the one serving the view (pass --serve).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const serve = process.argv.includes("--serve");
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/cartograph.mjs", "--root", ".", ...(serve ? [] : ["--no-ui"])],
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

if (serve) {
  console.log(await call("view_url", { model: "shop" }));
  await pause(4000);
}
await call("model_highlight", { model: "shop", ids: ["iot-gw", "iot-telemetry"] });
await pause(3500);
await call("model_upsert", { model: "shop", items: [{ id: "iot-gw", kind: "producer", name: "IoT gateway", group: "iot", props: { acks: "all", critical: true, "key.strategy": "deviceId" } }] });
await pause(4500);
await call("model_highlight", { model: "shop", ids: [] });
await call("model_upsert", { model: "shop", items: [{ id: "iot-gw", kind: "producer", name: "IoT gateway", group: "iot", props: { acks: "1", critical: true, "key.strategy": "deviceId" } }] });
await client.close();
