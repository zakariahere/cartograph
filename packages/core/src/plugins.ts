import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { z } from "zod";
import type { AddOn } from "./addon.ts";
import type { LiveChannel } from "./live.ts";
import { CONFIG_FILE, Workspace, type WorkspaceConfig, readConfig } from "./workspace.ts";

/**
 * The version of the add-on contract this core speaks. An add-on package states the one it was
 * built for as a number literal, never by importing this constant (that would always agree).
 * Bump it when a change to `AddOn` can break an add-on built before it.
 */
export const ADDON_CONTRACT = 1;

/** What a host hands an add-on package while it builds the add-on. */
export interface PluginContext {
  /** What the other enabled packages contribute to an extension point, e.g. "lens.adapter". */
  contributions<T = unknown>(point: string): readonly T[];
}

/**
 * What an add-on package exports under the name `cartograph`. The host imports the package by
 * name, checks the contract, collects every package's contributions, then calls `create`.
 * No package imports another: one add-on reaches another's kinds only through options the
 * workspace's cartograph.json passes, and through extension points.
 */
export interface AddOnPackage<O = Record<string, unknown>> {
  /** The contract this package was built for, as a literal. */
  readonly contract: number;
  /** Must equal the id the workspace enables it under. */
  readonly id: string;
  /** Checks the options cartograph.json gives this add-on. Absent: it takes none. */
  readonly options?: z.ZodType<O>;
  readonly create: (options: O, ctx: PluginContext) => AddOn;
  /** Values for other add-ons' extension points, keyed by point. */
  readonly contributes?: Readonly<Record<string, unknown>>;
}

/** Imports a package by name. Swappable so tests and other hosts can load from elsewhere. */
export type PackageImporter = (pkg: string) => Promise<Record<string, unknown>>;

/** npm names only: a committed config must not reach a file path or a URL. */
const NPM_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** How a host finds add-ons: where an id's package is by default, and how to import a package. */
export interface LoadOptions {
  /** The host's naming convention, used unless cartograph.json names a package for that id. */
  readonly packageOf: (id: string) => string;
  readonly importer?: PackageImporter;
  /**
   * Also look in the workspace's own node_modules. Off unless the person running Cartograph turns
   * it on (the host reads it from their environment, never from the repo): a cloned repo can commit
   * a node_modules folder, and opening it must not run code it brought.
   */
  readonly fromWorkspace?: boolean;
}

/**
 * Next to the host: what the person installed with Cartograph. With `fromWorkspace`, then from the
 * workspace's own node_modules (an add-on installed as a dev dependency of the project).
 */
export const defaultImporter =
  (root: string, fromWorkspace = false): PackageImporter =>
  async (pkg) => {
    try {
      return await import(pkg);
    } catch (e) {
      if ((e as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw e;
      const missing = `${CONFIG_FILE}: add-on package "${pkg}" is not installed next to Cartograph. Install it there`;
      if (!fromWorkspace) throw new Error(`${missing}, or install it in this workspace and allow workspace add-ons where you run Cartograph.`);
      let file: string;
      try {
        file = createRequire(join(root, "package.json")).resolve(pkg);
      } catch {
        throw new Error(`${missing} or in this workspace (npm i -D ${pkg}).`);
      }
      return await import(pathToFileURL(file).href);
    }
  };

const isPackage = (v: unknown): v is AddOnPackage =>
  !!v && typeof v === "object" && typeof (v as AddOnPackage).id === "string" && typeof (v as AddOnPackage).create === "function";

/**
 * The add-ons a workspace enables, built from their packages in the order cartograph.json lists
 * them. Fails with a message naming the add-on: not installed, not an add-on package, built for
 * another contract, or options it does not accept.
 */
export const loadAddOns = async (root: string, config: WorkspaceConfig, opts: LoadOptions): Promise<AddOn[]> => {
  const importer = opts.importer ?? defaultImporter(root, opts.fromWorkspace);
  const pkgs: AddOnPackage[] = [];
  for (const id of config.addons) {
    const name = config.addonPackages?.[id] ?? opts.packageOf(id);
    if (!NPM_NAME.test(name)) throw new Error(`${CONFIG_FILE}: add-on "${id}": "${name}" is not an npm package name`);
    const mod = await importer(name);
    const pkg = mod.cartograph;
    if (!isPackage(pkg)) throw new Error(`${CONFIG_FILE}: "${name}" does not export a Cartograph add-on (an export named \`cartograph\`)`);
    if (pkg.id !== id) throw new Error(`${CONFIG_FILE}: "${name}" is the add-on "${pkg.id}", enabled here as "${id}"`);
    if (pkg.contract !== ADDON_CONTRACT)
      throw new Error(
        `${CONFIG_FILE}: add-on "${id}" (${name}) was built for add-on contract ${pkg.contract}; this Cartograph speaks ${ADDON_CONTRACT}. ` +
          (pkg.contract < ADDON_CONTRACT ? "Update the add-on." : "Update Cartograph."),
      );
    pkgs.push(pkg);
  }

  const ctx: PluginContext = {
    contributions: <T>(point: string) => pkgs.flatMap((p) => (p.contributes && point in p.contributes ? [p.contributes[point] as T] : [])),
  };

  return pkgs.map((pkg) => {
    const given = config.addonOptions?.[pkg.id] ?? {};
    if (!pkg.options) {
      if (Object.keys(given).length) throw new Error(`${CONFIG_FILE}: add-on "${pkg.id}" takes no options, got ${Object.keys(given).join(", ")}`);
      return pkg.create({}, ctx);
    }
    const parsed = pkg.options.safeParse(given);
    if (!parsed.success)
      throw new Error(`${CONFIG_FILE}: add-on "${pkg.id}": ${parsed.error.issues.map((i) => `${i.path.join(".") || "options"}: ${i.message}`).join("; ")}`);
    return pkg.create(parsed.data, ctx);
  });
};

/** A workspace with the add-ons its cartograph.json enables, loaded from their packages. */
export const openWorkspace = async (root: string, opts: LoadOptions, live?: LiveChannel): Promise<Workspace> => {
  const abs = resolve(root);
  return Workspace.open(abs, await loadAddOns(abs, await readConfig(abs), opts), live);
};
