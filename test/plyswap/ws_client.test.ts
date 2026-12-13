import { strict as assert } from "node:assert";
import { on, once } from "node:events";
import { test, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { Message, type MessageInit } from "../../src/plyswap.js";
import { decodeRequest, encodeRequest } from "../../src/plyswap_wire.js";
import { RendezqueueClient } from "../../src/client.js";

async function listen() {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const connections = on(server, "connection");
  return {
    url: `ws://127.0.0.1:${address.port}/`,
    async connect() {
      const { value: [socket] } = await connections.next() as { value: [WebSocket] };
      const messages = on(socket, "message");
      return async () => {
        const { value: [frame] } = await messages.next() as { value: [Buffer] };
        const { room, message } = decodeRequest(frame);
        return { message, socket, reply(fields: Omit<MessageInit, "self"> = {}) {
          socket.send(encodeRequest(new Message({ self: message.self, ...fields }), room, 7));
        } };
      };
    },
    close() {
      for (const socket of server.clients) socket.terminate();
      return new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

for (const cut of [false, true]) {
  test(`a crossed push delivers immediately (${cut ? "reconnect" : "intact connection"})`, async () => {
    const peer = await listen();
    const deliveries: string[][] = [];
    const client = new RendezqueueClient({ url: peer.url, room: "r", hue: "a", poll_interval_ms: 1,
      on_error: () => undefined,
      on_data(values) {
        deliveries.push(values);
        if (values[0] === "second") client.send("answer");
      },
    });
    try {
      client.start();
      let read = await peer.connect();
      const opening = await read();
      opening.reply({ peer: "b" });
      const bound = await read();
      client.send("hi");
      const full = await read();
      assert.deepEqual(full.message.values, ["hi"]);
      const observation = { next: "b1", values: ["hello"] };
      bound.reply(observation);
      let source = full;
      if (cut) {
        full.socket.close();
        read = await peer.connect();
        source = await read();
        assert.ok(source.message.equals(full.message));
      }
      const next = await read(); // No reply to the FULL or its replay.
      assert.equal(next.message.peer, "b1");
      source.reply(observation);
      next.reply({ next: "b2", values: ["second"] });
      const sealed = await read();
      assert.equal(sealed.message.self, next.message.self);
      assert.deepEqual(sealed.message.values, []);
      const answer = (await read()).message;
      assert.equal(answer.self, sealed.message.next);
      assert.equal(answer.peer, "b2");
      assert.deepEqual(answer.values, ["answer"]);
      assert.deepEqual(deliveries, [["hello"], ["second"]]);
    } finally {
      client.stop();
      await peer.close();
    }
  });
}

test("restart inside on_error waits for one retry interval, even on synchronous failure", () => {
  vi.useFakeTimers();
  let attempts = 0;
  vi.stubGlobal("WebSocket", class {
    constructor() {
      attempts++;
      throw new Error("socket blocked");
    }
  });
  const client = new RendezqueueClient({
    url: "ws://localhost/", room: "r", hue: "a", poll_interval_ms: 200,
    on_data() {},
    on_error() {
      client.stop();
      if (attempts === 1) client.start();
    },
  });
  try {
    client.start();
    vi.advanceTimersByTime(199);
    assert.equal(attempts, 1);
    vi.advanceTimersByTime(1);
    assert.equal(attempts, 2);
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    client.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

test("restart inside delivery restores the previous FULL before sending queued callback data", async () => {
  const peer = await listen();
  const deliveries: string[][] = [];
  const client = new RendezqueueClient({ url: peer.url, room: "r", hue: "a", on_data: values => {
    deliveries.push(values);
    client.send("answer");
    client.stop();
    client.start();
  } });
  try {
    client.send("first");
    client.start();
    const before = await peer.connect();
    const opening = await before();
    opening.reply({ peer: "b" });
    const published = await before();
    published.reply({ next: "b-1", values: ["question"] });
    const after = await peer.connect();
    const restore = await after();
    assert.ok(restore.message.equals(published.message));
    restore.reply({ next: "b-1", values: ["question"] });
    const next = await after();
    assert.equal(next.message.self, published.message.next);
    assert.deepEqual(next.message.values, ["answer"]);
    assert.deepEqual(deliveries, [["question"]]);
  } finally {
    client.stop();
    await peer.close();
  }
});
