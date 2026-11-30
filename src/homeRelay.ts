/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The home computer's side of the Tiamat relay: one outgoing WebSocket that devices away from home reach it through. */
import { RELAY_PROTOCOL } from './home.js';
import { homeVersionNotice } from './homeChannel.js';
import type { HomeHost } from './homeHost.js';
import { worthOpening } from './homeListener.js';
import { EARLIER_GATE_PROTOCOL_PREFIX, GATE_PROTOCOL_PREFIX } from './homeTicket.js';

// The relay puts the device connection's number in front of each request, and expects it back on the answer.
const CONNECTION_ID_BYTES = 4;
// The relay closes a socket that sends a bigger message, which would cut off every device.
const RELAY_MAX_BYTES = 8 * 1024 * 1024;
// Requests through the relay being answered at once; more than any one device sends, and far fewer than a flood.
const MAX_HANDLING = 32;
const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

/**
 * Options for {@link connectHomeRelay}.
 * @public
 */
export interface HomeRelayOptions {
  /** A current Tiamat account access token for this computer; the relay opens a room only for a signed-in account. */
  readonly token: () => Promise<string>;
  /** The Tiamat account server's origin. Default `https://account.trytiamat.com`. */
  readonly origin?: string;
  /** Opens a WebSocket in place of the global `WebSocket`, for tests and runtimes without one. */
  readonly webSocket?: (url: string, protocols: string[]) => WebSocket;
  /** Called with each state change, for a status line such as "Reachable away from home". */
  readonly onState?: (state: 'connecting' | 'connected' | 'waiting') => void;
}

/**
 * A running relay connection.
 * @public
 */
export interface HomeRelayConnection {
  /** Closes the connection and stops reconnecting. */
  close(): void;
}

/**
 * Keeps `host` reachable through the Tiamat relay, reconnecting with a growing pause when the connection drops. The
 * relay only passes sealed bytes between the host and its paired devices; it cannot read them. It is handed the host's
 * gate, so it admits only devices holding a ticket this host signed.
 * @public
 */
export function connectHomeRelay(host: HomeHost, { token, origin = 'https://account.trytiamat.com', webSocket = (url, protocols) => new WebSocket(url, protocols), onState }: HomeRelayOptions): HomeRelayConnection {
  let stopped = false;
  let handling = 0;
  // The newest socket; one it replaced stays in `open` until the relay or this side closes it.
  let current: WebSocket | null = null;
  const open = new Set<WebSocket>();
  let retryMs = MIN_RETRY_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const again = () => {
    if (stopped) return;
    onState?.('waiting');
    timer = setTimeout(() => void connect(), retryMs);
    retryMs = Math.min(MAX_RETRY_MS, retryMs * 2);
  };

  async function connect() {
    if (stopped) return;
    onState?.('connecting');
    let ws: WebSocket;
    try {
      const room = await host.room();
      // Gates given up with a changed key ride along, so a device not yet issued a ticket under the new gate still gets in.
      const earlier = (await host.earlierGates()).map((gate) => `${EARLIER_GATE_PROTOCOL_PREFIX}${gate}`);
      ws = webSocket(`${origin.replace(/^http/, 'ws').replace(/\/$/, '')}/v1/relay/${encodeURIComponent(room)}`, [RELAY_PROTOCOL, 'host', `bearer.${await token()}`, `${GATE_PROTOCOL_PREFIX}${await host.gate()}`, ...earlier]);
    } catch {
      again();
      return;
    }
    const previous = current;
    current = ws;
    open.add(ws);
    ws.binaryType = 'arraybuffer';
    // A `close` follows every error; a WebSocket built on an event emitter would throw on an error with no listener.
    ws.addEventListener('error', () => undefined);
    ws.addEventListener('open', () => {
      retryMs = MIN_RETRY_MS;
      onState?.('connected');
      // The relay drops the socket this one replaced; closing it here too costs nothing where it already has.
      if (previous && open.has(previous)) previous.close();
    });
    ws.addEventListener('message', (event) => {
      const data = (event as MessageEvent).data;
      if (!(data instanceof ArrayBuffer) || data.byteLength <= CONNECTION_ID_BYTES) return;
      const bytes = new Uint8Array(data);
      const connection = bytes.slice(0, CONNECTION_ID_BYTES);
      const request = bytes.subarray(CONNECTION_ID_BYTES);
      // Every frame costs a key agreement and a decryption at least, so the work in hand is capped; a device whose
      // frame is dropped times out and tries again.
      if (handling >= MAX_HANDLING) return;
      handling++;
      void (async () => {
        // A request in a version this build does not open is told so; anything else it drops stays unanswered.
        const notice = homeVersionNotice(request);
        if (notice) return notice;
        return (await worthOpening(host, request)) ? host.handle(request, { maxAnswerBytes: RELAY_MAX_BYTES }) : null;
      })().finally(() => {
        handling--;
      }).then((answer) => {
        if (!answer) return;
        const out = new Uint8Array(CONNECTION_ID_BYTES + answer.length);
        out.set(connection);
        out.set(answer, CONNECTION_ID_BYTES);
        // A socket replaced while the request was handled: the device is still in the room, and the newer socket
        // reaches it, once it has joined.
        const via = ws.readyState === ws.OPEN ? ws : current;
        if (!via) return;
        if (via.readyState === via.OPEN) via.send(out);
        else if (via !== ws) via.addEventListener('open', () => via.send(out), { once: true });
      }).catch(() => {
        // The device's request times out; a failure here must not take the host process down.
      });
    });
    ws.addEventListener('close', () => {
      open.delete(ws);
      // Only the newest socket's end means the computer left the relay; a replaced one was meant to go.
      if (current !== ws) return;
      current = null;
      again();
    });
  }

  // The relay learns the gates at the join, so a change of key or gate means joining again. The new socket joins
  // before the old one goes: the relay keeps devices in a room that always has its computer, so no request is cut off.
  const unlisten = host.onKeyChange(() => {
    if (stopped) return;
    retryMs = MIN_RETRY_MS;
    if (timer) clearTimeout(timer);
    timer = null;
    void connect();
  });
  void connect();
  return {
    close() {
      stopped = true;
      unlisten();
      if (timer) clearTimeout(timer);
      current = null;
      for (const ws of [...open]) ws.close();
    },
  };
}
