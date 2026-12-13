import { expect } from "playwright/test";
import { expectIdle, test } from "../demo.js";

test("WebRTC peers in different rooms stay unpaired", async ({ page, context, demo }) => {
  const bob = await context.newPage();
  await Promise.all([page.goto(demo("webrtcchat", "room1")), bob.goto(demo("webrtcchat", "room2"))]);
  await Promise.all([expectIdle(page, "room1"), expectIdle(bob, "room2")]);
  for (const peer of [page, bob]) {
    await expect(peer.locator(".message")).toHaveText([/Waiting for another user/]);
  }
});

test("webchat and WebRTC default to different rooms", async ({ page, context, demo }) => {
  const rtc = await context.newPage();
  await Promise.all([page.goto(demo("webchat")), rtc.goto(demo("webrtcchat"))]);
  await Promise.all([expectIdle(page, "default-room"), expectIdle(rtc, "default-webrtc-room")]);
  await expect(page.locator(".message")).toHaveCount(0);
});
