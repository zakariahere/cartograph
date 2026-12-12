import type { LoadOptions } from "@cartograph/core";

/**
 * Where this host looks for an add-on: `@cartograph/addon-<id>`, unless cartograph.json names
 * another package. Nothing here names a domain: which add-ons meet, and through which bridges,
 * is the workspace's cartograph.json to say.
 */
export const ADDONS: LoadOptions = {
  packageOf: (id) => `@cartograph/addon-${id}`,
  // Add-ons installed in the workspace run only if the person running Cartograph says so, never the repo.
  fromWorkspace: process.env.CARTOGRAPH_WORKSPACE_ADDONS === "1",
};
