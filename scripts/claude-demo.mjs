// "Claude in the room" without an API key: copies the shop example to a throwaway workspace, starts
// the scripted Claude API (scripts/claude-replay.mjs) and a Cartograph view against it, and opens
// the page. Ask anything in the prompt bar: the replay always adds the same refunds flow.
// Nothing here touches this repo's models. Ctrl+C stops both processes and deletes the copy.
//
//   npm run demo:claude            (after npm run build)
//   npm run demo:local             the same session through the OpenAI-compatible provider plugin
//   node scripts/claude-demo.mjs [--openai [--whole]] [--ui-port 7466] [--api-port 7467] [--speed 1] [--no-open]
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const uiPort = opt("--ui-port", "7466");
const apiPort = opt("--api-port", "7467");
const speed = opt("--speed", "1");
const openai = argv.includes("--openai");

const server = join(repo, "dist", "cartograph.mjs");
if (!existsSync(server)) {
  process.stderr.write("dist/cartograph.mjs is missing: run npm run build first.\n");
  process.exit(1);
}

const ws = mkdtempSync(join(tmpdir(), "cartograph-claude-demo-"));
mkdirSync(join(ws, "docs", "architecture"), { recursive: true });
cpSync(join(repo, "cartograph.json"), join(ws, "cartograph.json"));
cpSync(join(repo, "docs", "architecture", "shop.cg.jsonl"), join(ws, "docs", "architecture", "shop.cg.jsonl"));

const children = [];
const run = (args, env = {}) => {
  const merged = { ...process.env, ...env };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  const child = spawn(process.execPath, args, { cwd: repo, stdio: ["ignore", "inherit", "inherit"], env: merged });
  children.push(child);
  child.on("exit", (code) => {
    if (!stopping) {
      process.stderr.write(`[claude-demo] ${args[0]} exited (${code}), stopping.\n`);
      stop();
    }
  });
  return child;
};

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill();
  setTimeout(() => {
    rmSync(ws, { recursive: true, force: true });
    process.exit(0);
  }, 300);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

run([join(repo, "scripts", "claude-replay.mjs"), "--port", apiPort, "--speed", speed, ...(argv.includes("--whole") ? ["--whole"] : [])]);
run([server, "--root", ws, "--ui-only", "--ui-port", uiPort, ...(argv.includes("--no-open") ? [] : ["--open", "shop"])], {
  // Only this child sees these: the real key, if you have one, is never sent to the replay.
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${apiPort}`,
  ANTHROPIC_API_KEY: "replay",
  ANTHROPIC_AUTH_TOKEN: undefined,
  ANTHROPIC_PROFILE: undefined,
  CARTOGRAPH_ASSISTANT_API_KEY: undefined,
  ...(openai
    ? { CARTOGRAPH_ASSISTANT_PROVIDER: "openai", CARTOGRAPH_ASSISTANT_BASE_URL: `http://127.0.0.1:${apiPort}/v1`, CARTOGRAPH_ASSISTANT_MODEL: "qwen4:35b-a3b" }
    : { CARTOGRAPH_ASSISTANT_PROVIDER: "anthropic" }),
});
process.stderr.write(`[claude-demo] workspace copy in ${ws}\n[claude-demo] press C in the page, ask anything, watch it draw. Ctrl+C to stop.\n`);
