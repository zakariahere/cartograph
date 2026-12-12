# Add-on packages

Cartograph's add-ons are packages the server loads by name. The server imports none of them:
the workspace's `cartograph.json` says which add-ons are on and how they meet. This is the step
that lets the domain add-ons leave this repo for `cartograph-addons` without the host changing.

## What a workspace says

```json
{
  "addons": {
    "kafka": {},
    "mongo": {},
    "cqrs": { "channels": ["kafka.topic"], "stores": ["mongo.collection"] },
    "agents": {
      "effects": ["cqrs.command", "kafka.topic"],
      "reads": ["cqrs.query", "cqrs.projection"],
      "triggers": ["cqrs.event", "kafka.topic"]
    },
    "reliability": {}
  }
}
```

- **The key is the add-on id**, and the order of the keys is the order of the layers and rules.
- **The value is that add-on's options.** For CQRS and agents they are the bridges: the kinds of other
  add-ons their edges may reach. They used to be wired in code in `packages/server/src/addons.ts`;
  now they are data in the repo next to the model, reviewed in the same PR.
- **The list form still works**: `"addons": ["kafka", "reliability"]` enables add-ons with no options
  (and so no bridges).
- **`"package"`** in an add-on's options loads it from another npm package than the host's
  convention, `@cartograph/addon-<id>`. Only npm names are accepted: a committed config never
  reaches a file path or a URL, and it can only load what is already installed.

## What a package exports

```ts
export const cartograph: AddOnPackage<Bridges> = {
  contract: 1,
  id: "cqrs",
  options: z.object({ channels: Kinds.optional(), stores: Kinds.optional() }).strict(),
  create: (bridges) => cqrs(bridges),
  contributes: { "reliability.adapter": cqrsReliability },
};
```

- **`contract`** is the add-on contract the package was built for, as a literal. The host compares it
  with its own `ADDON_CONTRACT` and refuses a mismatch with a message that says which side to update,
  instead of failing somewhere in a rule. Bump `ADDON_CONTRACT` in core when a change to `AddOn` can
  break an add-on built before it.
- **`options`** is checked by the add-on's own schema, so a typo in `cartograph.json` is an error that
  names the add-on and the field. An add-on with no `options` refuses any.
- **`contributes`** fills other add-ons' extension points. The reliability lens reads
  `ctx.contributions("reliability.adapter")` in its `create`, so it gets the adapters of exactly the
  add-ons that are on. Domain add-ons import the lens's types only, never its code.

## Loading

`openWorkspace(root, ADDONS, live)` reads `cartograph.json`, imports each package, checks the
contract and the id, collects every package's contributions, then calls each `create` with its
checked options. The host's naming convention (`ADDONS` in `packages/server/src/addons.ts`) is the
only add-on knowledge left in the server, and it names no domain.

A package is looked for next to the host: what the person installed with Cartograph. A workspace's
own `node_modules` is searched only when the person running Cartograph sets
`CARTOGRAPH_WORKSPACE_ADDONS=1`. A cloned repo can commit a `node_modules` folder, and opening it in
Claude Code starts Cartograph, so the repo alone must never decide what code runs. For the same
reason `cartograph.json` can name npm packages only, never a path or a URL.

## One core, one zod

The core and the add-ons are built to `packages/<name>/dist/index.js` (`npm run build`). The server
bundle leaves `@cartograph/core` and `zod` out, so the host and every add-on it loads share one copy
of each: an add-on's `OpError` is the host's `OpError`, and schema descriptions live in one registry.
Add-ons declare the core as a peer dependency for the same reason.

Each package's `exports` has a `source` condition pointing at `src/index.ts`. Vitest, `tsc` and the
esbuild bundles resolve it, so tests and type checks run the sources and need no build. Plain Node
takes `default`, the built file. `npm run smoke` starts the built server on this repo and checks that
every enabled add-on was loaded from its package and answers.
