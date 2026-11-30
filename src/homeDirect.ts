/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Direct connections between a device and its home computer: a WebRTC data channel set up through a slow path (the
 * user's own drive as a mailbox, or the relay), so devices on different networks reach each other without the relay
 * carrying their data. Every message on the channel is the same sealed request or answer as on the home network.
 */
import type { Sync } from './engine.js';
import { homeVersionNotice, requestIdOf } from './homeChannel.js';
import { SyncError } from './types.js';

/**
 * Where devices learn their own public address for a direct connection. Cloudflare's, which hosts the Tiamat account
 * server already, so a direct connection brings in no other company.
 * @public
 */
export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];

/**
 * The WebRTC this runtime has: the browser's own, or a library such as `werift` in Node.
 * @public
 */
export interface HomeDirectRtc {
  /** The `RTCPeerConnection` class to build connections with: `globalThis.RTCPeerConnection`, or a library's. */
  readonly RTCPeerConnection: new (config: RTCConfiguration) => RTCPeerConnection;
  /** Default {@link DEFAULT_ICE_SERVERS}. */
  readonly iceServers?: readonly RTCIceServer[];
}

// 16 KiB is the message size every WebRTC stack takes; larger messages are cut into frames this size.
const FRAME_BYTES = 16 * 1024 - 5;
// A 4-byte message number and a 1-byte flag (1 on the last frame) before each frame's bytes.
const FRAME_HEADER = 5;
const GATHER_MS = 5_000;
const OPEN_MS = 15_000;
// The most bytes one message may be on a direct channel, as on the home network.
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
// Half-received messages one channel may hold at once, and their bytes together; the other side is broken past either.
const MAX_PARTIAL_MESSAGES = 32;
const MAX_PARTIAL_BYTES = MAX_MESSAGE_BYTES;

const toBytes = (data: unknown): Uint8Array | null => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
};

/** One data channel carrying whole messages, each cut into frames and put back together on the other side. */
export class DirectChannel {
  closed = false;
  private serial = 0;
  private readonly partial = new Map<number, { parts: Uint8Array[]; size: number }>();
  private partialBytes = 0;
  private readonly listeners = new Set<(bytes: Uint8Array) => void>();
  private readonly closers = new Set<() => void>();

  constructor(
    private readonly pc: RTCPeerConnection,
    private readonly channel: RTCDataChannel,
  ) {
    channel.binaryType = 'arraybuffer';
    channel.onmessage = (event) => {
      const frame = toBytes(event.data);
      if (!frame || frame.length < FRAME_HEADER) return;
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const id = view.getUint32(0);
      const last = frame[4] === 1;
      const known = this.partial.get(id);
      if (!known && !last && this.partial.size >= MAX_PARTIAL_MESSAGES) {
        this.close();
        return;
      }
      const entry = known ?? { parts: [], size: 0 };
      const body = frame.length - FRAME_HEADER;
      entry.parts.push(frame.slice(FRAME_HEADER));
      entry.size += body;
      if (!last) this.partialBytes += body;
      if (entry.size > MAX_MESSAGE_BYTES || this.partialBytes > MAX_PARTIAL_BYTES) {
        this.close();
        return;
      }
      if (!last) {
        if (!known) this.partial.set(id, entry);
        return;
      }
      if (known) {
        this.partial.delete(id);
        this.partialBytes -= entry.size - body;
      }
      const whole = new Uint8Array(entry.size);
      let at = 0;
      for (const p of entry.parts) {
        whole.set(p, at);
        at += p.length;
      }
      for (const listen of this.listeners) listen(whole);
    };
    channel.onclose = () => this.close();
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.close();
    };
  }

  onMessage(listen: (bytes: Uint8Array) => void): void {
    this.listeners.add(listen);
  }

  /** Calls `fn` once the channel closes; the result stops that. */
  onClose(fn: () => void): () => void {
    if (this.closed) {
      fn();
      return () => undefined;
    }
    this.closers.add(fn);
    return () => this.closers.delete(fn);
  }

  send(bytes: Uint8Array): void {
    if (this.closed) throw new SyncError('http', 'the direct connection to the home computer closed');
    const id = this.serial++ >>> 0;
    for (let at = 0; at === 0 || at < bytes.length; at += FRAME_BYTES) {
      const part = bytes.subarray(at, at + FRAME_BYTES);
      const frame = new Uint8Array(FRAME_HEADER + part.length);
      new DataView(frame.buffer).setUint32(0, id);
      frame[4] = at + FRAME_BYTES >= bytes.length ? 1 : 0;
      frame.set(part, FRAME_HEADER);
      this.channel.send(frame);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.channel.close();
      this.pc.close();
    } catch {}
    this.partial.clear();
    this.partialBytes = 0;
    const closers = [...this.closers];
    this.closers.clear();
    for (const fn of closers) fn();
  }
}

