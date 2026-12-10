// Measures what phase 1 promised to report, against the bundled server over stdio:
//   - output size of each tool on the example model, next to pretty JSON of the same data
//   - startup time to the first answered request
//   - RSS idle (before any model is loaded) and after loading the example
// Writes docs/measurements.md.   npm run build; node scripts/measure.mjs
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HEAP_MB = 96;
const tokens = (s) => Math.ceil(s.length / 4); // estimate: ~4 characters per token for this kind of text
const rssMB = (pid) => {
  const out = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: "utf8" });
  return (Number(out.trim()) / 1024 / 1024).toFixed(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const t0 = performance.now();
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [`--max-old-space-size=${HEAP_MB}`, ...(process.env.NODE_EXTRA ? process.env.NODE_EXTRA.split(" ") : []), "dist/cartograph.mjs", "--root", "."],
  env: { ...process.env, CARTOGRAPH_AUTHOR: "measure" },
  stderr: "ignore",
});
const client = new Client({ name: "measure", version: "1" });
await client.connect(transport);
const tools = await client.listTools();
const startupMs = Math.round(performance.now() - t0);
await sleep(1500);
const rssIdle = rssMB(transport.pid);

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return r.content.map((c) => c.text).join("\n");
};

// what the tools answer
const outputs = {
  "model_outline()": await call("model_outline"),
  "model_get(orders, depth=1)": await call("model_get", { id: "orders" }),
  "model_query(edge=consumes, to=orders)": await call("model_query", { edge: "consumes", to: "orders" }),
  "model_query(kind=topic, where rf=3)": await call("model_query", { kind: "topic", where: { rf: 3 } }),
  "model_diff(sinceVersion=24)": await call("model_diff", { sinceVersion: 24 }),
  "model_validate()": await call("model_validate"),
  "kafka_check_ordering(orders)": await call("kafka_check_ordering", { topic: "orders" }),
};
await sleep(1500);
const rssLoaded = rssMB(transport.pid);
const toolListChars = JSON.stringify(tools.tools).length;
await client.close();

// floor: an empty Node process doing nothing, same flags
const bare = spawn(process.execPath, [`--max-old-space-size=${HEAP_MB}`, "-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
await sleep(1500);
const rssBare = rssMB(bare.pid);
bare.kill();

// the same data as pretty JSON, the usual alternative
const lines = readFileSync("docs/architecture/shop.cg.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const els = lines.filter((l) => l.t === "el");
const edges = lines.filter((l) => l.t === "edge");
const pretty = (v) => JSON.stringify(v, null, 2);
const near = (id) => edges.filter((e) => e.from === id || e.to === id);
const jsonEquivalent = {
  "model_outline()": pretty(els.map(({ id, kind, name, group }) => ({ id, kind, name, group }))),
  "model_get(orders, depth=1)": pretty({
    element: els.find((e) => e.id === "orders"),
    neighbours: near("orders").map((e) => ({ edge: e, element: els.find((x) => x.id === (e.from === "orders" ? e.to : e.from)) })),
  }),
  "model_query(edge=consumes, to=orders)": pretty(edges.filter((e) => e.kind === "kafka.consumes" && e.to === "orders").map((e) => els.find((x) => x.id === e.from))),
  "model_query(kind=topic, where rf=3)": pretty(els.filter((e) => e.kind === "kafka.topic" && e.props?.["replication.factor"] === 3)),
  "model_diff(sinceVersion=24)": null,
  "model_validate()": null,
  "kafka_check_ordering(orders)": null,
};
const wholeModel = pretty({ elements: els, edges });

const rows = Object.entries(outputs).map(([k, v]) => {
  const j = jsonEquivalent[k];
  return `| \`${k}\` | ${v.length} | ~${tokens(v)} | ${j ? `${j.length} (~${tokens(j)})` : "-"} | ${j ? `${Math.round((1 - v.length / j.length) * 100)}%` : "-"} |`;
});

const md = `# Measurements

Measured on ${new Date().toISOString().slice(0, 10)} against \`dist/cartograph.mjs\` over stdio, on the example model \`shop\`
(${els.length} elements, ${edges.length} edges), Node ${process.version}, Windows. Rerun with \`npm run build; node scripts/measure.mjs\`.

## Output size per tool

Tokens are an estimate (characters / 4), not a tokenizer count. "Pretty JSON" is the same data as
\`JSON.stringify(x, null, 2)\`, the shape most MCP servers answer with.

| Call | Characters | Tokens (est.) | Pretty JSON, chars (tokens) | Saved |
| --- | ---: | ---: | ---: | ---: |
${rows.join("\n")}

For scale: the whole model as pretty JSON is ${wholeModel.length} characters (~${tokens(wholeModel)} tokens), and the
tool list Claude loads once (${tools.tools.length} tools with schemas) is ${toolListChars} characters (~${tokens(JSON.stringify(tools.tools))} tokens).

## Memory and startup

| What | Value |
| --- | ---: |
| Heap cap | \`--max-old-space-size=${HEAP_MB}\` |
| Startup to first answered request (spawn, load, \`tools/list\`) | ${startupMs} ms |
| RSS of an empty Node process, for reference | ${rssBare} MB |
| RSS idle (server up, no model loaded) | ${rssIdle} MB |
| RSS after loading the example and answering ${Object.keys(outputs).length} calls | ${rssLoaded} MB |

RSS is the Windows working set (\`Get-Process\`). Cartograph itself costs the difference to the empty
Node process; the rest is the Node runtime. \`--max-semi-space-size=1\` or \`--lite-mode\` save another 3 to 6 MB and
were not worth a slower path for now.

## Outputs

${Object.entries(outputs)
  .map(([k, v]) => `### \`${k}\`\n\n\`\`\`\n${v}\n\`\`\``)
  .join("\n\n")}
`;
writeFileSync("docs/measurements.md", md);
console.log(md.split("## Outputs")[0]);
