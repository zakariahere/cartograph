import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace packages export their TypeScript under "source" and their build under "default":
  // tests run the sources, so they never need a build first.
  ssr: { resolve: { conditions: ["source", "import", "default"] } },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
  },
});
