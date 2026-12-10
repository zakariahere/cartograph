import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CommentEvent, Comments, OpError, ParseError, Workspace, parseCommentEvents, serializeCommentEvent, threadsOf } from "../src/index.ts";
import { boxes, tmpRoot } from "./fixtures.ts";

const clock = () => {
  let t = Date.parse("2026-12-10T10:00:00Z");
  return () => new Date((t += 1000));
};

const store = () => {
  const root = tmpRoot();
  let n = 0;
  return { root, c: new Comments(root, join(root, "docs"), clock(), () => `c${++n}`) };
};

describe("comments", () => {
  it("threads, replies and resolution round-trip through an append-only file", async () => {
    const { root, c } = store();
    const t = await c.add("shop", "zak", "Why two partitions?", { on: "orders", name: "Orders" });
    expect(t).toMatchObject({ id: "c1", on: "orders", name: "Orders", by: "zak", resolved: false, replies: [] });
    await c.reply("shop", "claude", "c1", "Throughput was 200 msg/s; 2 is plenty.");
    const done = await c.resolve("shop", "zak", "c1");
    expect(done).toMatchObject({ resolved: true, resolvedBy: "zak" });
    expect(done.replies.map((r) => r.by)).toEqual(["claude"]);
    await c.add("shop", "zak", "General remark");

    const file = readFileSync(join(root, "docs/shop.comments.jsonl"), "utf8").trim().split("\n");
    expect(file).toHaveLength(4);
    expect(JSON.parse(file[0]!)).toEqual({ ev: "add", id: "c1", at: "2026-12-10T10:00:01.000Z", by: "zak", on: "orders", name: "Orders", text: "Why two partitions?" });
    const threads = await c.threads("shop");
    expect(threads.map((x) => [x.id, x.on, x.resolved])).toEqual([
      ["c1", "orders", true],
      ["c4", undefined, false],
    ]);
  });

  it("reopens, and refuses replies to threads that do not exist or empty text", async () => {
    const { c } = store();
    await c.add("m", "zak", "hm");
    await c.resolve("m", "zak", "c1");
    expect((await c.resolve("m", "claude", "c1", false)).resolved).toBe(false);
    await expect(c.reply("m", "zak", "nope", "x")).rejects.toThrow(OpError);
    await expect(c.add("m", "zak", "   ")).rejects.toThrow(/needs some text/);
    await expect(c.add("../evil", "zak", "x")).rejects.toThrow(/invalid model name/);
  });

  it("a union merge of two branches folds to both histories, whatever the line order", () => {
    const base: CommentEvent = { ev: "add", id: "a", at: "2026-12-10T10:00:00Z", by: "zak", on: "orders", text: "base" };
    const ours: CommentEvent = { ev: "add", id: "b", at: "2026-12-10T10:05:00Z", by: "zak", re: "a", text: "ours" };
    const theirs: CommentEvent = { ev: "resolve", id: "c", at: "2026-12-10T10:03:00Z", by: "ana", re: "a" };
    // what git's union driver may produce: both sides' new lines, base kept once or twice
    const merged = [base, ours, theirs, base].map(serializeCommentEvent).join("\n");
    const [t] = threadsOf(parseCommentEvents(merged));
    expect(t).toMatchObject({ id: "a", resolved: true, resolvedBy: "ana", updated: "2026-12-10T10:05:00Z" });
    expect(t!.replies.map((r) => r.text)).toEqual(["ours"]);
    const shuffled = [theirs, ours, base].map(serializeCommentEvent).join("\n");
    expect(threadsOf(parseCommentEvents(shuffled))).toEqual(threadsOf(parseCommentEvents(merged)));
  });

  it("an answer stamped before its question (skewed clocks) still lands in the thread", () => {
    const q: CommentEvent = { ev: "add", id: "q", at: "2026-12-10T10:00:05Z", by: "zak", text: "q" };
    const a: CommentEvent = { ev: "add", id: "a", at: "2026-12-10T10:00:01Z", by: "ana", re: "q", text: "a" };
    expect(threadsOf([a, q])[0]!.replies.map((r) => r.id)).toEqual(["a"]);
  });

  it("rejects a broken line with its number", () => {
    expect(() => parseCommentEvents('{"ev":"add","id":"x","at":"t","by":"z","text":"ok"}\n{"ev":"nope"}')).toThrow(ParseError);
    expect(() => parseCommentEvents("{oops")).toThrow(/line 1/);
  });

  it("lives next to the snapshots and stays out of the model's names", async () => {
    const root = tmpRoot();
    const ws = new Workspace(root, { models: "docs/architecture", opLog: ".cartograph", addons: ["demo"] }, new (await import("../src/index.ts")).Registry([boxes]));
    await ws.commit("m", [{ op: "put", id: "a", kind: "demo.box", name: "A", props: {} }], "zak");
    await ws.comments.add("m", "zak", "hello", { on: "a" });
    expect(await ws.modelNames()).toEqual(["m"]);
    writeFileSync(join(root, "docs/architecture/x.txt"), "");
    expect(ws.comments.path("m")).toBe(join(root, "docs/architecture/m.comments.jsonl"));
  });
});
