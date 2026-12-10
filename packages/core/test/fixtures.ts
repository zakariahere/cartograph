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

/** A cross-cutting add-on for core tests: it owns no kinds, only "notes:" props on demo boxes and pipes, and an overlay. */
export const notes: AddOn = {
  id: "notes",
  doc: "Sticky notes on other add-ons' boxes and pipes, for core tests.",
  elementTypes: [],
  edgeTypes: [],
  facet: {
    doc: "A note and a priority.",
    props: z.object({ text: z.string().optional(), priority: z.int().min(1).max(3).optional() }),
    on: ["demo.box", "demo.pipe", "other.thing"],
  },
  rules: [
    {
      id: "notes.urgent",
      doc: "Priority 1 notes are findings.",
      check: (m, ctx) =>
        [...m.elements.values(), ...m.edges.values()]
          .filter((t) => ctx.facet(t, "notes").priority === 1)
          .map((t) => ({ severity: "info" as const, rule: "notes.urgent", subjects: [t.id], message: String(ctx.facet(t, "notes").text ?? "") })),
    },
  ],
  overlay: (m, ctx, findings) => ({
    title: "Notes",
    badges: Object.fromEntries(
      [...m.elements.values(), ...m.edges.values()]
        .filter((t) => ctx.facet(t, "notes").text !== undefined)
        .map((t) => [t.id, [{ text: String(ctx.facet(t, "notes").text), tone: "info" as const }]]),
    ),
    scorecards: [
      {
        id: "all",
        title: "All",
        score: findings.length === 0 ? 1 : 0,
        grade: findings.length === 0 ? "A" : "E",
        subjects: [...m.elements.keys()],
        items: findings.map((f) => ({ label: f.rule, status: "fail" as const, subjects: f.subjects })),
      },
    ],
  }),
};
