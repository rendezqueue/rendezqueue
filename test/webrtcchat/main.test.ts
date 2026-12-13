import { expect } from "playwright/test";
import { channelOpen, send, test } from "../demo.js";

test("WebRTC reconnects after reload using HTTP signaling", async ({ page, context, demo }) => {
  const alice = page;
  const bob = await context.newPage();
  const url = demo("webrtcchat", "call");
  await Promise.all([alice.goto(url), bob.goto(url)]);

  async function exchange(turn: number) {
    await Promise.all([channelOpen(alice), channelOpen(bob, turn)]);
    const greeting = `Hello Bob, turn ${turn}`;
    const answer = `Hello Alice, turn ${turn}`;
    await send(alice, greeting);
    await send(bob, answer);
    await expect(alice.locator("#chat-log")).toContainText("sent: " + greeting);
    await expect(bob.locator("#chat-log")).toContainText("received: " + greeting);
    await expect(bob.locator("#chat-log")).toContainText("sent: " + answer);
    await expect(alice.locator("#chat-log")).toContainText("received: " + answer);
  }

  await exchange(1);
  await alice.reload();
  await exchange(2);
});
