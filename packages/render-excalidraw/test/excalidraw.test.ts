import { type Model, type Op, Registry, applyOp, emptyModel } from "@cartograph/core";
import { kafka } from "@cartograph/addon-kafka";
import { describe, expect, it } from "vitest";
import { toExcalidraw } from "../src/index.ts";

const reg = new Registry([kafka]);
const m: Model = (
  [
    { op: "put", id: "orders", kind: "kafka.topic", name: "orders", props: { partitions: 3, "replication.factor": 3 } },
    { op: "put", id: "svc", kind: "kafka.producer", name: "Order service", props: {} },
    { op: "put", id: "billing", kind: "kafka.consumer_group", name: "billing", props: { members: 4 } },
    { op: "put", id: "main", kind: "kafka.cluster", name: "Main", props: { brokers: 3 } },
    { op: "link", id: "svc>kafka.produces>orders", kind: "kafka.produces", from: "svc", to: "orders" },
    { op: "link", id: "billing>kafka.consumes>orders", kind: "kafka.consumes", from: "billing", to: "orders" },
  ] as Op[]
).reduce(applyOp, emptyModel("t"));

const byId = (els: Record<string, unknown>[], id: string) => els.find((e) => e.id === id) as Record<string, any>;

describe("excalidraw export", () => {
  const r = toExcalidraw(reg, m, reg.validate(m));
  const els = r.scene.elements;

  it("draws a box per element, an arrow per edge, a note per element with findings", () => {
    expect([r.boxes, r.arrows, r.notes]).toEqual([4, 2, 2]);
    expect(byId(els, "note:billing").strokeColor).toBe("#e8a33d");
    expect(byId(els, "note:billing:text").text).toMatch(/^WARN 4 members/);
  });

  it("lays out in data-flow order: producer, then topic, then consumer (consumes is drawn reversed)", () => {
    const x = (id: string) => byId(els, `el:${id}`).x;
    expect(x("svc")).toBeLessThan(x("orders"));
    expect(x("orders")).toBeLessThan(x("billing"));
    const arrow = byId(els, "edge:billing>kafka.consumes>orders");
    expect(arrow.startBinding.elementId).toBe("el:orders");
    expect(arrow.endBinding.elementId).toBe("el:billing");
  });

  it("binds labels and arrows both ways, as Excalidraw expects", () => {
    const box = byId(els, "el:orders");
    expect(box.boundElements).toEqual(expect.arrayContaining([{ id: "el:orders:text", type: "text" }, { id: "edge:svc>kafka.produces>orders", type: "arrow" }]));
    expect(byId(els, "el:orders:text").containerId).toBe("el:orders");
  });

  it("is deterministic, so the drawing can be committed next to the model", () => {
    expect(JSON.stringify(toExcalidraw(reg, m, reg.validate(m)).scene)).toBe(JSON.stringify(r.scene));
  });

  it("narrows to a scope", () => {
    expect(toExcalidraw(reg, m, [], "topic").boxes).toBe(1);
  });
});
