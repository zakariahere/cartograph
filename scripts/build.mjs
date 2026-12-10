// Bundles the server into one ESM file that Claude Code launches with plain `node`,
// and the web app into dist/web, which that same process serves.
//   node scripts/build.mjs [--web] [--server] [--watch]
import { mkdir, rm, writeFile } from "node:fs/promises";
import { build, context } from "esbuild";

const argv = process.argv.slice(2);
const only = (f) => argv.length === 0 || argv.includes(f) || (argv.length === 1 && argv[0] === "--watch");
const watch = argv.includes("--watch");

const server = {
  entryPoints: ["packages/server/src/main.ts"],
  outfile: "dist/cartograph.mjs",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  minify: true,
  sourcemap: "linked",
  legalComments: "none",
  // some bundled CJS deps call require(); give ESM a require
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "info",
};

const web = {
  entryPoints: { app: "packages/web/app/main.tsx" },
  outdir: "dist/web",
  bundle: true,
  platform: "browser",
  target: ["chrome120", "firefox120", "safari17"],
  format: "esm",
  jsx: "automatic",
  minify: !watch,
  sourcemap: "linked",
  legalComments: "none",
  loader: { ".woff2": "file", ".woff": "file" },
  assetNames: "assets/[name]-[hash]",
  define: { "process.env.NODE_ENV": JSON.stringify(watch ? "development" : "production") },
  logLevel: "info",
};

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cartograph</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="1" y="1" width="30" height="30" rx="7" fill="#0b1018"/><path d="M9 10H23L9 22H23" fill="none" stroke="#315cfd" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round"/></svg>',
)}">
<link rel="stylesheet" href="/app.css">
<script>document.documentElement.dataset.theme = localStorage.getItem("cartograph.theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")</script>
</head>
<body>
<div id="root"></div>
<script type="module" src="/app.js"></script>
</body>
</html>
`;

if (only("--web")) {
  await rm("dist/web", { recursive: true, force: true });
  await mkdir("dist/web", { recursive: true });
  await writeFile("dist/web/index.html", page);
}

if (watch) {
  const ctxs = [];
  if (only("--web")) ctxs.push(await context(web));
  if (only("--server")) ctxs.push(await context(server));
  await Promise.all(ctxs.map((c) => c.watch()));
} else {
  if (only("--server")) await build(server);
  if (only("--web")) await build(web);
}
