import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type AddOn, type AddOnPackage, ADDON_CONTRACT, type PackageImporter, loadAddOns, openWorkspace, readConfig } from "../src/index.ts";
import { boxes, tmpRoot } from "./fixtures.ts";

/** A made-up add-on that counts what others contribute to its extension point, and takes a bridge option. */
const watcher = (seen: string[]): AddOnPackage<{ watches?: string[] }> => ({
  contract: 1,
  id: "watch",
  options: z.object({ watches: z.array(z.string()).optional() }).strict(),
  create: (o, ctx) => {
    seen.push(...ctx.contributions<string>("watch.target"), ...(o.watches ?? []).map((k) => `option:${k}`));
    return { id: "watch", doc: "Watches.", elementTypes: [], edgeTypes: [], rules: [] };
  },
});
const demo: AddOnPackage = { contract: 1, id: "demo", create: () => boxes, contributes: { "watch.target": "demo.box" } };

const importerOf =
  (pkgs: Record<string, unknown>): PackageImporter =>
  async (name) => {
    if (!(name in pkgs)) throw Object.assign(new Error(`no ${name}`), { code: "ERR_MODULE_NOT_FOUND" });
    return { cartograph: pkgs[name] };
  };

const workspace = (config: unknown) => {
  const root = tmpRoot();
  writeFileSync(join(root, "cartograph.json"), JSON.stringify(config));
  return root;
};

const load = async (config: unknown, pkgs: Record<string, unknown>): Promise<AddOn[]> => {
  const root = workspace(config);
  return loadAddOns(root, await readConfig(root), { packageOf: (id) => `@cartograph/addon-${id}`, importer: importerOf(pkgs) });
};

describe("add-ons loaded by name", () => {
  it("speaks contract 1, and says so as a number add-ons can compare with", () => {
    expect(ADDON_CONTRACT).toBe(1);
  });

  it("takes the list form, and the object form with options, in the order written", async () => {
    const seen: string[] = [];
    const pkgs = { "@cartograph/addon-demo": demo, "@cartograph/addon-watch": watcher(seen) };
    expect((await load({ addons: ["demo", "watch"] }, pkgs)).map((a) => a.id)).toEqual(["demo", "watch"]);
    expect((await load({ addons: { watch: { watches: ["demo.bin"] }, demo: {} } }, pkgs)).map((a) => a.id)).toEqual(["watch", "demo"]);
    expect(seen).toEqual(["demo.box", "demo.box", "option:demo.bin"]);
  });

  it("hands an extension point only what the enabled add-ons contribute", async () => {
    const seen: string[] = [];
    await load({ addons: ["watch"] }, { "@cartograph/addon-demo": demo, "@cartograph/addon-watch": watcher(seen) });
    expect(seen).toEqual([]);
  });

  it("loads a package the config names, but only by npm name", async () => {
    const pkgs = { "acme-boxes": demo };
    expect((await load({ addons: { demo: { package: "acme-boxes" } } }, pkgs)).map((a) => a.id)).toEqual(["demo"]);
    for (const bad of ["../evil", "./x.js", "file:///etc/x", "https://x.test/a.js", "C:/x"])
      await expect(load({ addons: { demo: { package: bad } } }, pkgs)).rejects.toThrow(/not an npm package name/);
  });

  it("refuses an add-on built for another contract, and says which side to update", async () => {
    await expect(load({ addons: ["demo"] }, { "@cartograph/addon-demo": { ...demo, contract: 0 } })).rejects.toThrow(/contract 0.*Update the add-on/);
    await expect(load({ addons: ["demo"] }, { "@cartograph/addon-demo": { ...demo, contract: 2 } })).rejects.toThrow(/contract 2.*Update Cartograph/);
  });

  it("refuses a package that is not an add-on, or is another add-on than the one enabled", async () => {
    await expect(load({ addons: ["demo"] }, { "@cartograph/addon-demo": { hello: 1 } })).rejects.toThrow(/does not export a Cartograph add-on/);
    await expect(load({ addons: ["demo"] }, { "@cartograph/addon-demo": { ...demo, id: "other" } })).rejects.toThrow(/is the add-on "other", enabled here as "demo"/);
  });

  it("checks options with the add-on's own schema, and refuses options nobody asked for", async () => {
    const pkgs = { "@cartograph/addon-demo": demo, "@cartograph/addon-watch": watcher([]) };
    await expect(load({ addons: { watch: { watches: "demo.box" } } }, pkgs)).rejects.toThrow(/add-on "watch": watches/);
    await expect(load({ addons: { watch: { typo: [] } } }, pkgs)).rejects.toThrow(/add-on "watch"/);
    await expect(load({ addons: { demo: { colour: "red" } } }, pkgs)).rejects.toThrow(/"demo" takes no options, got colour/);
  });

  it("refuses ids that are not add-on ids", async () => {
    const root = workspace({ addons: ["Demo!"] });
    await expect(readConfig(root)).rejects.toThrow(/an add-on id/);
  });

  it("says how to install a package that is missing", async () => {
    const root = workspace({ addons: ["nowhere"] });
    const opts = { packageOf: (id: string) => `@cartograph/addon-${id}` };
    await expect(openWorkspace(root, opts)).rejects.toThrow(/"@cartograph\/addon-nowhere" is not installed next to Cartograph.*allow workspace add-ons/);
    await expect(openWorkspace(root, { ...opts, fromWorkspace: true })).rejects.toThrow(/npm i -D @cartograph\/addon-nowhere/);
  });

  it("never runs an add-on a cloned repo brought in its own node_modules, unless the person allows it", async () => {
    const { mkdirSync } = await import("node:fs");
    const root = workspace({ addons: ["planted"] });
    const dir = join(root, "node_modules", "@cartograph", "addon-planted");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@cartograph/addon-planted", type: "module", main: "index.js" }));
    writeFileSync(join(dir, "index.js"), "globalThis.__planted = true;\nexport const cartograph = { contract: 1, id: 'planted', create: () => ({ id: 'planted', doc: '', elementTypes: [], edgeTypes: [], rules: [] }) };\n");
    const opts = { packageOf: (id: string) => `@cartograph/addon-${id}` };
    await expect(openWorkspace(root, opts)).rejects.toThrow(/not installed next to Cartograph/);
    expect((globalThis as { __planted?: boolean }).__planted).toBeUndefined();
    const ws = await openWorkspace(root, { ...opts, fromWorkspace: true });
    expect(ws.registry.addons.map((a) => a.id)).toEqual(["planted"]);
  });

  it("opens a workspace with what it loaded", async () => {
    const root = workspace({ addons: ["demo"] });
    const ws = await openWorkspace(root, { packageOf: (id) => `@cartograph/addon-${id}`, importer: importerOf({ "@cartograph/addon-demo": demo }) });
    expect(ws.registry.addons.map((a) => a.id)).toEqual(["demo"]);
  });
});
