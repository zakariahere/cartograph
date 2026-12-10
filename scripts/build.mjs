// Bundles the server into one ESM file that Claude Code launches with plain `node`.
import { build } from "esbuild";

await build({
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
});
