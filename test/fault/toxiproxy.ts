/** A small client for Toxiproxy's HTTP API (https://github.com/Shopify/toxiproxy), enough to put one proxy in front of a server. */
export interface Toxic {
  type: 'latency' | 'timeout' | 'reset_peer' | 'limit_data' | 'bandwidth' | 'slow_close';
  attributes: Record<string, number>;
}

export class Toxiproxy {
  constructor(private readonly api: string) {}

  private async call(path: string, init?: RequestInit): Promise<Response> {
    const res = await fetch(`${this.api}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Toxiproxy ${init?.method ?? 'GET'} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res;
  }

  /** True when a Toxiproxy server answers at the API address. */
  async reachable(): Promise<boolean> {
    try {
      await this.call('/version');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Replaces any proxy of this name with one that listens on a free local port and forwards to `upstream`.
   * Replacing it closes every connection through it, which removing a toxic does not: that waits on held connections.
   * Resolves the listening port.
   */
  async proxy(name: string, upstream: string, port = 0): Promise<number> {
    await this.call(`/proxies/${name}`, { method: 'DELETE' }).catch(() => undefined);
    const res = await this.call('/proxies', { method: 'POST', body: JSON.stringify({ name, listen: `127.0.0.1:${port}`, upstream, enabled: true }) });
    const listen = ((await res.json()) as { listen: string }).listen;
    return Number(listen.slice(listen.lastIndexOf(':') + 1));
  }

  /** Adds a toxic on the way back to the client, where a server's answer is held up, cut or reset. */
  async add(name: string, toxic: Toxic): Promise<void> {
    await this.call(`/proxies/${name}/toxics`, { method: 'POST', body: JSON.stringify({ name: toxic.type, type: toxic.type, stream: 'downstream', toxicity: 1, attributes: toxic.attributes }) });
  }

  async remove(name: string): Promise<void> {
    await this.call(`/proxies/${name}`, { method: 'DELETE' }).catch(() => undefined);
  }
}
