import { expect } from "playwright/test";
import { expectIdle, send, test } from "../demo.js";

test("separate rooms echo locally without discovering each other", async ({ page, context, demo }) => {
  const bob = await context.newPage();
  await Promise.all([
    page.goto(demo("webchat", "room1", "Alice")),
    bob.goto(demo("webchat", "room2", "Bob")),
  ]);
  await Promise.all([send(page, "A1"), send(bob, "B1")]);
  await Promise.all([expectIdle(page, "room1"), expectIdle(bob, "room2")]);
  await expect(page.locator(".message")).toHaveText([/Alice: A1$/]);
  await expect(bob.locator(".message")).toHaveText([/Bob: B1$/]);
});
