# PlySwap over WebSocket

Upgrade the HTTP POST path. Use one socket per room. Each text frame contains one ordinary PlySwap JSON object, including `room`. Use the HTTP byte encodings and size limits.

An accepted publication gets **one ordinary reply**, just like HTTP. A bare `{room,self}` means nothing is ready. In that case the server watches the latest publication and pushes the observation when it becomes available. There is no extra ACK before an immediate result.

```text
A → server  {"room":"game","self":"a"}
server → A  {"room":"game","self":"a"}
B → server  {"room":"game","self":"b"}
server → B  {"room":"game","self":"b","peer":"a"}
server → A  {"room":"game","self":"a","peer":"b"}
```

Only order on one socket matters. Handle immediate replies and later pushes alike: ignore old `self` IDs, use `peer` for discovery, and complete a bound generation on `next`, even with no values. A bare reply cannot complete a generation.

### Executable wire scenarios

- [Duplex](../test/plyswap/websocket/duplex.sxpb): discovery, DATA, sealed EMPTY and a zero-length byte string.
- [Crossed send](../test/plyswap/websocket/crossed-send.sxpb): the queued push and immediate reply are identical.
- [Reconnect](../test/plyswap/websocket/reconnect.sxpb): abandon a socket without reading its reply and replay the same FULL.

Without `chan`, a step is an HTTP `req`/`res` pair.
With `chan`, the first `req` opens a WebSocket.
Each `req` sends one frame and each `res` reads the next frame on that channel.
Either can stand alone.
When both appear, send first, then read: the next frame might be an earlier push.

`(close +true)` abandons unread frames on the named channel.
Channel names are local to the scenario, never sent on the wire.

Run `npm run test:unit -- test/plyswap/websocket.test.ts` against the JS server.

### Recovery

A push can cross a newer send for the same `self`. Consume the observation once and retain the whole local batch as the previous FULL, even if the server never saw it. Seal an idle EMPTY with its successor before publishing the new generation. On reconnect send previous then current without waiting in between. Retrying current alone can strand the other peer one generation behind.

A response does not confirm a particular upload. WebSocket clients do not use cache references. Use fresh IDs, preserve the retained state across reconnects, and ignore callbacks from replaced sockets. Malformed or rejected publications close the socket.

The server sends native Ping frames at half the TTL (normally 10 seconds). A timely Pong refreshes the two most recently admitted distinct IDs. Missing Pong closes the socket. Browsers answer Ping automatically.
