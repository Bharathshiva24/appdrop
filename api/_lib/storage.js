// Key-value storage used by the app (same interface as Cloudflare KV: get / put).
// On Vercel it uses Upstash Redis over its REST API (no dependencies).
// Without Redis env vars it falls back to in-memory storage (fine for local testing only).

export class RedisKV {
  constructor(url, token) {
    this.url = url.replace(/\/$/, '');
    this.token = token;
  }
  async cmd(...args) {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(`Redis ${args[0]} failed: ${data.error || res.status}`);
    return data.result;
  }
  async get(key, type) {
    const v = await this.cmd('GET', key);
    if (v == null) return null;
    if (type === 'arrayBuffer') {
      const b = Buffer.from(v, 'base64');
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    }
    return v;
  }
  async put(key, value) {
    const stored =
      typeof value === 'string'
        ? value
        : Buffer.from(value instanceof ArrayBuffer ? new Uint8Array(value) : value).toString('base64');
    await this.cmd('SET', key, stored);
  }
}

export class MemoryKV {
  constructor() {
    this.m = new Map();
  }
  async get(key, type) {
    if (!this.m.has(key)) return null;
    const v = this.m.get(key);
    if (type === 'arrayBuffer') {
      const b = typeof v === 'string' ? new TextEncoder().encode(v) : v;
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    }
    return typeof v === 'string' ? v : new TextDecoder().decode(v);
  }
  async put(key, value) {
    this.m.set(key, value instanceof ArrayBuffer ? new Uint8Array(value) : value);
  }
}

let memory;
export function storageFromEnv(env) {
  let url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  let token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    // Vercel lets you pick any prefix when connecting a database (e.g. STORAGE_REST_API_URL).
    const key = Object.keys(env).find((k) => k.endsWith('_REST_API_URL') && env[k.replace(/_URL$/, '_TOKEN')]);
    if (key) {
      url = env[key];
      token = env[key.replace(/_URL$/, '_TOKEN')];
    }
  }
  if (url && token) return new RedisKV(url, token);
  console.warn('No Redis configured (KV_REST_API_URL / KV_REST_API_TOKEN). Using in-memory storage: links will be lost.');
  return (memory ??= new MemoryKV());
}
