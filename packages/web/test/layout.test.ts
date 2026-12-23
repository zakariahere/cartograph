import { join } from "node:path";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { Workspace } from "@cartograph/core";
import { kafka, kafkaReliability } from "@cartograph/addon-kafka";
import { reliability } from "@cartograph/addon-reliability";
import { describe, expect, it } from "vitest";
import { tmpRoot } from "../../core/test/fixtures.ts";
import { NODE_H, NODE_W, type Layout, boxHeight, layout, layoutFor, visibleSet, withoutLayers } from "../app/layout.ts";
import { toModelView } from "../src/viewmodel.ts";

const shop = async (addons: string[] = ["kafka"]) => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(join(import.meta.dirname, "../../../docs/architecture/shop.cg.jsonl"), join(root, "docs/architecture/shop.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons }));
  const ws = await Workspace.open(root, [kafka, reliability([kafkaReliability])]);
  return toModelView(ws.registry, await ws.model("shop"));
};

/** Absolute boxes of the elements, parents' offsets added. */
const absolute = (l: Layout) => {
  const g = new Map<string, { x: number; y: number }>();
  for (const x of [...l.groups].sort((a, b) => a.depth - b.depth)) {
    const p = x.parent ? g.get(x.parent)! : { x: 0, y: 0 };
    g.set(x.id, { x: x.x + p.x, y: x.y + p.y });
  }
  return l.elements.map((e) => {
    const p = e.parent ? g.get(e.parent)! : { x: 0, y: 0 };
    return { id: e.el.id, x: e.x + p.x, y: e.y + p.y, h: e.h };
  });
};

describe("layout", () => {
  it.each(["RIGHT", "DOWN"] as const)("places every element once, without overlaps, edges routed (%s)", async (dir) => {
    const m = await shop();
    const l = await layout(m, undefined, dir);
    expect(l.elements.map((e) => e.el.id).sort()).toEqual(m.elements.map((e) => e.id).sort());
    const boxes = absolute(l);
    for (const a of boxes)
      for (const b of boxes)
        if (a.id < b.id) expect(Math.abs(a.x - b.x) >= NODE_W || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.id} overlaps ${b.id}`).toBe(true);
    expect(l.edges).toHaveLength(m.edges.length);
    for (const e of l.edges) expect(e.points.length).toBeGreaterThanOrEqual(2);
    // data flow: a consumer group sits after the topic it reads
    const consumes = l.edges.find((e) => e.edge.id === "billing>kafka.consumes>orders")!;
    expect([consumes.source, consumes.target]).toEqual(["orders", "billing"]);
  });

  it("a scope shows its group and fades in the direct neighbours", async () => {
    const m = await shop();
    const { shown, ghosts } = visibleSet(m, "payments-domain");
    expect([...shown].sort()).toEqual(["billing", "billing.dlq", "payment-svc", "payments"]);
    expect([...ghosts].sort()).toEqual(["analytics", "orders"]);
    const l = await layout(m, "payments-domain", "RIGHT");
    expect(l.groups.find((g) => g.id === "orders-domain")?.ghost).toBe(true);
    expect(l.groups.find((g) => g.id === "payments-domain")?.ghost).toBe(false);
    expect(l.groups.some((g) => g.id === "iot")).toBe(false);
  });

  it("grows a box to hold its badges, one row at a time", async () => {
    const b = (text: string) => ({ text, tone: "info" as const });
    expect(boxHeight([])).toBe(NODE_H);
    const one = boxHeight([b("asks first")]);
    expect(one).toBeGreaterThan(NODE_H);
    expect(boxHeight([b("asks first"), b("fork")])).toBe(one);
    // wider than the box: cut on its own row, never a taller box
    expect(boxHeight([b("x".repeat(200))])).toBe(one);
    expect(boxHeight([b("x".repeat(200)), b("fork")])).toBeGreaterThan(one);

    const m = await shop(["kafka", "reliability"]);
    const badge = b("a badge that takes a whole row");
    const overlays = [{ ...m.overlays[0]!, badges: { orders: [badge, badge] } }];
    const placed = (await layout({ ...m, overlays }, undefined, "RIGHT")).elements;
    expect(placed.find((e) => e.el.id === "orders")!.h).toBe(boxHeight([badge, badge]));
    expect(placed.find((e) => e.el.id === "billing")!.h).toBe(NODE_H);
  });

  it("places the badges of an edge whose kind has no label", async () => {
    const m = await shop();
    const kind = "kafka.produces";
    const quiet = { ...m, edgeKinds: { ...m.edgeKinds, [kind]: { ...m.edgeKinds[kind]!, label: "" } } };
    const placed = (await layout(quiet, undefined, "RIGHT")).edges.filter((e) => e.edge.kind === kind);
    expect(placed.length).toBeGreaterThan(1);
    expect(new Set(placed.map((e) => `${e.labelAt!.x},${e.labelAt!.y}`)).size).toBe(placed.length);
  });

  it("carries overlay badges onto the routes and reserves room for them", async () => {
    const plain = await layout(await shop(), undefined, "RIGHT");
    const lens = await layout(await shop(["kafka", "reliability"]), undefined, "RIGHT");
    const id = "iot-gw>kafka.produces>iot-telemetry";
    expect(plain.edges.find((e) => e.edge.id === id)!.badges).toEqual([]);
    expect(lens.edges.find((e) => e.edge.id === id)!.badges.map((b) => b.text)).toEqual(["timeout 120s", "retry ∞ exp", "not idem"]);
    for (const e of lens.edges) expect(e.labelAt, e.edge.id).toBeDefined();
  });

  it("auto picks the direction that shows the boxes biggest", async () => {
    const m = await shop();
    expect((await layoutFor(m, undefined, "auto", { w: 2400, h: 700 })).direction).toBe("RIGHT");
    expect((await layoutFor(m, undefined, "auto", { w: 800, h: 900 })).direction).toBe("DOWN");
  });
});

describe("layers", () => {
  it("leaves out an add-on's kinds and every edge that touches them", async () => {
    const m = await shop();
    expect(withoutLayers(m, new Set())).toBe(m);
    const none = withoutLayers(m, new Set(["kafka"]));
    expect([none.elements.length, none.edges.length]).toEqual([0, 0]);
    expect(none.findings).toBe(m.findings);
  });
});
