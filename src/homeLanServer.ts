/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/// <reference types="node" />
/**
 * The Node HTTP server behind `serveHomeOnLan`. Anyone who can reach the port can connect, so what a connection may
 * cost is bounded before anything in it is trusted: how many are open, how long each may take, and how many bytes are
 * held, with a small first read deciding whether the rest of a request is read at all.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { concat } from './bytes.js';
import { HOME_REQUEST_HEAD_BYTES, homeVersionNotice } from './homeChannel.js';
import type { HomeHost } from './homeHost.js';
import { answerHome, HOME_PATH, MAX_REQUEST_BYTES, STRANGER_REQUEST_BYTES } from './homeListener.js';

/**
 * What one home network listener lets a connection cost before and while it is trusted. Every field is optional; the
 * defaults suit a home computer that a few phones and computers reach at once.
 * @public
 */
export interface HomeListenerLimits {
  /** Connections open at once, from everyone. A connection over it is closed before anything is read. Default 32. */
  readonly maxConnections?: number;
  /** Connections open at once from one IP address. A connection over it is closed before anything is read. Default 8. */
  readonly maxConnectionsPerAddress?: number;
  /**
   * Which addresses may connect at all, given the remote IP address as Node reports it (an IPv4 address may come as
   * `::ffff:192.168.1.5`). A connection it refuses, or throws for, is closed before anything is read. Default: any.
   */
  readonly acceptFrom?: (address: string) => boolean;
  /** The most bytes of HTTP headers in one request; a request with more is answered 431. Default 8 KiB. */
  readonly maxHeaderBytes?: number;
  /** The most bytes in one request from a paired device, answered 413 when over. Default and at most 64 MiB. */
  readonly maxRequestBytes?: number;
  /**
   * The most bytes in one request that names no device paired with this computer, such as a pairing, answered 413
   * when over. Default 64 KiB.
   */
  readonly maxStrangerRequestBytes?: number;
  /**
   * The most request bytes held at once across every connection. A request that would go over it is answered 503, and
   * the device tries its other routes. Default 128 MiB.
   */
  readonly maxBufferedBytes?: number;
  /**
   * How long a request's HTTP headers may take to arrive, and then the first bytes of its body that say who sent it.
   * A connection that is slower is closed. Default 10 seconds.
   */
  readonly handshakeTimeoutMs?: number;
  /** How long a request's body may pause between bytes before the connection is closed. Default 10 seconds. */
  readonly idleTimeoutMs?: number;
  /**
   * How long a whole request may take to arrive, headers and body; a slower one is closed. Answering it is not
   * counted. Default 2 minutes, which is 64 MiB at about half a megabyte a second.
   */
  readonly requestTimeoutMs?: number;
}

/**
 * The limits a home network listener uses for each field of {@link HomeListenerLimits} that is not given.
 * @public
 */
export const HOME_LISTENER_DEFAULTS: Readonly<Required<Omit<HomeListenerLimits, 'acceptFrom'>>> = {
  maxConnections: 32,
  maxConnectionsPerAddress: 8,
  maxHeaderBytes: 8 * 1024,
  maxRequestBytes: MAX_REQUEST_BYTES,
  maxStrangerRequestBytes: STRANGER_REQUEST_BYTES,
  maxBufferedBytes: 128 * 1024 * 1024,
  handshakeTimeoutMs: 10_000,
  idleTimeoutMs: 10_000,
  requestTimeoutMs: 120_000,
};

const ANY_ORIGIN = { 'Access-Control-Allow-Origin': '*' };

