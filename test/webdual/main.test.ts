import { expect } from "playwright/test";
import { test } from "../demo.js";

test("webdual swaps both messages over HTTP TrySwap", async ({ page, demo }) => {
  await page.goto(demo("webdual"));
  await expect(page.locator("body")).toContainText("Bonjour from Bob!");
  await expect(page.locator("body")).toContainText("Allo from Alice!");
});