/** Resolves once the connection has gathered its addresses, or after a few seconds with what it has. */
function gathered(pc: RTCPeerConnection): Promise<void> {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(resolve, GATHER_MS);
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      resolve();
    };
  });
}

/**
 * The device side: makes an offer, hands it to `signal` (which carries it to the home computer and resolves its
 * answer), and resolves the channel once it opens.
 */
export async function openDirect(rtc: HomeDirectRtc, signal: (offer: string) => Promise<string>): Promise<DirectChannel> {
  const pc = new rtc.RTCPeerConnection({ iceServers: [...(rtc.iceServers ?? DEFAULT_ICE_SERVERS)] });
  try {
    const channel = pc.createDataChannel('keepwell-home');
    const opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new SyncError('http', 'a direct connection to the home computer did not open')), OPEN_MS);
      channel.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    opened.catch(() => undefined);
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    const answer = await signal(pc.localDescription?.sdp ?? '');
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    await opened;
    return new DirectChannel(pc, channel);
  } catch (e) {
    pc.close();
    throw e;
  }
}

/** Sends sealed requests over a direct channel and matches each answer to its request by id. */
export class DirectRequests {
  private readonly pending = new Map<string, (bytes: Uint8Array) => void>();
  constructor(readonly channel: DirectChannel) {
    channel.onMessage((bytes) => {
      const id = requestIdOf(bytes);
      const waiting = id === null ? undefined : this.pending.get(id);
      if (!waiting || id === null) return;
      this.pending.delete(id);
      waiting(bytes);
    });
  }

  send(bytes: Uint8Array, requestId: string, timeoutMs: number): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      let stopWatching: () => void = () => undefined;
      const settle = () => {
        clearTimeout(timer);
        stopWatching();
        this.pending.delete(requestId);
      };
      const fail = (message: string) => {
        settle();
        reject(new SyncError('http', message));
      };
      const timer = setTimeout(() => fail('the home computer did not answer over the direct connection'), timeoutMs);
      this.pending.set(requestId, (b) => {
        settle();
        resolve(b);
      });
      stopWatching = this.channel.onClose(() => {
        if (this.pending.has(requestId)) fail('the direct connection to the home computer closed');
      });
      if (!this.pending.has(requestId)) return;
      try {
        this.channel.send(bytes);
      } catch (e) {
        settle();
        reject(e);
      }
    });
  }
}

/**
 * Options for {@link homeDirectAcceptor}.
 * @public
 */
export interface HomeDirectAcceptorOptions extends HomeDirectRtc {
  /** Answers one sealed request: {@link HomeHost.handle}, or a call across to the process that runs the host. */
  readonly handle: (bytes: Uint8Array) => Promise<Uint8Array | null>;
  /** The most devices connected directly at once; an offer beyond it is refused. Default 16. */
  readonly maxPeers?: number;
}

/**
 * The home computer's side of direct connections: give the result to {@link HomeHost.acceptDirect}. Each offer a
 * paired device sends becomes one connection, whose sealed requests go to `handle`. It can run wherever WebRTC is,
 * such as an Electron window, with `handle` calling the host in the main process.
 * @public
 */
export function homeDirectAcceptor({ handle, maxPeers = 16, ...rtc }: HomeDirectAcceptorOptions): (offer: string) => Promise<string> {
  // Connections still opening count too, so a flood of offers cannot hold more than maxPeers at once.
  const peers = new Set<RTCPeerConnection>();
  return async (offer) => {
    if (peers.size >= maxPeers) throw new SyncError('http', 'the home computer has as many direct connections as it takes');
    const pc = new rtc.RTCPeerConnection({ iceServers: [...(rtc.iceServers ?? DEFAULT_ICE_SERVERS)] });
    peers.add(pc);
    const release = () => {
      clearTimeout(abandon);
      peers.delete(pc);
      pc.close();
    };
    pc.ondatachannel = (event) => {
      clearTimeout(abandon);
      const channel = new DirectChannel(pc, event.channel);
      channel.onClose(release);
      channel.onMessage((bytes) => {
        void handle(bytes).then(
          (answer) => {
            answer ??= homeVersionNotice(bytes);
            if (answer && !channel.closed) channel.send(answer);
          },
          () => undefined,
        );
      });
    };
    // A connection whose data channel never opens would otherwise hold its slot and its sockets.
    const abandon = setTimeout(release, OPEN_MS * 2);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') release();
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offer });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      return pc.localDescription?.sdp ?? '';
    } catch (e) {
      release();
      throw e;
    }
  };
}

