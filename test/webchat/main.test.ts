import { expect } from "playwright/test";
import { send, test } from "../demo.js";

test("webchat delivers both directions and preserves send order across turns", async ({ page, context, demo }) => {
  // A burst can span several two-second polling intervals.
  const delivery = { timeout: 15_000 };
  const alice = page;
  const bob = await context.newPage();
  await Promise.all([
    alice.goto(demo("webchat", "chat", "Alice")),
    bob.goto(demo("webchat", "chat", "Bob")),
  ]);
  await send(alice, "A1");
  await send(alice, "A2");
  await send(bob, "B1");
  await expect(bob.locator(".theirs")).toHaveText([/Alice: A1$/, /Alice: A2$/], delivery);
  await expect(alice.locator(".theirs")).toHaveText([/Bob: B1$/], delivery);

  await send(bob, "B2");
  await send(bob, "B3");
  await send(alice, "A3");
  await expect(alice.locator(".theirs")).toHaveCount(3, delivery);
  await send(alice, "A4");
  await send(alice, "A5");

  const fromAlice = [1, 2, 3, 4, 5].map(n => new RegExp(`Alice: A${n}$`));
  const fromBob = [1, 2, 3].map(n => new RegExp(`Bob: B${n}$`));
  await expect(alice.locator(".mine")).toHaveText(fromAlice);
  await expect(bob.locator(".theirs")).toHaveText(fromAlice, delivery);
  await expect(bob.locator(".mine")).toHaveText(fromBob);
  await expect(alice.locator(".theirs")).toHaveText(fromBob);
});
