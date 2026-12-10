// Starts Cartograph over stdio and serves a local Excalidraw viewer of a model.
// Every page load asks the server for a fresh export_excalidraw, so edits made through
// the tools (by you or by Claude) show up on reload.
//   npm run build; node scripts/view.mjs [model] [--port 8765]
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
const portAt = args.indexOf("--port");
const port = portAt >= 0 ? Number(args[portAt + 1]) : 8765;
const model = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--port") ?? "shop";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--max-old-space-size=96", "dist/cartograph.mjs", "--root", "."],
  stderr: "inherit",
});
const client = new Client({ name: "viewer", version: "1" });
await client.connect(transport);

const exportScene = async () => {
  const r = await client.callTool({ name: "export_excalidraw", arguments: { model } });
  const text = r.content.map((c) => c.text).join("\n");
  if (r.isError) throw new Error(text);
  const path = text.match(/^wrote (\S+)/)[1];
  return { summary: text, scene: readFileSync(path, "utf8") };
};

// Excalidraw itself, from a CDN, opened on the exported scene. Read-only view of the model.
const page = `<!doctype html><html><head><meta charset="utf-8"><title>Cartograph · ${model}</title>
<link rel="stylesheet" href="https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/prod/index.css">
<style>html,body,#app{margin:0;height:100%;font-family:system-ui}</style></head><body><div id="app"></div>
<script type="module">
import React from "https://esm.sh/react@19.1.0";
import { createRoot } from "https://esm.sh/react-dom@19.1.0/client";
import { Excalidraw } from "https://esm.sh/@excalidraw/excalidraw@0.18.0?deps=react@19.1.0,react-dom@19.1.0";
const data = await fetch("/scene").then((r) => r.json());
createRoot(document.getElementById("app")).render(
  React.createElement(Excalidraw, {
    initialData: { elements: data.elements, appState: { ...data.appState, viewModeEnabled: true }, scrollToContent: true },
  }),
);
</script></body></html>`;

createServer(async (req, res) => {
  try {
    if (req.url === "/scene") {
      const { scene, summary } = await exportScene();
      process.stderr.write(`[viewer] ${summary}\n`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(scene);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page);
  } catch (e) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(e.message ?? e));
  }
}).listen(port, "127.0.0.1", () => process.stderr.write(`[viewer] http://127.0.0.1:${port}/ · model ${model}\n`));
