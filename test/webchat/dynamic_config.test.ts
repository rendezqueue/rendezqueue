import { expect } from "playwright/test";
import { expectIdle, send, test } from "../demo.js";

test("webchat publishes in the selected room after a settings change", async ({ page, context, demo }) => {
  await Promise.all([expectIdle(page, "default-room"), page.goto(demo("webchat"))]);
  await page.fill("#room-key-input", "room1");
  await Promise.all([expectIdle(page, "room1"), page.dispatchEvent("#room-key-input", "change")]);

  const bob = await context.newPage();
  await bob.goto(demo("webchat", "room1", "Bob"));
  await send(bob, "Hello 👋");
  await expect(page.locator(".theirs")).toHaveText(/Bob: Hello 👋$/, { timeout: 15_000 });
});
