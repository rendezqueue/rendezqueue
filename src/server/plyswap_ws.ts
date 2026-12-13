import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { PlySwapResponse } from "../plyswap.js";
import { PlySwapCache } from "../plyswap_cache.js";
import { decodeRequest, encodeResponse, REQUEST_LIMIT, RESPONSE_LIMIT } from "../plyswap_wire.js";

function connect(ws: WebSocket, cache: PlySwapCache): void {
  let room: string | null = null;
  let ids: string[] = [];
  let cancel: (() => void) | undefined;
  let awaitingPong = false;
  const interval = Math.max(1, Math.min(600_000, Math.floor(cache.ttl * 500)));
  const ping = () => {
    if (awaitingPong || ws.readyState !== WebSocket.OPEN) return ws.terminate();
    awaitingPong = true;
    ws.ping();
  };
  const first = setTimeout(() => ws.close(1008, "first publication timed out"), 10_000);
  first.unref();
  const timer = setInterval(ping, interval);
  timer.unref();
  ws.on("pong", (payload: Buffer) => {
    if (!awaitingPong || payload.length !== 0) return;
    awaitingPong = false;
    if (room !== null && ids.length && !cache.refresh(room, ids)) ws.terminate();
  });
  ws.on("error", () => ws.terminate());
  ws.on("close", () => {
    clearTimeout(first);
    clearInterval(timer);
    cancel?.();
  });
  ws.on("message", (data, binary) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (binary || !Buffer.isBuffer(data)) return ws.close(1003);
    let frame: ReturnType<typeof decodeRequest>;
    try {
      frame = decodeRequest(data);
    } catch {
      return ws.close(1007, "invalid PlySwap frame");
    }
    if (room !== null && frame.room !== room) return ws.close(1008, "room changed");
    if (room === null) clearTimeout(first);
    room = frame.room;
    cancel?.();
    cancel = undefined;
    const { b64, message } = frame;
    const send = (reply: PlySwapResponse) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > RESPONSE_LIMIT) return ws.terminate();
      ws.send(encodeResponse(reply, b64));
    };
    const reply = cache.serve(room, message);
    if (!reply) return ws.close(1008, "PlySwap request rejected");
    ids = [message.self, ...ids.filter(id => id !== message.self)].slice(0, 2);
    send(reply);
    if (reply.peer === "" && reply.next === "") {
      cancel = cache.wait(room, message, send);
    }
  });
}

export function attachPlySwapSockets(server: Server, path: string, cache: PlySwapCache): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: REQUEST_LIMIT });
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (req.url !== path) {
      socket.destroy();
      return;
    }
    if (wss.clients.size >= 256) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => connect(ws, cache));
  };
  server.on("upgrade", upgrade);
  return () => {
    server.off("upgrade", upgrade);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  };
}
