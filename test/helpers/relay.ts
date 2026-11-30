/**
 * A stand-in for the Tiamat relay with its rules: one home computer per room, a device joins only on a ticket signed
 * with the room's gate or one of the gates the computer says it gave up, each device message reaches the computer with
 * a 4-byte connection number in front, and a socket that sends more than 8 MB is closed.
 */
import { verifyTicket } from '../../src/homeTicket.js';

export const RELAY_MAX_BYTES = 8 * 1024 * 1024;

type Listener = (event: { data?: unknown }) => void;

class FakeSocket {
  readonly OPEN = 1;
  readyState = 0;
  binaryType = 'blob';
  peerSend: (data: Uint8Array) => void = () => undefined;
  private readonly listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener, options?: { once?: boolean }) {
    const wrapped: Listener = options?.once
      ? (event) => {
          this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== wrapped));
          fn(event);
        }
      : fn;
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), wrapped]);
  }
  emit(type: string, event: { data?: unknown } = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  send(data: Uint8Array) {
    this.peerSend(data);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

interface Room {
  host: FakeSocket | null;
  gates: string[];
  devices: Map<number, FakeSocket>;
}

export function fakeRelay(now: () => number = Date.now) {
  const rooms = new Map<string, Room>();
  const seen: Uint8Array[] = [];
  let nextId = 1;
  let refused = 0;
  let oversize = 0;
  let hostJoins = 0;
  const roomOf = (url: string): Room => {
    const name = url.slice(url.lastIndexOf('/') + 1);
    let room = rooms.get(name);
    if (!room) {
      room = { host: null, gates: [], devices: new Map() };
      rooms.set(name, room);
    }
    return room;
  };
  const open = (s: FakeSocket) =>
    setTimeout(() => {
      if (s.readyState !== 0) return;
      s.readyState = 1;
      s.emit('open');
    }, 0);
  const refuse = (s: FakeSocket) => {
    refused++;
    s.readyState = 3;
    s.emit('error');
    s.emit('close');
  };
  const passes = (s: FakeSocket, data: Uint8Array): boolean => {
    if (data.length <= RELAY_MAX_BYTES + 4) return true;
    oversize++;
    s.close();
    return false;
  };
  const webSocket = (url: string, protocols: string[]) => {
    const room = roomOf(url);
    const s = new FakeSocket();
    if (protocols.includes('host')) {
      hostJoins++;
      room.gates = protocols.flatMap((p) => (p.startsWith('gate.') ? [p.slice('gate.'.length)] : p.startsWith('gate-was.') ? [p.slice('gate-was.'.length)] : []));
      const old = room.host;
      room.host = s;
      old?.close();
      s.peerSend = (data) => {
        if (!passes(s, data)) return;
        const id = new DataView(data.buffer, data.byteOffset).getUint32(0);
        const body = data.slice(4);
        seen.push(body);
        room.devices.get(id)?.emit('message', { data: body.buffer });
      };
      s.addEventListener('close', () => {
        if (room.host !== s) return;
        room.host = null;
        for (const d of room.devices.values()) d.close();
        room.devices.clear();
      });
      open(s);
      return s as unknown as WebSocket;
    }
    const id = nextId++;
    s.peerSend = (data) => {
      if (!passes(s, data)) return;
      seen.push(data);
      const framed = new Uint8Array(4 + data.length);
      new DataView(framed.buffer).setUint32(0, id);
      framed.set(data, 4);
      room.host?.emit('message', { data: framed.buffer });
    };
    setTimeout(async () => {
      const ticket = protocols.find((p) => p.startsWith('ticket.'))?.slice('ticket.'.length);
      let ok = false;
      if (room.host !== null && ticket !== undefined) for (const gate of room.gates) ok ||= await verifyTicket(gate, ticket, now());
      if (!ok) return refuse(s);
      room.devices.set(id, s);
      s.readyState = 1;
      s.emit('open');
    }, 0);
    return s as unknown as WebSocket;
  };
  return {
    webSocket,
    /** Every sealed message that passed, as the relay saw it. */
    seen,
    refused: () => refused,
    oversize: () => oversize,
    hostJoins: () => hostJoins,
    gates: (room: string) => [...(rooms.get(room)?.gates ?? [])],
    /** Joins as a device with `ticket` and resolves whether the relay let it in. */
    admits: (room: string, ticket: string) =>
      new Promise<boolean>((resolve) => {
        const s = webSocket(`wss://relay.example/v1/relay/${room}`, ['keepwell-home-relay', 'client', `ticket.${ticket}`]) as unknown as FakeSocket;
        s.addEventListener('open', () => {
          resolve(true);
          s.close();
        });
        s.addEventListener('error', () => resolve(false));
      }),
  };
}

/** A fetch that reaches nothing, as away from home. */
export const unreachable = (async () => {
  throw new TypeError('fetch failed');
}) as unknown as typeof fetch;
