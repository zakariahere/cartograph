import type { ServerResponse } from "node:http";
import type { LiveChannel, PresenceEvent } from "@cartograph/core";
import type { ServerEvent } from "./protocol.ts";

/**
 * Fans events out to every open browser over server-sent events.
 * It is the workspace's LiveChannel too, so presence (highlight today, cursors later)
 * travels the same pipe as model changes, and never touches the model or the log.
 */
export class Hub implements LiveChannel {
  private readonly clients = new Set<ServerResponse>();
  private readonly keepAlive: NodeJS.Timeout;

  constructor(keepAliveMs = 25_000) {
    // a comment line keeps proxies and idle sockets from closing the stream
    this.keepAlive = setInterval(() => this.write(": ping\n\n"), keepAliveMs);
    this.keepAlive.unref();
  }

  get size(): number {
    return this.clients.size;
  }

  attach(res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 1500\n\n");
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
  }

  send(event: ServerEvent): void {
    this.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  publish(event: PresenceEvent): void {
    this.send({ type: "presence", event });
  }

  close(): void {
    clearInterval(this.keepAlive);
    for (const c of this.clients) c.end();
    this.clients.clear();
  }

  private write(chunk: string): void {
    for (const c of this.clients) c.write(chunk);
  }
}
