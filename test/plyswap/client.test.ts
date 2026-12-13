import { strict as assert } from "assert";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { onTestFinished, test, vi } from "vitest";
import * as http from "node:http";
import { EventEmitter, on, once } from "node:events";
import { gzipSync } from "node:zlib";
import { RendezqueueClient, ClientState } from "../../src/client.js";
import { Message } from "../../src/plyswap.js";
import { PlySwapCache } from "../../src/plyswap_cache.js";
import { RESPONSE_LIMIT, REJECTION, decodeRequest, encodeResponse } from "../../src/plyswap_wire.js";

test.each(["http", "ws"])("HTTP + %s exchange two generations without pairing across rooms", async protocol => {
  const main = fileURLToPath(new URL("../../dist/src/server/main.js", import.meta.url));
  const server = spawn(process.execPath, [main]);
  onTestFinished(() => {
    server.kill();
  });
  const lines = createInterface({ input: server.stdout });
  const [line] = await once(lines, "line");
  lines.close();
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
  assert.ok(url, line);

  function peer(hue: string, endpoint: string, room = "chat") {
    const events = new EventEmitter();
    const batches = on(events, "batch");
    const client = new RendezqueueClient({
      url: endpoint, room, hue, poll_interval_ms: 20,
      on_error: error => events.emit("error", error),
      on_data: values => events.emit("batch", values),
    });
    onTestFinished(() => client.stop());
    return { client, read: async () => (await batches.next()).value[0] };
  }

  // Leave a tempting opening in another room before either chat client starts.
  const outsider = peer("Eve", url, "other");
  outsider.client.send("hello?");
  await outsider.client._poll();
  assert.ok(outsider.client.currentAdvertised);

  const alice = peer("Alice", url);
  const bob = peer("Bob", url.replace("http:", protocol + ":"));
  alice.client.send("A1");
  alice.client.send("A2");
  bob.client.send("B1");
  alice.client.start();
  bob.client.start();
  assert.deepEqual(await bob.read(), ["A1", "A2"]);
  assert.deepEqual(await alice.read(), ["B1"]);

  bob.client.send("B2");
  alice.client.send("A3");
  assert.deepEqual(await alice.read(), ["B2"]);
  assert.deepEqual(await bob.read(), ["A3"]);
});

test("retains a frozen batch and queued tail through reference expiry", () => {
  let now = 0;
  const cache = new PlySwapCache(20, () => now);
  const client = new ClientState("a");
  const turn = () => {
    const packet = client.send("current");
    assert.ok(packet);
    const reply = cache.serve("room", packet.request);
    return client.accept(packet, reply?.message ?? null);
  };
  cache.serve("room", new Message({ self: "b" }));
  turn();
  assert.equal(client.peer, "b");
  client.enqueue("");
  turn();
  assert.equal(client.currentCached, true);
  client.enqueue("tail");

  now = 21;
  cache.sweep();
  const reference = client.send("current");
  assert.ok(reference);
  assert.equal(reference.request.isReference(), true);
  assert.equal(cache.serve("room", reference.request), null);
  client.accept(reference, null);
  const recovery = client.send("current");
  assert.ok(recovery);
  assert.deepEqual(recovery.request.values, [""]);
  const recovered = cache.serve("room", recovery.request);
  assert.ok(recovered);
  client.accept(recovery, recovered.message);
  cache.serve("room", new Message({ self: "b", peer: "a#0", next: "b1", values: ["reply"] }));
  assert.deepEqual(turn(), { values: ["reply"], generation: 1 });
  assert.equal(client.currentAdvertised, false);
  assert.deepEqual(client.stored(), ["", "tail"]);
  const next = client.send("current");
  assert.ok(next);
  assert.deepEqual(next.request.values, ["tail"]);
  const nextReply = cache.serve("room", next.request);
  assert.ok(nextReply);
  client.accept(next, nextReply.message);
  assert.equal(client.currentAdvertised, true);
});

test("unflagged Latin-1 room names must fit the UTF-8 request budget", () => {
  assert.throws(() => new RendezqueueClient({
    url: "ws://localhost/", room: "ÿ".repeat(512 * 1024), b64: 0, hue: "alice",
    on_data: () => assert.fail(),
  }), /exceeds 1 MiB/);
});

