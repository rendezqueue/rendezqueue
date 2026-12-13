import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { test as base, expect, type Page } from "playwright/test";

type Demo = (app: "webchat" | "webrtcchat" | "webdual", room?: string, user?: string) => string;

export const test = base.extend<{ demo: Demo }>({
  demo: async ({ context }, use) => {
    const errors: Error[] = [];
    context.on("weberror", event => errors.push(event.error()));
    const server = spawn(process.execPath, [
      "dist/src/server/main.js", "--http_path=/plyswap", "--tryswap_http_path=/tryswap", "--demo_urlpath=demo",
    ], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const lines = createInterface({ input: server.stdout });
      const first = await lines[Symbol.asyncIterator]().next();
      const endpoint = first.value?.match(/http:\/\/127\.0\.0\.1:\d+\/plyswap/)?.[0];
      if (!endpoint) throw new Error("Demo server did not announce its endpoint");
      await use((app, room, user) => {
        const page = new URL(`/demo/${app}/index.html`, endpoint);
        page.hostname = "localhost"; // Exercise a cross-origin client.
        page.searchParams.set("url", app === "webdual" ? new URL("/tryswap", endpoint).href : endpoint);
        if (room) page.searchParams.set("room", room);
        if (user) page.searchParams.set("user", user);
        return page.href;
      });
      expect(errors).toEqual([]);
    } finally {
      server.kill();
    }
  },
});

export async function send(page: Page, text: string) {
  await page.fill("#message-input", text);
  await page.click("#chat-form button");
}

// Inspect a completed poll, not the absence of UI activity after a sleep.
export async function expectIdle(page: Page, room: string) {
  const response = await page.waitForResponse(res =>
    res.url().endsWith("/plyswap") && res.request().method() === "POST");
  const request = response.request().postDataJSON();
  expect(request.room).toBe(Buffer.from(room).toString("base64url"));
  expect(await response.json()).toEqual({ b64: 7, room: request.room, self: request.self });
}

export async function channelOpen(page: Page, count = 1) {
  const opened = page.locator(".message").filter({ hasText: "WebRTC data channel is open" });
  await expect(opened).toHaveCount(count, { timeout: 15_000 });
}
