import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { Workspace } from "@cartograph/core";
import { kafka } from "@cartograph/addon-kafka";
import { afterEach, describe, expect, it } from "vitest";
import { tmpRoot } from "../../core/test/fixtures.ts";
import { Hub, type LiveUi, type ModelView, type ServerEvent, liveTools, startLiveUi } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "../../../docs/architecture/shop.cg.jsonl");

const open: LiveUi[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((u) => u.close()));
});

const setup = async () => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(FIXTURE, join(root, "docs/architecture/shop.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["kafka"] }));
  mkdirSync(join(root, "app"));
  writeFileSync(join(root, "app/index.html"), "<!doctype html><title>app</title>");
  const hub = new Hub();
  const ws = await Workspace.open(root, [kafka], hub);
  const ui = await startLiveUi({ workspace: ws, hub, assets: join(root, "app"), port: 0 });
  open.push(ui);
  return { root, ws, hub, ui };
};

const get = async (ui: LiveUi, path: string, host?: string) => {
  const res = await fetch(new URL(path, ui.url), host ? { headers: { host } } : {});
  return { status: res.status, body: await res.text() };
};

/** Collects server-sent events until `count` arrived. */
const events = (ui: LiveUi, count: number): Promise<ServerEvent[]> =>
  new Promise((ok, fail) => {
    const got: ServerEvent[] = [];
    const req = request(new URL("/api/events", ui.url), (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let at: number;
        while ((at = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, at);
          buf = buf.slice(at + 2);
          const data = block.split("\n").find((l) => l.startsWith("data: "));
          if (data) got.push(JSON.parse(data.slice(6)));
          if (got.length >= count) {
            req.destroy();
            ok(got);
          }
        }
      });
    });
    req.on("error", (e) => (got.length >= count ? undefined : fail(e)));
    req.end();
    setTimeout(() => fail(new Error(`timed out with ${got.length} events`)), 4000).unref();
  });

const connected = async (hub: Hub) => {
  for (let i = 0; i < 100 && hub.size === 0; i++) await new Promise((r) => setTimeout(r, 10));
};

