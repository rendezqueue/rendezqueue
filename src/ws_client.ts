import type { ClientState, RendezqueueClient } from "./client.js";
import { RESPONSE_LIMIT, decodeResponse, encodePublication } from "./plyswap_wire.js";

export class SocketTransport {
  private socket: WebSocket | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private reportingError = false;
  private delivering = false;

  constructor(private readonly client: RendezqueueClient, private readonly core: ClientState) {}

  wake(): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN && !this.delivering && this.core.inputReady) {
      this.publish(this.socket, false);
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private failed(error: unknown): void {
    this.stop();
    if (this.client.is_stopped) return;
    this.reportingError = true;
    try {
      this.client.on_error(error);
    } catch (observerError) {
      console.error(observerError);
    } finally {
      this.reportingError = false;
    }
    if (!this.client.is_stopped) {
      this.timer = setTimeout(() => this.start(), Math.min(2_147_483_647, this.client.poll_interval_ms));
    }
  }

  start(): void {
    // A restart inside on_error opts into the pending retry, not an immediate attempt.
    if (this.reportingError) return;
    try {
      const socket = new WebSocket(this.client.url);
      this.socket = socket;
      this.timer = setTimeout(() => this.failed(new Error("WebSocket open timed out")), 10_000);
      socket.onopen = () => {
        if (this.socket !== socket) return;
        clearTimeout(this.timer);
        this.publish(socket, true);
      };
      socket.onmessage = event => {
        if (this.socket !== socket) return;
        try {
          this.receive(event.data, socket);
        } catch (error) {
          if (this.socket === socket) this.failed(error);
        }
      };
      socket.onclose = () => {
        if (this.socket === socket) this.failed(new Error("WebSocket closed; delivery uncertain"));
      };
    } catch (error) {
      this.failed(error);
    }
  }

  private publish(socket: WebSocket, replay: boolean): void {
    try {
      if (replay && this.core.previous) {
        socket.send(encodePublication(this.core.previous, this.client.room, this.client.b64));
      }
      socket.send(encodePublication(this.core.prepareCurrent(), this.client.room, this.client.b64));
    } catch (error) {
      this.failed(error);
    }
  }

  private receive(data: unknown, socket: WebSocket): void {
    if (typeof data !== "string" || data.length > RESPONSE_LIMIT ||
      (3 * data.length > RESPONSE_LIMIT && new TextEncoder().encode(data).length > RESPONSE_LIMIT)) {
      throw new Error("invalid or oversized WebSocket reply");
    }
    const { room, message } = decodeResponse(data);
    if (room !== this.client.room) throw new Error("unexpected PlySwap room");
    const peer = this.core.peer;
    const event = this.core.observe(message);
    if (!event && peer === this.core.peer) return;
    if (event) {
      // Callback input belongs to the new generation, after any EMPTY seal.
      this.delivering = true;
      try {
        this.client.on_data(event.values);
      } finally {
        this.delivering = false;
      }
    }
    if (this.socket === socket) this.publish(socket, !!event && this.core.previous?.values.length === 0);
  }
}
