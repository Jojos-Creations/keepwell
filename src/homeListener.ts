/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * What a home computer's listener on the home network answers, apart from the socket it listens on: Node's HTTP
 * server and a phone's own listener both hand their requests to this.
 */
import { HOME_REQUEST_HEAD_BYTES, homeVersionNotice } from './homeChannel.js';
import type { HomeHost } from './homeHost.js';

/** The one path a listener answers. */
export const HOME_PATH = '/keepwell-home';
/** One sealed request: a whole document or a range of a track, base64 in JSON, with room to spare. */
export const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
/** The most a request that names no paired device needs: a hello is empty and a pairing a few hundred bytes. */
export const STRANGER_REQUEST_BYTES = 64 * 1024;

/**
 * Whether a whole request that arrived some other way than the listener is worth opening: not when it starts no
 * request this computer opens, nor when it names no paired device and is longer than such a request needs.
 */
export async function worthOpening(host: HomeHost, bytes: Uint8Array): Promise<boolean> {
  if (bytes.length < HOME_REQUEST_HEAD_BYTES) return true;
  const sender = await host.senderOf(bytes.subarray(0, HOME_REQUEST_HEAD_BYTES));
  return sender === 'paired' || (sender === 'stranger' && bytes.length <= STRANGER_REQUEST_BYTES);
}
// An app window is a web page (file:// or a dev server), so the browser asks first and reads the answer only when
// allowed. Any origin may: every answer is sealed to the device that asked, so a page that relays it learns nothing.
const ANY_ORIGIN = { 'Access-Control-Allow-Origin': '*' };
/** The headers of the answer to a browser's preflight for {@link HOME_PATH}. */
export const PREFLIGHT_HEADERS: Readonly<Record<string, string>> = {
  ...ANY_ORIGIN,
  'Access-Control-Allow-Methods': 'POST',
  'Access-Control-Allow-Headers': 'Content-Type',
  // Chromium's Private Network Access check, for an app page reaching a home-network or VPN address.
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600',
};

/** A listener's answer: a status, its headers, and a body when there is one. */
export interface HomeAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
}

/**
 * Answers one request a listener received. Plain HTTP is safe here because every request and answer is sealed end to
 * end; anything that is not a sealed request for this host is refused.
 */
export async function answerHome(host: HomeHost, method: string, path: string, body: Uint8Array): Promise<HomeAnswer> {
  if (method === 'OPTIONS' && path === HOME_PATH) return { status: 204, headers: PREFLIGHT_HEADERS };
  if (method !== 'POST' || path !== HOME_PATH) return { status: 404, headers: ANY_ORIGIN };
  if (body.length > MAX_REQUEST_BYTES) return { status: 413, headers: ANY_ORIGIN };
  try {
    const answer = await host.handle(body);
    if (answer) return { status: 200, headers: { ...ANY_ORIGIN, 'Content-Type': 'application/octet-stream' }, body: answer };
    // A request in a channel version this build does not open is told so in the 400's body; anything else has none.
    const notice = homeVersionNotice(body);
    return notice ? { status: 400, headers: { ...ANY_ORIGIN, 'Content-Type': 'application/octet-stream' }, body: notice } : { status: 400, headers: ANY_ORIGIN };
  } catch {
    return { status: 500, headers: ANY_ORIGIN };
  }
}

/**
 * The address a holder answers at inside its own process, for the invite its own app pairs with. It names no
 * network address, so the holder does not hand it to other devices.
 * @public
 */
export const HOME_LOCAL_URL = 'http://localhost';

/**
 * A `fetch` for {@link HomeOptions.fetch} on a device that holds the files itself, such as a phone: a request to
 * {@link HOME_LOCAL_URL} is answered by `host` in this process, and any other goes to `next`. Pair the app's own
 * `Sync` with `host.invite({ urls: [HOME_LOCAL_URL] })`, and it reads and writes this device's files with no network.
 * @public
 */
export function localHome(host: HomeHost, next: typeof fetch = (...a) => fetch(...a)): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    if (url !== HOME_LOCAL_URL && !url.startsWith(`${HOME_LOCAL_URL}/`)) return next(input, init);
    const body = init?.body;
    const bytes = body instanceof Uint8Array ? body : body == null ? new Uint8Array() : new Uint8Array(await new Response(body).arrayBuffer());
    const answer = await answerHome(host, (init?.method ?? 'GET').toUpperCase(), new URL(url).pathname, bytes);
    // A status with no body allowed is built without one.
    return new Response(answer.body && answer.status !== 204 ? (answer.body as Uint8Array<ArrayBuffer>) : null, { status: answer.status, headers: answer.headers });
  };
}