describe("live web view", () => {
  it("serves the model with defaults marked, findings and the add-on's words", async () => {
    const { ui } = await setup();
    const r = await get(ui, "/api/models/shop");
    expect(r.status).toBe(200);
    const m = JSON.parse(r.body) as ModelView;
    expect(m.elements.map((e) => e.id)).toContain("orders");
    expect(m.groups.map((g) => g.id)).toEqual(["iot", "orders-domain", "payments-domain", "platform"]);
    const orders = m.elements.find((e) => e.id === "orders")!;
    expect(orders.props.find((p) => p.key === "replication.factor")).toMatchObject({ value: 2, defaulted: false });
    expect(orders.props.some((p) => p.defaulted)).toBe(true);
    expect(m.kinds["kafka.topic"]).toMatchObject({ label: "topic", stroke: "#315cfd" });
    expect(m.edgeKinds["kafka.consumes"]).toMatchObject({ reverse: true });
    expect(m.findings.some((f) => f.severity === "error" && f.subjects[0] === "iot-gw")).toBe(true);
    expect(m.overlays).toEqual([]);
  });

  it("serves the app for unknown paths and refuses paths outside it", async () => {
    const { ui } = await setup();
    expect((await get(ui, "/some/route")).body).toContain("<title>app</title>");
    const port = new URL(ui.url).port;
    const raw = await new Promise<number>((ok) => request({ host: "127.0.0.1", port, path: "/..%2fcartograph.json" }, (r) => ok(r.statusCode!)).end());
    expect(raw).toBe(404);
    expect((await get(ui, "/api/models/nope")).status).toBe(404);
  });

  it("refuses foreign Host headers and writes", async () => {
    const { ui } = await setup();
    const port = new URL(ui.url).port;
    const res = await new Promise<number>((ok) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/models/shop", headers: { host: `evil.example:${port}` } }, (r) => ok(r.statusCode!));
      req.end();
    });
    expect(res).toBe(403);
    // the model itself is never written over HTTP: only the narrow page ops are
    expect((await fetch(new URL("/api/models/shop", ui.url), { method: "POST" })).status).toBe(415);
    expect((await fetch(new URL("/api/models/shop", ui.url), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    expect((await fetch(new URL("/", ui.url), { method: "DELETE" })).status).toBe(405);
  });

  it("pushes a change with its op lines when a commit lands", async () => {
    const { ws, hub, ui } = await setup();
    await ws.load("shop");
    const got = events(ui, 1);
    await connected(hub);
    await ws.commit("shop", [{ op: "set", id: "orders", key: "replication.factor", value: 3 }], "claude");
    const [e] = await got;
    expect(e).toMatchObject({ type: "change", model: "shop" });
    if (e!.type !== "change") throw new Error();
    expect(e!.entries[0]).toMatchObject({ author: "claude", lines: ["~ orders rf 2->3"], touched: ["orders"] });
  });

  it("picks up a hand edit of the snapshot as an external change", async () => {
    const { root, ws, hub, ui } = await setup();
    await ws.load("shop");
    const got = events(ui, 1);
    await connected(hub);
    const file = join(root, "docs/architecture/shop.cg.jsonl");
    writeFileSync(file, readFileSync(file, "utf8").replace('"name":"analytics","group"', '"name":"Analytics team","group"'));
    const [e] = await got;
    if (e!.type !== "change") throw new Error(`got ${e!.type}`);
    expect(e!.entries[0]).toMatchObject({ author: "external", touched: ["analytics"] });
    expect((await ws.model("shop")).elements.get("analytics")!.name).toBe("Analytics team");
  });

  it("follows the files of a workspace that had no models folder when the view started", async () => {
    const root = tmpRoot();
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["kafka"] }));
    const hub = new Hub();
    const ws = await Workspace.open(root, [kafka], hub);
    const ui = await startLiveUi({ workspace: ws, hub, assets: join(root, "app"), port: 0 });
    open.push(ui);
    await ws.create("orders");
    const file = join(root, "docs/architecture/orders.cg.jsonl");
    const got = events(ui, 1);
    await connected(hub);
    writeFileSync(file, readFileSync(file, "utf8") + '{"t":"group","id":"g","name":"G"}\n');
    const e = (await got).at(-1)!;
    if (e.type !== "change") throw new Error(`got ${e.type}`);
    expect(e.entries[0]).toMatchObject({ author: "external", touched: ["g"] });
  });

  it("reports a snapshot that no longer parses, and keeps the model", async () => {
    const { root, ws, hub, ui } = await setup();
    await ws.load("shop");
    const got = events(ui, 1);
    await connected(hub);
    writeFileSync(join(root, "docs/architecture/shop.cg.jsonl"), "{not json\n");
    const [e] = await got;
    expect(e).toMatchObject({ type: "problem", model: "shop" });
    expect((await ws.model("shop")).elements.has("orders")).toBe(true);
  });

  it("model_highlight reaches the browser as presence; unknown ids are refused", async () => {
    const { ws, hub, ui } = await setup();
    await ws.load("shop");
    const [highlight, url] = liveTools(() => ui);
    const ctx = { workspace: ws, author: "claude" };
    expect((await highlight!.run({ ids: ["nope"] }, ctx)).isError).toBe(true);
    const got = events(ui, 1);
    await connected(hub);
    const out = await highlight!.run({ ids: ["orders", "billing"] }, ctx);
    expect(out.text).toBe("highlighted 2 in 1 open view");
    expect(await got).toEqual([{ type: "presence", event: { type: "highlight", by: "claude", model: "shop", ids: ["orders", "billing"] } }]);
    expect((await url!.run({ focus: ["orders"] }, ctx)).text).toBe(`${ui.url}?model=shop&focus=orders`);
  });

  it("lists activity newest first", async () => {
    const { ws, ui } = await setup();
    await ws.commit("shop", [{ op: "rename", id: "billing", name: "Billing" }], "zak");
    const list = JSON.parse((await get(ui, "/api/models/shop/activity?limit=2")).body);
    expect(list[0]).toMatchObject({ author: "zak", lines: ['~ billing name "billing"->"Billing"'] });
    expect(list[1].author).toBe("import");
  });
});
