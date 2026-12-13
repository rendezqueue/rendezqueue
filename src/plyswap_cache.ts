/*
 * Volatile per-ID inactivity policy; not part of the clock-free protocol.
 *
 * One PlySwap core per room; each observed self ID refreshes its own
 * activity timestamp. Idle rooms and idle IDs expire after ttl.
 */

import { Message, PlySwap, PlySwapResponse } from "./plyswap.js";

export const DEFAULT_TTL = 20;

interface Room {
  core: PlySwap;
  refreshed: Map<string, number>;
  waiting: Map<string, Set<() => void>>;
}

export class PlySwapCache {
  readonly ttl: number;
  private readonly clock: () => number;
  private readonly rooms = new Map<string, Room>();

  constructor(ttl: number = DEFAULT_TTL, clock?: () => number) {
    if (
      typeof ttl !== "number" ||
      !Number.isFinite(ttl) ||
      ttl <= 0
    ) {
      throw new Error("PlySwap TTL must be finite and positive");
    }
    this.ttl = ttl;
    this.clock = clock ?? (() => performance.now() / 1000);
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  serve(room: string, request: Message, now?: number): PlySwapResponse | null {
    const at = now ?? this.clock();
    let state = this.rooms.get(room);
    if (state === undefined) {
      state = { core: new PlySwap(), refreshed: new Map(), waiting: new Map() };
    }
    expireRoom(state, at, this.ttl);
    const before = state.core.rows.get(request.self);
    const result = state.core.serve(request);
    if (result !== null) {
      state.refreshed.set(request.self, at);
    }
    if (state.core.rows.size > 0) {
      this.rooms.set(room, state);
    } else {
      this.rooms.delete(room);
    }
    if (result === null) return null;
    if (state.waiting.size) {
      const row = state.core.rows.get(request.self);
      if (row && before?.peer !== row.peer) {
        for (const notify of state.waiting.get("") ?? []) notify();
      }
      if (row?.next && before?.next !== row.next) {
        for (const notify of state.waiting.get(request.self) ?? []) notify();
      }
    }
    return new PlySwapResponse(room, result);
  }

  /** Called synchronously after an accepted request with an empty reply. */
  wait(room: string, request: Message, deliver: (reply: PlySwapResponse) => void): () => void {
    const self = request.self;
    const state = this.rooms.get(room);
    const row = state?.core.rows.get(self);
    if (!state || !row) throw new Error("cannot wait without an admitted request");
    const peer = request.isReference() ? row.peer : request.peer;
    let watchers = state.waiting.get(peer);
    if (!watchers) state.waiting.set(peer, watchers = new Set());
    const cancel = () => {
      if (watchers.delete(notify) && watchers.size === 0) state.waiting.delete(peer);
    };
    const notify = () => {
      if (!state.core.rows.has(self)) return;
      const message = state.core.reply(self, peer);
      if (message.peer === "" && message.next === "") return;
      cancel();
      deliver(new PlySwapResponse(room, message));
    };
    watchers.add(notify);
    return cancel;
  }

  /** A heartbeat renews only this socket's admitted IDs; never recreate an expired row. */
  refresh(room: string, ids: readonly string[]): boolean {
    const state = this.rooms.get(room);
    if (!state) return false;
    const now = this.clock();
    if (ids.some(id => now - (state.refreshed.get(id) ?? -Infinity) >= this.ttl)) return false;
    for (const id of ids) state.refreshed.set(id, now);
    return true;
  }

  sweep(now?: number): void {
    const at = now ?? this.clock();
    for (const [room, state] of [...this.rooms]) {
      expireRoom(state, at, this.ttl);
      if (state.core.rows.size === 0) {
        this.rooms.delete(room);
      }
    }
  }
}

function expireRoom(state: Room, now: number, ttl: number): void {
  for (const [self, refreshed] of [...state.refreshed]) {
    if (now - refreshed >= ttl) {
      state.refreshed.delete(self);
      state.core.rows.delete(self);
    }
  }
}
