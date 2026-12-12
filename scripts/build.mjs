// Bundles the server into one ESM file that Claude Code launches with plain `node`,
// the web app into dist/web, which that same process serves, and the core and every add-on
// into packages/<name>/dist, because the server loads add-ons by name at start.
//   node scripts/build.mjs [--web] [--server] [--packages] [--watch]
import { mkdir, rm, writeFile } from "node:fs/promises";
import { build, context } from "esbuild";

const argv = process.argv.slice(2);
const only = (f) => argv.length === 0 || argv.includes(f) || (argv.length === 1 && argv[0] === "--watch");
const watch = argv.includes("--watch");

/**
 * The packages a host shares with the add-ons it loads at run time. They stay out of the server
 * bundle so there is one copy of each: one core (an add-on's OpError is the host's OpError) and
 * one zod (schema descriptions live in its registry).
 */
const SHARED = ["@cartograph/core", "zod"];

/** The core and the add-ons, each its own ESM module that imports its dependencies by name. */
const PACKAGES = ["core", "addon-reliability", "addon-kafka", "addon-mongo", "addon-cqrs", "addon-agents"];
const pkg = (name) => ({
  entryPoints: [`packages/${name}/src/index.ts`],
  outfile: `packages/${name}/dist/index.js`,
  bundle: true,
  packages: "external",
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: "linked",
  legalComments: "none",
  conditions: ["source"],
  logLevel: "warning",
});

const server = {
  entryPoints: ["packages/server/src/main.ts"],
  external: SHARED,
  conditions: ["source"],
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
  conditions: ["source"],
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
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 -60 220 220"><rect x="-10" y="-60" width="220" height="220" rx="40" fill="#0b1018"/><path d="M0 0h112L98 18H13Z M123 0h45c30 0 38 32 17 45 26 14 16 55-17 55H44l16-20h104c17 0 17-23 0-23H80l16-20h66c14 0 14-19 0-19h-53Z" fill="#f5f7fb"/><path d="M68 24h25L34 100H9Z" fill="#0875ff"/></svg>',
)}">
<link rel="stylesheet" href="/app.css">
<script>document.documentElement.dataset.brandTheme = localStorage.getItem("cartograph.theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")</script>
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
  if (only("--packages")) for (const n of PACKAGES) ctxs.push(await context(pkg(n)));
  if (only("--web")) ctxs.push(await context(web));
  if (only("--server")) ctxs.push(await context(server));
  await Promise.all(ctxs.map((c) => c.watch()));
} else {
  if (only("--packages")) await Promise.all(PACKAGES.map((n) => build(pkg(n))));
  if (only("--server")) await build(server);
  if (only("--web")) await build(web);
}