/**
 * A place both sides can leave sealed messages, so a device can reach its home computer's answers when neither the
 * home network nor a direct connection works yet. Requests go in `in`, answers in `out`.
 * @public
 */
export interface HomeMailbox {
  /** Leaves one message in `box`. */
  send(box: 'in' | 'out', bytes: Uint8Array): Promise<void>;
  /** Removes and resolves the messages in `box` that `wanted` accepts (all of them when it is absent). */
  take(box: 'in' | 'out', wanted?: (bytes: Uint8Array) => boolean): Promise<Uint8Array[]>;
  /** Resolves when something may have arrived, or after a while; it never rejects. */
  wait(signal?: AbortSignal): Promise<void>;
}

const MAILBOX_POLL_MS = 15_000;
// A message left this long was meant for a device that has given up; it is cleared on the next take.
const MAILBOX_KEEP_MS = 10 * 60_000;

/**
 * A {@link HomeMailbox} in the user's own drive, as streams of a signed-in {@link Sync} on a drive provider, shared
 * by the home computer and its devices. Messages are sealed already, so the drive company sees only that some were
 * left. `name` tells several home computers on one drive apart; use the host's {@link HomeHost.room}.
 * @public
 */
export function syncMailbox(sync: Sync, name: string, { now = Date.now }: { readonly now?: () => number } = {}): HomeMailbox {
  const stream = (box: 'in' | 'out') => `keepwell-home-${box}:${name}`;
  return {
    async send(box, bytes) {
      await sync.appendChunks(stream(box), [bytes]);
    },
    async take(box, wanted) {
      const chunks = await sync.listChunks(stream(box));
      const stale = chunks.filter((c) => c.modifiedAt < now() - MAILBOX_KEEP_MS);
      const fresh = chunks.filter((c) => !stale.includes(c));
      const bodies = await sync.readChunks(fresh);
      const taken: Uint8Array[] = [];
      const done = [...stale];
      fresh.forEach((c, i) => {
        const body = bodies[i];
        if (!body || (wanted && !wanted(body))) return;
        taken.push(body);
        done.push(c);
      });
      if (done.length > 0) await sync.removeChunks(done);
      return taken;
    },
    async wait(signal) {
      if (signal?.aborted) return;
      const local = new AbortController();
      const stop = () => local.abort();
      signal?.addEventListener('abort', stop, { once: true });
      const timer = setTimeout(stop, MAILBOX_POLL_MS);
      // A provider that cannot signal changes rejects at once; the wait then runs to the poll interval or the abort.
      const aborted = new Promise<void>((resolve) => local.signal.addEventListener('abort', () => resolve(), { once: true }));
      await Promise.race([sync.waitForChange({ signal: local.signal }).then(() => undefined, () => aborted), aborted]);
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      local.abort();
    },
  };
}

/**
 * Answers the requests devices leave in `mailbox` until `signal` aborts: each goes to `handle` and its answer back in
 * the mailbox. Run it on the home computer, or in its app window with `handle` calling the host.
 * @public
 */
export async function serveHomeMailbox(mailbox: HomeMailbox, handle: (bytes: Uint8Array) => Promise<Uint8Array | null>, signal?: AbortSignal): Promise<void> {
  while (!signal?.aborted) {
    try {
      for (const request of await mailbox.take('in')) {
        const answer = (await handle(request).catch(() => null)) ?? homeVersionNotice(request);
        if (answer) await mailbox.send('out', answer);
      }
    } catch {
      // The drive is unreachable for now; try again after the wait.
    }
    await mailbox.wait(signal);
  }
}

/** The device side of a mailbox: leaves one sealed request and waits for its answer. */
export async function mailboxRequest(mailbox: HomeMailbox, bytes: Uint8Array, requestId: string, timeoutMs: number): Promise<Uint8Array> {
  await mailbox.send('in', bytes);
  const until = Date.now() + timeoutMs;
  const mine = (b: Uint8Array) => requestIdOf(b) === requestId;
  for (;;) {
    const [answer] = await mailbox.take('out', mine);
    if (answer) return answer;
    if (Date.now() >= until) throw new SyncError('http', 'the home computer did not answer through the drive');
    const left = until - Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(left, 2_000));
    await mailbox.wait(controller.signal);
    clearTimeout(timer);
  }
}
