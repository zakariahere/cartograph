import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type ClientRequest, request } from "node:http";
import { join } from "node:path";
import { Workspace } from "@cartograph/core";
import { kafka } from "@cartograph/addon-kafka";
import { afterEach, describe, expect, it } from "vitest";
import { tmpRoot } from "../../core/test/fixtures.ts";
import { Hub, type LiveUi, RelayChannel, type ServerEvent, type ThreadView, agentPresence, findRoom, roomPath, startLiveUi } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "../../../docs/architecture/shop.cg.jsonl");

const open: { close(): unknown }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((u) => u.close()));
});

const setup = async (opts: { hub?: Hub } = {}) => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(FIXTURE, join(root, "docs/architecture/shop.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["kafka"] }));
  mkdirSync(join(root, "app"));
  writeFileSync(join(root, "app/index.html"), "<!doctype html><title>app</title>");
  const hub = opts.hub ?? new Hub();
  const ws = await Workspace.open(root, [kafka], hub);
  await ws.load("shop");
  const ui = await startLiveUi({ workspace: ws, hub, assets: join(root, "app"), port: 0 });
  open.push(ui);
  return { root, ws, hub, ui };
};

/** A browser tab: a joined event stream that keeps every event, and waits for the one you need. */
class Tab {
  readonly events: ServerEvent[] = [];
  private waiters: (() => void)[] = [];
  private req!: ClientRequest;
  peer = "";
  token = "";

  static async join(ui: LiveUi, name: string, color = "#ff5c8a"): Promise<Tab> {
    const t = new Tab();
    await new Promise<void>((ok, fail) => {
      t.req = request(new URL(`/api/events?join=1&name=${encodeURIComponent(name)}&color=${encodeURIComponent(color)}`, ui.url), (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let at: number;
          while ((at = buf.indexOf("\n\n")) >= 0) {
            const data = buf
              .slice(0, at)
              .split("\n")
              .find((l) => l.startsWith("data: "));
            buf = buf.slice(at + 2);
            if (!data) continue;
            const e = JSON.parse(data.slice(6)) as ServerEvent;
            if (e.type === "hello") {
              t.peer = e.peer;
              t.token = e.token;
              ok();
            }
            t.events.push(e);
            for (const w of t.waiters.splice(0)) w();
          }
        });
      });
      t.req.on("error", (e) => (t.token ? undefined : fail(e)));
      t.req.end();
    });
    open.push({ close: () => t.close() });
    return t;
  }

  async next<T extends ServerEvent>(pred: (e: ServerEvent) => e is T, from?: number): Promise<T>;
  async next(pred: (e: ServerEvent) => boolean, from?: number): Promise<ServerEvent>;
  async next(pred: (e: ServerEvent) => boolean, from = 0): Promise<ServerEvent> {
    const deadline = Date.now() + 3000;
    for (;;) {
      const hit = this.events.slice(from).find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`no such event; got ${JSON.stringify(this.events.map((e) => e.type))}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 100);
      });
    }
  }

  close() {
    this.req.destroy();
  }
}

const post = async (ui: LiveUi, path: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(new URL(path, ui.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
};

const as = (tab: Tab) => ({ "x-cartograph-peer": tab.token });
const stateOf = (peer: string) => (e: ServerEvent) => e.type === "presence" && e.event.type === "state" && e.event.peer === peer;

describe("the room", () => {
  it("a tab that joins gets an id, then everyone already here; others see it come and go", async () => {
    const { ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    expect(zak.events.slice(0, 2).map((e) => e.type)).toEqual(["hello", "peers"]);
    const ana = await Tab.join(ui, "Ana", "#16b88a");
    const peers = (await ana.next((e) => e.type === "peers")) as Extract<ServerEvent, { type: "peers" }>;
    expect(peers.peers[zak.peer]).toEqual({ name: "Zak", color: "#ff5c8a" });
    expect(await zak.next(stateOf(ana.peer))).toMatchObject({ event: { state: { name: "Ana", color: "#16b88a" } } });
    ana.close();
    expect(await zak.next((e) => e.type === "presence" && e.event.type === "leave")).toEqual({ type: "presence", event: { type: "leave", peer: ana.peer } });
  });

  it("cursor, view, selection and editing travel as the sender's whole state; null clears a field", async () => {
    const { ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const ana = await Tab.join(ui, "Ana");
    const mark = ana.events.length;
    expect((await post(ui, "/api/presence", { model: "shop", cursor: { x: 10, y: 20 }, selection: ["orders"], editing: { id: "orders", key: "partitions" } }, as(zak))).status).toBe(204);
    const s = await ana.next(stateOf(zak.peer), mark);
    expect(s).toMatchObject({ event: { state: { name: "Zak", model: "shop", cursor: { x: 10, y: 20 }, selection: ["orders"], editing: { id: "orders", key: "partitions" } } } });
    const mark2 = ana.events.length;
    await post(ui, "/api/presence", { editing: null, view: { x: 1, y: 2, zoom: 0.8 } }, as(zak));
    const s2 = (await ana.next(stateOf(zak.peer), mark2)) as Extract<ServerEvent, { type: "presence" }>;
    expect(s2.event).toMatchObject({ state: { view: { x: 1, y: 2, zoom: 0.8 }, selection: ["orders"] } });
    expect("editing" in (s2.event as { state: object }).state).toBe(false);
  });

  it("following someone who leaves stops by itself; you cannot follow yourself", async () => {
    const { ui, hub } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const ana = await Tab.join(ui, "Ana");
    await post(ui, "/api/presence", { following: zak.peer }, as(ana));
    expect(hub.present.get(ana.peer)?.following).toBe(zak.peer);
    await post(ui, "/api/presence", { following: zak.peer }, as(zak));
    expect(hub.present.get(zak.peer)?.following).toBeUndefined();
    zak.close();
    await ana.next((e) => e.type === "presence" && e.event.type === "leave");
    expect(hub.present.get(ana.peer)?.following).toBeUndefined();
  });

  it("the laser goes to everyone; presence needs a live token and well-formed fields", async () => {
    const { ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const ana = await Tab.join(ui, "Ana");
    expect((await post(ui, "/api/laser", { model: "shop", points: [[1, 2], [3, 4]] }, as(zak))).status).toBe(204);
    expect(await ana.next((e) => e.type === "presence" && e.event.type === "laser")).toEqual({
      type: "presence",
      event: { type: "laser", peer: zak.peer, model: "shop", points: [[1, 2], [3, 4]] },
    });
    expect((await post(ui, "/api/presence", { cursor: { x: 1, y: 1 } })).status).toBe(401);
    expect((await post(ui, "/api/presence", { cursor: { x: 1, y: 1 } }, { "x-cartograph-peer": "made-up" })).status).toBe(401);
    expect((await post(ui, "/api/presence", { agent: true }, as(zak))).status).toBe(400);
    expect((await post(ui, "/api/presence", { color: "red" }, as(zak))).status).toBe(400);
  });

  it("refuses posts a page on another site could forge: no JSON, foreign origin", async () => {
    const { ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const form = await fetch(new URL("/api/presence", ui.url), { method: "POST", headers: { "content-type": "text/plain", ...as(zak) }, body: "{}" });
    expect(form.status).toBe(415);
    expect((await post(ui, "/api/presence", {}, { origin: "http://evil.example", ...as(zak) })).status).toBe(403);
    expect((await post(ui, "/api/presence", {}, { origin: ui.url.replace(/\/$/, ""), ...as(zak) })).status).toBe(204);
    expect((await fetch(new URL("/api/presence", ui.url), { method: "PUT" })).status).toBe(405);
  });
});

describe("comments", () => {
  it("pinned, answered and resolved from the page, stored next to the model, announced to the room", async () => {
    const { root, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const ana = await Tab.join(ui, "Ana");
    const made = await post(ui, "/api/models/shop/comments", { text: "Why only 2 replicas?", on: "orders" }, as(zak));
    expect(made.status).toBe(201);
    const t = made.body as ThreadView;
    expect(t).toMatchObject({ by: "Zak", on: "orders", name: "orders", resolved: false });
    expect(t.agent).toBeUndefined(); // only Claude's tools mark a comment as the agent's
    await ana.next((e) => e.type === "comments" && e.model === "shop");
    await post(ui, `/api/models/shop/comments/${t.id}`, { text: "Cost. We accept it for now." }, as(ana));
    const done = await post(ui, `/api/models/shop/comments/${t.id}/resolve`, { resolved: true }, as(zak));
    expect(done.body).toMatchObject({ resolved: true, resolvedBy: "Zak", replies: [{ by: "Ana", text: "Cost. We accept it for now." }] });
    const list = (await (await fetch(new URL("/api/models/shop/comments", ui.url))).json()) as ThreadView[];
    expect(list).toHaveLength(1);
    expect(readFileSync(join(root, "docs/architecture/shop.comments.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
  });

  it("refuses a pin to nothing, a reply to no thread, and anonymous comments", async () => {
    const { ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    expect((await post(ui, "/api/models/shop/comments", { text: "x", on: "nope" }, as(zak))).status).toBe(422);
    expect((await post(ui, "/api/models/shop/comments/c-none", { text: "x" }, as(zak))).status).toBe(422);
    expect((await post(ui, "/api/models/shop/comments", { text: "x" })).status).toBe(401);
    expect((await post(ui, "/api/models/nope/comments", { text: "x" }, as(zak))).status).toBe(404);
  });

  it("a comment written by another process reaches the room through the file", async () => {
    const { root, ws, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const other = await Workspace.open(root, [kafka]);
    await other.comments.add("shop", "claude", "Consider a DLQ here", { on: "orders" });
    await zak.next((e) => e.type === "comments");
    expect((await ws.comments.threads("shop"))[0]).toMatchObject({ by: "claude", text: "Consider a DLQ here" });
  });
});

describe("a new model from the page", () => {
  it("is created empty, announced to everyone, and takes edits", async () => {
    const { ws, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const mia = await Tab.join(ui, "Mia");
    expect(await post(ui, "/api/models", { name: "order-flow" }, as(zak))).toEqual({ status: 201, body: { name: "order-flow", version: 0 } });
    expect(await mia.next((e) => e.type === "change" && e.model === "order-flow")).toMatchObject({ version: 0, entries: [] });
    expect(await ws.modelNames()).toEqual(["order-flow", "shop"]);
    const r = await post(ui, "/api/models/order-flow/ops", { baseVersion: 0, ops: [{ op: "group", id: "g", name: "G" }] }, as(mia));
    expect(r).toEqual({ status: 200, body: { ok: true, version: 1 } });
  });

  it("needs someone in the room, a free name, and one that is a plain file name", async () => {
    const { ws, ui } = await setup();
    expect((await post(ui, "/api/models", { name: "x" })).status).toBe(401);
    const zak = await Tab.join(ui, "Zak");
    expect(await post(ui, "/api/models", { name: "SHOP" }, as(zak))).toEqual({ status: 422, body: { error: 'there is already a model "shop"' } });
    for (const name of ["", "../x", "a:b", "a.b", "x".repeat(61), 7]) expect((await post(ui, "/api/models", { name }, as(zak))).status).toBe(400);
    expect(await ws.modelNames()).toEqual(["shop"]);
  });
});

describe("edits from the page", () => {
  it("renames and prop values commit as ops under the editor's name, checked like any other", async () => {
    const { ws, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const v = (await ws.model("shop")).version;
    const r = await post(ui, "/api/models/shop/ops", { baseVersion: v, ops: [{ op: "set", id: "orders", key: "partitions", value: 12 }, { op: "rename", id: "orders", name: "Orders" }] }, as(zak));
    expect(r).toEqual({ status: 200, body: { ok: true, version: v + 2 } });
    const m = await ws.model("shop");
    expect(m.elements.get("orders")).toMatchObject({ name: "Orders", props: expect.objectContaining({ partitions: 12 }) });
    expect((await ws.log("shop")).at(-1)).toMatchObject({ author: "Zak" });
    await zak.next((e) => e.type === "change" && e.version === v + 2);

    const bad = await post(ui, "/api/models/shop/ops", { baseVersion: v + 2, ops: [{ op: "set", id: "orders", key: "partitions", value: "lots" }] }, as(zak));
    expect(bad.status).toBe(422);
    const stale = await post(ui, "/api/models/shop/ops", { baseVersion: v, ops: [{ op: "rename", id: "orders", name: "X" }] }, as(zak));
    expect(stale).toMatchObject({ status: 409, body: { ok: false, version: v + 2 } });
  });

  it("adds, connects, moves and deletes with the same ops as Claude's tools, checked the same way", async () => {
    const { ws, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const ops = (baseVersion: number, list: unknown[]) => post(ui, "/api/models/shop/ops", { baseVersion, ops: list }, as(zak));
    let v = (await ws.model("shop")).version;
    const added = await ops(v, [
      { op: "group", id: "refunds", name: "Refunds" },
      { op: "put", id: "refund-requested", kind: "kafka.topic", name: "Refund requested", props: { partitions: 6, "replication.factor": 3 }, group: "refunds" },
      { op: "link", id: "order-svc>kafka.produces>refund-requested", kind: "kafka.produces", from: "order-svc", to: "refund-requested" },
    ]);
    expect(added).toEqual({ status: 200, body: { ok: true, version: v + 3 } });
    v += 3;
    const m = await ws.model("shop");
    expect(m.elements.get("refund-requested")).toMatchObject({ group: "refunds" });
    expect(m.edges.has("order-svc>kafka.produces>refund-requested")).toBe(true);
    expect((await ws.log("shop")).at(-1)).toMatchObject({ author: "Zak" });

    // the add-on decides what may connect: a topic does not produce to a producer
    const wrong = await ops(v, [{ op: "link", id: "refund-requested>kafka.produces>order-svc", kind: "kafka.produces", from: "refund-requested", to: "order-svc" }]);
    expect(wrong.status).toBe(422);
    // a move is a put of the same kind; a put cannot turn a topic into something else
    expect((await ops(v, [{ op: "put", id: "refund-requested", kind: "kafka.topic", name: "Refund requested", props: { partitions: 6, "replication.factor": 3 } }])).status).toBe(200);
    v += 1;
    expect((await ws.model("shop")).elements.get("refund-requested")!.group).toBeUndefined();
    expect((await ops(v, [{ op: "put", id: "refund-requested", kind: "kafka.producer", name: "x", props: {} }])).status).toBe(422);

    // an element goes with its edges, edges first; a group only once it is empty
    expect((await ops(v, [{ op: "remove", id: "refund-requested" }])).status).toBe(422);
    const gone = await ops(v, [{ op: "remove", id: "order-svc>kafka.produces>refund-requested" }, { op: "remove", id: "refund-requested" }, { op: "remove", id: "refunds" }]);
    expect(gone.status).toBe(200);
    expect((await ws.model("shop")).elements.has("refund-requested")).toBe(false);
  });

  it("refuses a link whose id is not from>kind>to, and a stale structural edit", async () => {
    const { ws, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const v = (await ws.model("shop")).version;
    const link = { op: "link", id: "my-arrow", kind: "kafka.produces", from: "order-svc", to: "orders" };
    expect((await post(ui, "/api/models/shop/ops", { baseVersion: v, ops: [link] }, as(zak))).status).toBe(400);
    await ws.commit("shop", [{ op: "rename", id: "orders", name: "Orders" }], "claude");
    const stale = await post(ui, "/api/models/shop/ops", { baseVersion: v, ops: [{ op: "remove", id: "orders" }] }, as(zak));
    expect(stale.status).toBe(409);
    expect((await ws.model("shop")).elements.has("orders")).toBe(true);
  });
});

describe("Claude in the room", () => {
  it("its cursor goes to what a tool call touched, with a word on what it does", async () => {
    const { ws, hub, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const agent = agentPresence(ws, hub, "claude");
    agent.onCall({ name: "model_get", description: "", input: {}, readOnly: true, run: async () => ({ text: "" }) }, { id: "orders", depth: 1 });
    const s = await zak.next(stateOf("agent:claude"));
    expect(s).toMatchObject({ event: { state: { name: "Claude", agent: true, model: "shop", doing: "reading", cursor: { at: "orders" }, selection: ["orders"] } } });
    agent.onCall({ name: "model_upsert", description: "", input: {}, run: async () => ({ text: "" }) }, { items: [{ id: "billing", name: "Billing", props: { x: "not-an-id" } }] });
    expect(await zak.next((e) => stateOf("agent:claude")(e) && (e as { event: { state: { doing?: string } } }).event.state.doing === "editing")).toMatchObject({
      event: { state: { cursor: { at: "billing" }, selection: ["billing"] } },
    });
    agent.leave();
    await zak.next((e) => e.type === "presence" && e.event.type === "leave" && e.event.peer === "agent:claude");
  });

  it("a second process finds the room through the workspace and relays Claude's presence into it", async () => {
    const { root, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    expect(existsSync(roomPath(root))).toBe(true);
    expect(roomPath(root).startsWith(root)).toBe(false); // per user, never in the repo
    const room = await findRoom(root);
    expect(room?.url).toBe(ui.url);
    const relay = new RelayChannel(room!);
    const other = await Workspace.open(root, [kafka], relay);
    agentPresence(other, relay, "claude").onCall({ name: "model_get", description: "", input: {}, readOnly: true, run: async () => ({ text: "" }) }, { id: "orders" });
    expect(await zak.next(stateOf("agent:claude"))).toMatchObject({ event: { state: { name: "Claude", cursor: { at: "orders" } } } });
    other.highlight("shop", ["orders"], "claude");
    expect(await zak.next((e) => e.type === "presence" && e.event.type === "highlight")).toMatchObject({ event: { by: "claude", ids: ["orders"] } });
  });

  it("a relay needs the room's token, cannot come from a page, and cannot speak for a person", async () => {
    const { root, ui } = await setup();
    const zak = await Tab.join(ui, "Zak");
    const event = { type: "state", peer: "agent:claude", state: { name: "Claude", color: "#0875ff" } };
    expect((await post(ui, "/api/relay", event, { authorization: "Bearer wrong" })).status).toBe(403);
    const token = JSON.parse(readFileSync(roomPath(root), "utf8")).token;
    expect((await post(ui, "/api/relay", event, { authorization: `Bearer ${token}`, origin: ui.url.replace(/\/$/, "") })).status).toBe(403);
    expect((await post(ui, "/api/relay", { ...event, peer: zak.peer }, { authorization: `Bearer ${token}` })).status).toBe(400);
    expect((await post(ui, "/api/relay", event, { authorization: `Bearer ${token}` })).status).toBe(200);
  });

  it("the room file goes with the view; a stale one, or one pointing off this machine, is ignored", async () => {
    const { root, ui } = await setup();
    await ui.close();
    open.splice(open.indexOf(ui), 1);
    expect(existsSync(roomPath(root))).toBe(false);
    writeFileSync(roomPath(root), JSON.stringify({ url: "http://127.0.0.1:1/", token: "t", pid: 999999, root }));
    expect(await findRoom(root)).toBeUndefined();
    writeFileSync(roomPath(root), JSON.stringify({ url: "http://10.1.2.3:7420/", token: "t", pid: process.pid, root }));
    expect(await findRoom(root)).toBeUndefined();
    writeFileSync(roomPath(root), JSON.stringify({ url: ui.url, token: "t", root }));
    expect(await findRoom(root)).toBeUndefined();
    rmSync(roomPath(root));
  });

  it("nobody can join or rename themselves as Claude", async () => {
    const { ui, hub } = await setup();
    const fake = await Tab.join(ui, "Claude");
    expect(hub.present.get(fake.peer)?.name).toBe("Guest");
    expect((await post(ui, "/api/presence", { name: "CLAUDE " }, as(fake))).status).toBe(400);
    expect((await post(ui, "/api/presence", { name: "external" }, as(fake))).status).toBe(400);
    for (const name of ["C l a u d e", "ｃｌａｕｄｅ", "Clau\u200dde", "<b>x</b>"]) expect((await post(ui, "/api/presence", { name }, as(fake))).status).toBe(400);
    expect((await post(ui, "/api/presence", { name: "Zoë O'Neil" }, as(fake))).status).toBe(204);
  });
});

describe("agents expire", () => {
  it("an agent that stops calling tools leaves after its TTL", async () => {
    const hub = new Hub(25_000, 60);
    const { ui } = await setup({ hub });
    const zak = await Tab.join(ui, "Zak");
    hub.publish({ type: "state", peer: "agent:claude", state: { name: "Claude", color: "#0875ff" } });
    await zak.next(stateOf("agent:claude"));
    await zak.next((e) => e.type === "presence" && e.event.type === "leave" && e.event.peer === "agent:claude");
    expect(hub.present.has("agent:claude")).toBe(false);
  });
});
