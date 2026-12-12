import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AddOn, loadAddOns, readConfig } from "@cartograph/core";
import { ADDONS } from "../src/addons.ts";

/** This repo, whose cartograph.json is the composition the examples were drawn with. */
export const REPO = join(import.meta.dirname, "../../..");

const repoAddons = JSON.parse(readFileSync(join(REPO, "cartograph.json"), "utf8")).addons as Record<string, Record<string, unknown>>;

/** The repo's own composition (each add-on with its bridges), cut down to these add-ons. */
export const composition = (...ids: string[]): Record<string, Record<string, unknown>> =>
  Object.fromEntries(
    ids.map((id) => {
      const options = repoAddons[id];
      if (!options) throw new Error(`cartograph.json at the repo root does not enable "${id}"`);
      return [id, options];
    }),
  );

/** Every add-on the repo enables, loaded by name as the server does. */
export const repoAddOns = async (): Promise<AddOn[]> => loadAddOns(REPO, await readConfig(REPO), ADDONS);
