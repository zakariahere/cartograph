import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Op, Workspace } from "@cartograph/core";
import { kafka, kafkaReliability } from "@cartograph/addon-kafka";
import { reliability } from "@cartograph/addon-reliability";
import { describe, expect, it } from "vitest";
import { tmpRoot } from "../../core/test/fixtures.ts";
import { History, addElement, addGroup, anyOf, candidates, missingPartners, freeId, groupBusy, inverse, linkOps, moveOps, removeOps, slug } from "../app/editing.ts";
import type { ModelView, PageOp } from "../src/protocol.ts";
import { toModelView } from "../src/viewmodel.ts";

const FIXTURE = join(import.meta.dirname, "../../../docs/architecture/shop.cg.jsonl");

/** The shop example, through the real registry: ops are committed for real, the view is what the page sees. */
const shop = async () => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(FIXTURE, join(root, "docs/architecture/shop.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["kafka", "reliability"] }));
  // the lens is on, as in the app: the shop's edges carry its facet props, and an undo puts them back
  const ws = await Workspace.open(root, [kafka, reliability([kafkaReliability])]);
  const view = async (): Promise<ModelView> => toModelView(ws.registry, await ws.model("shop"));
  const commit = async (ops: readonly PageOp[]) => {
    const r = await ws.commit("shop", ops as Op[], "Zak", (await ws.model("shop")).version);
    if (!r.ok) throw new Error(r.errors.join("; "));
  };
  return { ws, view, commit };
};

/** The model as data, for comparing before and after an undo. */
const snapshot = (m: ModelView) => ({ elements: m.elements, edges: m.edges, groups: m.groups });

describe("ids for what a person adds", () => {
  it("come from the name, readable and unique", async () => {
    expect(slug("Refund Requested!")).toBe("refund-requested");
    expect(slug("Événement payé")).toBe("evenement-paye");
    expect(slug("  ")).toBe("element");
    const { view } = await shop();
    const m = await view();
    expect(freeId(m, "orders")).toBe("orders-2");
    expect(freeId(m, "Refunds")).toBe("refunds");
  });
});

describe("connecting two boxes", () => {
  it("offers the kinds the add-on allows, following the data the way the arrows on the map do", async () => {
    const { view } = await shop();
    const m = await view();
    // producer -> topic: produces
    expect(candidates(m, "order-svc", "payments").list.map((c) => [c.kind, c.from, c.to])).toEqual([["kafka.produces", "order-svc", "payments"]]);
    // topic -> group: the data flows to the group, and the model says the group consumes the topic
    const toGroup = candidates(m, "payments", "billing");
    expect(toGroup.list.map((c) => [c.kind, c.from, c.to])).toEqual([["kafka.consumes", "billing", "payments"]]);
    expect(toGroup.list[0]!.sentence).toBe("billing consumes payments");
    expect(toGroup.flipped).toBe(false);
    // group -> topic: what the group gives up on flows to the topic, so the topic is its DLQ
    expect(candidates(m, "billing", "payments").list.map((c) => [c.kind, c.from, c.to])).toEqual([["kafka.dlq_for", "payments", "billing"]]);
  });

  it("turns a drag the wrong way round, leaves out what exists, and offers nothing between kinds nobody joins", async () => {
    const { view } = await shop();
    const m = await view();
    const back = candidates(m, "payments", "order-svc");
    expect(back).toMatchObject({ flipped: true, list: [{ kind: "kafka.produces", from: "order-svc", to: "payments" }] });
    expect(candidates(m, "order-svc", "orders").list).toEqual([]);
    expect(candidates(m, "analytics", "billing")).toEqual({ list: [], flipped: false });
  });
});

describe("undo", () => {
  it("takes back an add, a connection, a move and a delete exactly", async () => {
    const { view, commit } = await shop();
    const before = snapshot(await view());
    const steps: PageOp[][] = [];
    const run = async (ops: PageOp[]) => {
      steps.push(inverse(await view(), ops));
      await commit(ops);
    };
    const m0 = await view();
    const topic = m0.palette[0]!.items.find((i) => i.kind === "kafka.topic")!;
    const g = addGroup(m0, "Refunds");
    await run(g.ops);
    const t = addElement(await view(), topic, "Refund requested", g.id);
    await run(t.ops);
    const [c] = candidates(await view(), "order-svc", t.id).list;
    await run(linkOps(c!));
    await run(moveOps(await view(), "orders", g.id));
    await run([{ op: "set", id: "orders", key: "partitions", value: 12 }, { op: "rename", id: "orders", name: "Orders" }]);
    // deleting a busy element takes its edges, and undo brings both back, with their facet props
    await run(removeOps(await view(), "orders"));
    expect((await view()).elements.some((e) => e.id === "orders")).toBe(false);
    for (const back of steps.reverse()) await commit(back);
    expect(snapshot(await view())).toEqual(before);
  });

  it("inverts a batch that touches the same thing twice", async () => {
    const { view, commit } = await shop();
    const before = snapshot(await view());
    const ops: PageOp[] = [
      { op: "set", id: "orders", key: "partitions", value: 6 },
      { op: "set", id: "orders", key: "partitions", value: 12 },
      { op: "set", id: "orders", key: "retention", value: null },
    ];
    const back = inverse(await view(), ops);
    await commit(ops);
    await commit(back);
    expect(snapshot(await view())).toEqual(before);
  });

  it("is per model and per person: a new edit clears redo, a step that no longer applies is dropped", () => {
    const h = new History();
    const step = (label: string, model = "shop") => ({ model, label, forward: [], backward: [] });
    h.record(step("a"));
    h.record(step("b"));
    expect(h.peekUndo("shop")?.label).toBe("b");
    expect(h.peekUndo("other")).toBeUndefined();
    h.undid();
    expect(h.peekRedo("shop")?.label).toBe("b");
    h.record(step("c"));
    expect(h.peekRedo("shop")).toBeUndefined();
    h.dropUndo();
    expect(h.peekUndo("shop")?.label).toBe("a");
  });
});

describe("deleting a group", () => {
  it("says what is still in it", async () => {
    const { view } = await shop();
    const m = await view();
    const g = m.groups.find((x) => m.elements.some((e) => e.group === x.id))!;
    expect(groupBusy(m, g.id)).toMatch(/still holds \d+ element/);
  });
});

describe("a box nothing can connect to", () => {
  it("names what to add, and stays quiet once a partner is on the map", async () => {
    const { view } = await shop();
    const m0 = await view();
    expect(missingPartners(m0, "order-svc")).toEqual([]);
    // a model with no topic at all: a producer has nothing to produce to
    const lone: ModelView = { ...m0, elements: m0.elements.filter((e) => e.kind !== "kafka.topic"), edges: [] };
    expect(missingPartners(lone, "order-svc")).toEqual(["topic"]);
    expect(anyOf(["topic"])).toBe("a topic");
    expect(anyOf(["LLM", "MCP server", "tool"])).toBe("an LLM, an MCP server or a tool");
  });
});