function readLimits(given: HomeListenerLimits): Required<Omit<HomeListenerLimits, 'acceptFrom'>> {
  const out = { ...HOME_LISTENER_DEFAULTS };
  for (const key of Object.keys(HOME_LISTENER_DEFAULTS) as (keyof typeof HOME_LISTENER_DEFAULTS)[]) {
    const value = given[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${key} must be a whole number above 0`);
    out[key] = value;
  }
  // answerHome refuses anything longer, so a bigger limit would only read bytes that are then refused.
  if (out.maxRequestBytes > MAX_REQUEST_BYTES) throw new RangeError(`maxRequestBytes must be at most ${MAX_REQUEST_BYTES}`);
  return out;
}

/** The server for {@link HomeHost} on the home network, not yet listening. */
export function homeLanServer(host: HomeHost, given: HomeListenerLimits = {}): Server {
  const limits = readLimits(given);
  const { acceptFrom } = given;
  const headersTimeout = Math.min(limits.handshakeTimeoutMs, limits.requestTimeoutMs);
  const server = createServer(
    {
      maxHeaderSize: limits.maxHeaderBytes,
      headersTimeout,
      requestTimeout: limits.requestTimeoutMs,
      // Node checks both timeouts only this often; its default of 30 s would let a handshake run that much longer.
      connectionsCheckingInterval: Math.max(10, Math.min(1000, Math.floor(headersTimeout / 4))),
    },
    (req, res) => answer(req, res),
  );
  server.maxConnections = limits.maxConnections;

  const perAddress = new Map<string, number>();
  server.on('connection', (socket) => {
    const address = socket.remoteAddress;
    let allowed = address !== undefined;
    try {
      if (allowed && acceptFrom && !acceptFrom(address as string)) allowed = false;
    } catch {
      allowed = false;
    }
    const open = allowed ? (perAddress.get(address as string) ?? 0) : 0;
    if (!allowed || open >= limits.maxConnectionsPerAddress) {
      socket.destroy();
      return;
    }
    perAddress.set(address as string, open + 1);
    socket.once('close', () => {
      const left = (perAddress.get(address as string) ?? 1) - 1;
      if (left > 0) perAddress.set(address as string, left);
      else perAddress.delete(address as string);
    });
  });

  let buffered = 0;

  function answer(req: IncomingMessage, res: ServerResponse): void {
    // A client that goes away mid-request must not take the process with it.
    req.on('error', () => undefined);
    res.on('error', () => undefined);
    const reply = (body: Uint8Array) =>
      void answerHome(host, req.method ?? '', req.url ?? '', body)
        .then((a) => res.writeHead(a.status, a.headers).end(a.body ? Buffer.from(a.body) : undefined))
        .catch(() => res.destroy());
    if (req.method !== 'POST' || req.url !== HOME_PATH) {
      reply(new Uint8Array());
      return;
    }
    const length = req.headers['content-length'];
    const declared = length === undefined ? null : Number(length);
    let limit = limits.maxRequestBytes;
    let held = 0;
    let reserved = 0;
    let checked = false;
    let done = false;
    let noticed: Uint8Array | null = null;
    const chunks: Buffer[] = [];
    const reserve = (n: number) => {
      if (buffered + n > limits.maxBufferedBytes) return false;
      buffered += n;
      reserved += n;
      return true;
    };
    const unreserve = () => {
      buffered -= reserved;
      reserved = 0;
      chunks.length = 0;
    };
    const cut = () => {
      if (done) return;
      done = true;
      stopTimers();
      req.socket.destroy();
    };
    const handshake = setTimeout(cut, limits.handshakeTimeoutMs);
    const idle = setTimeout(cut, limits.idleTimeoutMs);
    const stopTimers = () => {
      clearTimeout(handshake);
      clearTimeout(idle);
    };
    res.once('close', () => {
      stopTimers();
      unreserve();
    });
    const refuse = (status: number, headers: Record<string, string> = {}) => {
      done = true;
      stopTimers();
      // Nothing more of the request is read; the connection is closed once the answer is out.
      req.removeAllListeners('data');
      req.pause();
      req.socket.pause();
      res.writeHead(status, { ...ANY_ORIGIN, Connection: 'close', ...headers }).end(() => req.socket.destroy());
    };
    if (declared !== null && declared > limit) {
      refuse(413);
      return;
    }

    const onData = (chunk: Buffer) => {
      if (done) return;
      idle.refresh();
      held += chunk.length;
      if (held > limit) return refuse(413);
      // A request whose length was declared had all of it reserved once it was let in.
      if ((!checked || declared === null) && !reserve(chunk.length)) return refuse(503, { 'Retry-After': '5' });
      chunks.push(chunk);
      if (!checked && held >= HOME_REQUEST_HEAD_BYTES) check();
    };

    const check = () => {
      checked = true;
      clearTimeout(handshake);
      // The socket too: a paused request still fills its own buffer and the parser's from the socket.
      req.pause();
      req.socket.pause();
      const head = concat(...chunks).subarray(0, HOME_REQUEST_HEAD_BYTES);
      if (homeVersionNotice(head)) {
        // A device on another version is told so; what it sent is read past, never held, so it can read the answer.
        noticed = head;
        req.removeAllListeners('data');
        req.on('data', () => idle.refresh());
        unreserve();
        req.socket.resume();
        req.resume();
        return;
      }
      void host.senderOf(head).then(
        (sender) => {
          if (done) return;
          if (sender === null) return refuse(400);
          limit = sender === 'paired' ? limits.maxRequestBytes : limits.maxStrangerRequestBytes;
          if (held > limit || (declared !== null && declared > limit)) return refuse(413);
          if (declared !== null && !reserve(declared - held)) return refuse(503, { 'Retry-After': '5' });
          req.socket.resume();
          req.resume();
        },
        () => refuse(500),
      );
    };

    req.on('data', onData);
    req.once('end', () => {
      if (done) return;
      done = true;
      stopTimers();
      // A body shorter than a sealed request's head is answered without the check: it opens as nothing.
      reply(noticed ?? new Uint8Array(Buffer.concat(chunks)));
    });
  }

  return server;
}
