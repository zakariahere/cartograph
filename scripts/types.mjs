// Writes the .d.ts files of the packages other code installs from npm into packages/<name>/dist,
// next to the built index.js. The sources import "./x.ts"; a published declaration says "./x.js",
// which every TypeScript resolution mode maps to x.d.ts.
//   node scripts/types.mjs [package ...]
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ALL = ["core", "addon-reliability", "addon-kafka", "addon-mongo", "addon-cqrs", "addon-agents"];
const names = process.argv.length > 2 ? process.argv.slice(2) : ALL;
const tsc = resolve("node_modules/typescript/bin/tsc");

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

for (const name of names) {
  const pkg = resolve("packages", name);
  const config = join(pkg, "tsconfig.types.json");
  writeFileSync(
    config,
    JSON.stringify({
      extends: "../../tsconfig.json",
      compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: "src", outDir: "dist", lib: ["ES2023"] },
      include: ["src"],
    }),
  );
  try {
    execFileSync(process.execPath, [tsc, "-p", config], { stdio: "inherit" });
  } finally {
    rmSync(config);
  }
  for (const f of walk(join(pkg, "dist")).filter((f) => f.endsWith(".d.ts"))) {
    const src = readFileSync(f, "utf8");
    const out = src.replace(/(from\s+["']|import\(\s*["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3");
    if (out !== src) writeFileSync(f, out);
  }
  console.log(`types: packages/${name}/dist`);
}
