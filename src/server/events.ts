/**
 * `GET /api/events` — Server-Sent Events.
 *
 * The console used to poll: three HTTP requests every two seconds, each constructing its own
 * SQLite connection, to re-render an unchanged string. Worse, polling can only ever show a
 * *summary*, so a nine-and-a-half-minute agentic run was observable as one static line.
 *
 * SSE is the right transport here rather than a WebSocket: the traffic is strictly one-way,
 * it is plain HTTP so it needs no dependency and no upgrade handshake, and the browser's
 * `EventSource` reconnects on its own and replays via `Last-Event-ID` without a line of client
 * code. Polling stays available as a fallback (`GET /api/jobs`, `GET /api/job`) because a
 * proxy that buffers responses can break SSE, and losing job visibility entirely is worse than
 * being slightly chatty.
 *
 * Three details that are easy to get wrong and expensive to debug:
 *  - a `: ping` comment every 20s, or an idle connection is silently dropped by an intermediary;
 *  - `X-Accel-Buffering: no` plus an immediate flush, or a buffering proxy delivers nothing until
 *    the response ends — which for a stream is never;
 *  - the socket's own timeout disabled, since Node closes idle sockets by default.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { EventBus, BusEvent } from "../jobs/index.js";

/** How often to emit a keep-alive comment. Below the usual 30-60s proxy idle timeout. */
const PING_MS = 20_000;

/** Serialize one event in the SSE wire format. `id:` is what powers `Last-Event-ID` replay. */
function frame(event: BusEvent): string {
  const data = JSON.stringify(event.data);
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${data}\n\n`;
}

/**
 * Attach an SSE stream to one request. Returns immediately; the response stays open.
 *
 * @param bus     The process event bus.
 * @param hello   Optional snapshot sent as the first `hello` event, so a fresh client has state
 *                without a second round trip.
 */
export function handleSse(
  req: IncomingMessage,
  res: ServerResponse,
  bus: EventBus,
  hello?: unknown,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    // Without this an nginx-style proxy buffers the whole response and the client sees nothing.
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  // Node closes idle sockets; a healthy SSE stream is idle by definition between events.
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true);

  // Tell the client how long to wait before reconnecting, then hand it current state.
  res.write("retry: 3000\n\n");
  if (hello !== undefined) {
    res.write(`id: ${bus.lastId()}\nevent: hello\ndata: ${JSON.stringify(hello)}\n\n`);
  }

  // Replay anything missed across a reconnect blip. `Last-Event-ID` is set automatically by
  // EventSource; the query parameter is there for clients (and curl) that cannot set headers.
  const headerId = Number(req.headers["last-event-id"]);
  const queryId = Number(new URL(req.url ?? "/", "http://localhost").searchParams.get("lastEventId"));
  const lastId = Number.isFinite(headerId) && headerId > 0 ? headerId : queryId;
  for (const missed of bus.since(lastId)) res.write(frame(missed));

  let closed = false;
  const unsubscribe = bus.subscribe((event) => {
    if (closed) return;
    try {
      res.write(frame(event));
    } catch {
      cleanup();
    }
  });

  const ping = setInterval(() => {
    if (closed) return;
    try {
      res.write(": ping\n\n");
    } catch {
      cleanup();
    }
  }, PING_MS);
  ping.unref?.();

  function cleanup(): void {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    unsubscribe();
    try {
      res.end();
    } catch {
      /* already torn down */
    }
  }

  req.on("close", cleanup);
  req.on("error", cleanup);
  res.on("error", cleanup);
}
