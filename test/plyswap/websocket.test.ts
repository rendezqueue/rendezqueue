import assert from "node:assert/strict";
import { EventEmitter, on, once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import SxPB from "@sxproto/sxpb";
import { it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { RendezqueueClient } from "../../src/client.js";
import { Message } from "../../src/plyswap.js";
import { PlySwapCache } from "../../src/plyswap_cache.js";
import { handle } from "../../src/server/plyswap_http.js";
import { attachPlySwapSockets } from "../../src/server/plyswap_ws.js";

async function fixture(cache = new PlySwapCache()) {
  const server = createServer((req, res) => handle(req, res, cache, "/"));
  const stop = attachPlySwapSockets(server, "/", cache);
  onTestFinished(() => {
    stop();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = `127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return { server, url: `http://${addr}`, wsUrl: `ws://${addr}` };
}

async function connect(url: string, autoPong = true) {
  const ws = new WebSocket(url, { autoPong });
  onTestFinished(() => ws.terminate());
  const messages = on(ws, "message", { close: ["close"] });
  await once(ws, "open");
  return {
    ws,
    send: (body: object) => ws.send(JSON.stringify(body)),
    async read() {
      const frame = await messages.next();
      assert.ok(!frame.done, "socket closed before expected frame");
      return JSON.parse(frame.value[0].toString());
    },
  };
}

function post(url: string, body: object) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

type Step = { chan?: string; req?: object; res?: object; close?: boolean };

const scenarios = new URL("./websocket/", import.meta.url);
for (const file of readdirSync(scenarios).filter(name => name.endsWith(".sxpb"))) {
  it(`replays ${file}`, async () => {
    const { url, wsUrl } = await fixture();
    const sockets = new Map<string, Awaited<ReturnType<typeof connect>>>();
    const steps = SxPB.parse(readFileSync(new URL(file, scenarios), "utf8")) as Step[];
    assert.ok(Array.isArray(steps) && steps.length);
    for (const [i, step] of steps.entries()) {
      const label = `${file} step ${i + 1}`;
      const { chan, req, res, close, ...extra } = step;
      assert.deepEqual(extra, {}, label);
      if (chan === undefined) {
        assert.ok(req && res && close === undefined, label);
        const response = await post(url, req);
        assert.equal(response.status, 200, label);
        assert.deepEqual(await response.json(), res, label);
        continue;
      }
      assert.ok(typeof chan === "string" && chan, label);
      let socket = sockets.get(chan);
      if (close !== undefined) {
        assert.ok(close === true && !req && !res && socket, label);
        socket.ws.close();
        await once(socket.ws, "close");
        sockets.delete(chan);
        continue;
      }
      if (!socket) {
        assert.ok(req, label);
        socket = await connect(wsUrl);
        sockets.set(chan, socket);
      }
      assert.ok(req || res, label);
      if (req) socket.send(req);
      if (res) assert.deepEqual(await socket.read(), res, label);
    }
  });
}

it("native Pong alone cannot reserve an unused connection", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { wsUrl } = await fixture();
  const { ws } = await connect(wsUrl);
  const closed = once(ws, "close");
  vi.advanceTimersByTime(10_000);
  assert.equal((await closed)[0], 1008);
});

it("Pong retains only two IDs; missing the next Pong closes the socket", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { url, wsUrl } = await fixture(new PlySwapCache(20));
  const { read, send, ws } = await connect(wsUrl, false);
  const room = "leases";
  const ref = (self: string) => ({ room, self, next: self + "1" });
  for (const self of ["retired", "previous", "current"]) {
    send({ ...ref(self), peer: "b", values: [self] });
    assert.deepEqual(await read(), { room, self });
  }

  const ping = once(ws, "ping");
  vi.advanceTimersByTime(10_000);
  await ping;
  ws.pong();
  // A ping in the same stream fences processing of our Pong.
  ws.ping("barrier");
  await once(ws, "pong");
  const unanswered = once(ws, "ping");
  vi.advanceTimersByTime(10_000);
  await unanswered;
  assert.equal((await post(url, ref("retired"))).status, 409);
  assert.equal((await post(url, ref("previous"))).status, 200);
  assert.equal((await post(url, ref("current"))).status, 200);
  const closed = once(ws, "close");
  vi.advanceTimersByTime(10_000);
  await closed;
  vi.advanceTimersByTime(10_000);
  assert.equal((await post(url, ref("current"))).status, 409);
});

it("replays an admitted FULL after losing its reply and expiring only the sender", async () => {
  let now = 0;
  let first: Message | undefined;
  class DropReply extends PlySwapCache {
    override serve(room: string, request: Message) {
      const result = super.serve(room, request);
      if (result && request.values.includes("first") && !first) {
        first = request;
        cut();
      }
      return result;
    }
  }
  const cache = new DropReply(20, () => now);
  const { server, wsUrl } = await fixture(cache);
  const room = "drop";
  cache.serve(room, new Message({ self: "b" }));
  let cut: () => void;
  server.once("upgrade", (_req, socket) => {
    cut = () => socket.destroy();
  });
  const events = new EventEmitter();
  const disconnected = once(events, "disconnected");
  const a = new RendezqueueClient({
    url: wsUrl, room, hue: "a", b64: 0,
    on_error() {
      a.stop();
      events.emit("disconnected");
    },
    on_data: values => events.emit("delivery", values),
  });
  onTestFinished(() => a.stop());
  a.send("first");
  a.start();
  await disconnected;
  assert.ok(first);
  now = 10;
  const b = new Message({ self: "b", peer: first.self, next: "b1", values: ["answer"] });
  assert.deepEqual(cache.serve(room, b)?.values, ["first"]);
  now = 20;
  const reference = new Message({ self: first.self, next: first.next });
  assert.equal(cache.serve(room, reference), null);
  const delivery = once(events, "delivery");
  a.start();
  assert.deepEqual(await delivery, [["answer"]]);
  assert.deepEqual(cache.serve(room, b)?.values, ["first"]);
});
