import { expect } from "playwright/test";
import { channelOpen, send, test } from "../demo.js";

test("WebRTC peers signal in the new room after changing settings", async ({ page, context, demo }) => {
  const alice = page;
  const bob = await context.newPage();
  const url = demo("webrtcchat", "first");
  await Promise.all([alice.goto(url), bob.goto(url)]);
  await Promise.all([channelOpen(alice), channelOpen(bob)]);

  await alice.fill("#room-key-input", "second");
  await Promise.all([
    alice.waitForRequest(req => req.url().endsWith("/plyswap") && req.method() === "POST" &&
      req.postDataJSON().room === Buffer.from("second").toString("base64url")),
    alice.dispatchEvent("#room-key-input", "change"),
  ]);
  await bob.fill("#room-key-input", "second");
  await bob.dispatchEvent("#room-key-input", "change");
  await Promise.all([channelOpen(alice, 2), channelOpen(bob, 2)]);

  await send(alice, "Hello room two");
  await send(bob, "Hi Alice");
  await expect(alice.locator("#chat-log")).toContainText("sent: Hello room two");
  await expect(bob.locator("#chat-log")).toContainText("received: Hello room two");
  await expect(bob.locator("#chat-log")).toContainText("sent: Hi Alice");
  await expect(alice.locator("#chat-log")).toContainText("received: Hi Alice");
});