test("rejects non-byte input before it enters the retained queue", () => {
  const client = new ClientState("a");
  client.enqueue("\u0000\u00ff");
  assert.throws(() => client.enqueue("hello 👋"));
  assert.deepEqual(client.stored(), ["\u0000\u00ff"]);
});

test("does not redirect a retained request to another endpoint", async () => {
  let redirect = true;
  let forwarded = 0;
  const seen: string[] = [];
  const cache = new PlySwapCache();
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/other") forwarded++;
    const envelope = decodeRequest(body);
    seen.push(envelope.message.self);
    if (redirect) {
      res.writeHead(307, { Location: "/other" });
      res.end();
    } else {
      res.setHeader("Content-Type", "application/json");
      const reply = cache.serve(envelope.room, envelope.message);
      assert.ok(reply);
      res.end(encodeResponse(reply, 7));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as import("node:net").AddressInfo).port;
    const errors: unknown[] = [];
    const client = new RendezqueueClient({
      url: `http://127.0.0.1:${port}/fixed`, room: "r", hue: "a",
      on_data: () => assert.fail("unexpected delivery"), on_error: e => errors.push(e),
    });
    await client._poll();
    assert.equal(forwarded, 0);
    assert.equal(errors.length, 1);
    assert.equal(client.currentAdvertised, false);
    redirect = false;
    await client._poll();
    assert.equal(client.currentAdvertised, true);
    assert.deepEqual(seen, [seen[0], seen[0]]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("exchanges through HTTP compression using fetch's decoded response stream", async () => {
  const cache = new PlySwapCache();
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const envelope = decodeRequest(body);
    const reply = cache.serve(envelope.room, envelope.message);
    const encoded = gzipSync(reply ? encodeResponse(reply, 7) : REJECTION);
    res.writeHead(reply ? 200 : 409, {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
      "Content-Length": encoded.length,
    });
    res.end(encoded);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/`;
    const errors: unknown[] = [];
    const aliceReceived: string[] = [];
    const bobReceived: string[] = [];
    const alice = new RendezqueueClient({ url, room: "r", hue: "a",
      on_data: values => aliceReceived.push(...values), on_error: e => errors.push(e) });
    const bob = new RendezqueueClient({ url, room: "r", hue: "b",
      on_data: values => bobReceived.push(...values), on_error: e => errors.push(e) });
    alice.send("hello through compression");
    bob.send("reply through compression");
    await alice._poll();
    await bob._poll();
    await alice._poll();
    await bob._poll();
    await alice._poll();
    await bob._poll();
    assert.deepEqual(errors, []);
    assert.deepEqual(aliceReceived, ["reply through compression"]);
    assert.deepEqual(bobReceived, ["hello through compression"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("only the exact 409 body is a protocol rejection", async () => {
  let body = "\uFEFF" + REJECTION;
  vi.stubGlobal("fetch", async () => new Response(body, {
    status: 409, headers: { "Content-Type": "application/json" },
  }));
  try {
    const errors: unknown[] = [];
    const client = new RendezqueueClient({
      url: "http://localhost/", room: "r", hue: "a",
      on_data: () => assert.fail("unexpected delivery"), on_error: e => errors.push(e),
    });
    await client._poll();
    assert.equal(errors.length, 1);
    body = REJECTION;
    await client._poll();
    assert.equal(errors.length, 1);
    body = REJECTION + " ";
    await client._poll();
    assert.equal(errors.length, 2);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("cancels an oversized response before waiting for its end", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(RESPONSE_LIMIT));
      controller.enqueue(new Uint8Array(1));
      // Never closes: checking size only after text() would hang.
    },
    cancel() {
      cancelled = true;
    },
  });
  vi.stubGlobal("fetch", async () => new Response(stream, {
    headers: { "Content-Type": "application/json" },
  }));
  try {
    const errors: unknown[] = [];
    const client = new RendezqueueClient({
      url: "http://localhost/", room: "r", hue: "a",
      on_data: () => assert.fail("unexpected delivery"), on_error: e => errors.push(e),
    });
    await client._poll();
    assert.equal(cancelled, true);
    assert.equal(errors.length, 1);
    assert.equal(client.is_polling, false);
    assert.equal(client.currentAdvertised, false);
  } finally {
    vi.unstubAllGlobals();
  }
});
