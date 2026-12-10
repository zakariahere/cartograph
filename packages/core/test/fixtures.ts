import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AddOn } from "../src/index.ts";

/** A neutral add-on for core tests: the core must work with any domain, so tests use a made-up one. */
export const boxes: AddOn = {
  id: "demo",
  doc: "Boxes and pipes, for core tests.",
  elementTypes: [
    {
      kind: "demo.box",
      doc: "A box.",
      props: z.object({
        size: z.int().min(1).optional(),
        colour: z.enum(["red", "blue"]).default("blue"),
        label: z.string().optional(),
      }),
      short: { colour: "c" },
    },
    { kind: "demo.bin", doc: "A bin.", props: z.object({ full: z.boolean().default(false) }) },
  ],
  edgeTypes: [
    { kind: "demo.pipe", doc: "Box to bin.", from: ["demo.box"], to: ["demo.bin", "demo.box"], props: z.object({ width: z.int().optional() }) },
  ],
  rules: [
    {
      id: "demo.big-red",
      doc: "Red boxes must be small.",
      check: (m, ctx) =>
        [...m.elements.values()]
          .filter((e) => e.kind === "demo.box" && ctx.props(e).colour === "red" && Number(e.props.size ?? 0) > 5)
          .map((e) => ({ severity: "warn" as const, rule: "demo.big-red", subjects: [e.id], message: "red box too big", fix: "size<=5" })),
    },
  ],
};

export const tmpRoot = (): string => mkdtempSync(join(tmpdir(), "cartograph-"));

export const CANONICAL = [
  '{"cartograph":1,"model":"m"}',
  '{"t":"group","id":"g1","name":"Group one"}',
  '{"t":"group","id":"g2","name":"Group two","parent":"g1"}',
  '{"t":"el","id":"a","kind":"demo.box","name":"Box A","group":"g1","props":{"colour":"red","label":"has \\"quotes\\" and ünïcode","size":3}}',
  '{"t":"el","id":"b","kind":"demo.bin","name":"b"}',
  '{"t":"edge","id":"a>demo.pipe>b","kind":"demo.pipe","from":"a","to":"b","props":{"width":2}}',
  "",
].join("\n");
