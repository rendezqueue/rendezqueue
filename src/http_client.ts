import type { ClientState, Mode, RendezqueueClient } from "./client.js";
import type { Message } from "./plyswap.js";
import { REQUEST_LIMIT, RESPONSE_LIMIT, REJECTION, decodeResponse, encodeRequest } from "./plyswap_wire.js";

interface PollRun {
  nextPollTime: number;
  nextRetryTime: number;
}

async function exchange(
  endpoint: string,
  room: string,
  message: Message,
): Promise<Message | null> {
  const body = encodeRequest(message, room, 7);
  const bodyBytes = new TextEncoder().encode(body).length;
  if (bodyBytes > REQUEST_LIMIT) {
    throw new Error("not sent: request exceeds 1 MiB; frozen batch remains retained");
  }
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
      body,
    });
  } catch (error) {
    throw new Error(
      `transport failed; delivery is uncertain: ${(error as Error).message}`,
    );
  }
  if (response.status !== 200 && response.status !== 409) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}; delivery may have occurred`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (
    contentType.includes(",") ||
    contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
  ) {
    await response.body?.cancel();
    throw new Error("invalid response content type; delivery is uncertain");
  }
  const bytes = await readResponse(response);
  if (response.status === 409) {
    if (new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) !== REJECTION) {
      throw new Error("not a PlySwap protocol rejection; delivery is uncertain");
    }
    return null;
  }
  const decoded = decodeResponse(bytes);
  if (decoded.room !== room) {
    throw new Error("response room does not match request; delivery is uncertain");
  }
  if (decoded.self !== message.self) {
    throw new Error("response self does not match request; delivery is uncertain");
  }
  return decoded.message;
}

async function readResponse(response: Response): Promise<Uint8Array> {
  // Fetch handles framing/decompression; bound the decoded bytes, not Content-Length.
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > RESPONSE_LIMIT) {
          await reader.cancel();
          throw new Error("response exceeds size limit; delivery is uncertain");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader?.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export class HttpTransport {
  private previousNext = false;
  private readyMode: Mode | null = null;
  private run: PollRun | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly client: RendezqueueClient, private readonly core: ClientState) {}

  start(): void {
    this.run = { nextPollTime: performance.now(), nextRetryTime: 0 };
    void this.poll();
  }

  stop(): void {
    this.run = null;
    this.clearTimer();
  }

  wake(): void {
    const run = this.run;
    if (run !== null && !this.client.is_polling && this.inputReady()) {
      run.nextPollTime = Math.min(
        run.nextPollTime, Math.max(performance.now(), run.nextRetryTime),
      );
      this.schedule(run);
    }
  }

  private inputReady(): boolean {
    return this.core.peer !== "" && this.core.batch === null && this.core.queued.length > 0;
  }

  private clearTimer(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  private schedule(run: PollRun): void {
    if (this.run !== run || this.client.is_polling) return;
    this.clearTimer();
    const timer = setTimeout(() => {
      if (this.run !== run || this.pollTimer !== timer) return;
      this.pollTimer = null;
      void this.poll();
    }, Math.min(2_147_483_647, Math.max(0, Math.ceil(run.nextPollTime - performance.now()))));
    this.pollTimer = timer;
  }

  async poll(): Promise<void> {
    if (this.client.is_polling) return;
    const owner = this.run;
    if (owner !== null && performance.now() < owner.nextPollTime) {
      this.schedule(owner);
      return;
    }
    this.clearTimer();
    this.client.is_polling = true;
    let packet: ReturnType<ClientState["send"]> = null;
    let successful = false;
    try {
      const generation = this.core.generation;
      const peer = this.core.peer;
      const previousAdvertised = this.core.previousAdvertised;
      const mode: Mode = this.readyMode ?? (
        !this.inputReady() && this.previousNext && this.core.previous !== null
          ? "previous" : "current"
      );
      this.readyMode = null;
      this.previousNext = mode === "current";
      packet = this.core.send(mode);
      if (packet === null) return;
      const reply = await exchange(this.client.url, this.client.room, packet.request);
      const completion = this.core.accept(packet, reply);
      successful = true;
      if (this.core.generation !== generation) {
        this.readyMode = this.core.previousAdvertised ? "current" : "previous";
      } else if (peer === "" && this.core.peer !== "") {
        this.readyMode = "current";
      } else if (!previousAdvertised && this.core.previousAdvertised) {
        this.readyMode = "current";
      } else if (reply === null && packet.request.isReference()) {
        this.readyMode = mode;
      }
      if (completion !== null && this.client.on_data) {
        this.client.on_data(completion.values);
      }
    } catch (error) {
      successful = false;
      if (packet !== null) this.core.timeout(packet);
      try {
        this.client.on_error(error);
      } catch (observerError) {
        console.error("Rendezqueue error callback failed", observerError);
      }
    } finally {
      this.client.is_polling = false;
      const run = this.run;
      if (run !== null) {
        const now = performance.now();
        if (!successful || run !== owner) {
          run.nextRetryTime = now + this.client.poll_interval_ms;
          run.nextPollTime = run.nextRetryTime;
        } else {
          run.nextRetryTime = 0;
          run.nextPollTime = this.readyMode !== null || this.inputReady()
            ? now : now + this.client.poll_interval_ms;
        }
        this.schedule(run);
      }
    }
  }
}
