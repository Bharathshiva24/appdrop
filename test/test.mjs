// End-to-end test: runs the Worker in Node with an in-memory KV and a fake target website.
import worker from '../api/_lib/worker.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const OUT = new URL('./out/', import.meta.url);
mkdirSync(OUT, { recursive: true });

class MemKV {
  constructor() { this.m = new Map(); }
  async get(k, type) {
    if (!this.m.has(k)) return null;
    const v = this.m.get(k);
    if (type === 'arrayBuffer') return v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : new TextEncoder().encode(v).buffer;
    return typeof v === 'string' ? v : new TextDecoder().decode(v);
  }
  async put(k, v) { this.m.set(k, v instanceof ArrayBuffer ? new Uint8Array(v) : v); }
}

// Build a real 180×180 PNG to act as the site's apple-touch-icon.
const sitePng = await (async () => {
  const tmpEnv = { LINKS: new MemKV() };
  // Reuse the worker's own generator via a throwaway link (site unreachable → generated icon).
  return null;
})();

const realFetch = globalThis.fetch;
const PNG180 = Buffer.from(
  // 1×1 PNG header hacked to 180×180 is invalid; instead generate with zlib below.
  []
);
import { deflateSync } from 'node:zlib';
function makePng(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * (1 + w * 3) + 1 + x * 3; raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const ICON = makePng(180, 180, [200, 30, 60]);

const SITE_HTML = `<!doctype html><html><head>
<title>Posterflix Admin | Dashboard &amp; Orders</title>
<meta name="theme-color" content="#E50914">
<link rel="icon" href="/favicon.ico">
<link rel="apple-touch-icon" sizes="180x180" href="/static/touch.png">
</head><body>login</body></html>`;

globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === 'string' ? input : input.url);
  if (u.hostname === 'admin.posterflix.test') {
    if (u.pathname === '/') return new Response(SITE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (u.pathname === '/static/touch.png') return new Response(ICON, { headers: { 'content-type': 'image/png' } });
    return new Response('nope', { status: 404 });
  }
  if (u.hostname === 'down.example.com' || u.hostname === 'www.google.com') throw new TypeError('network');
  return realFetch(input, init);
};

const env = { LINKS: new MemKV(), APP_NAME: 'AppDrop' };
const ORIGIN = 'https://appdrop.example.workers.dev';
const call = (path, init) => worker.fetch(new Request(ORIGIN + path, init), env);
const post = (body) => call('/api/links', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// 1. Home page
let r = await call('/');
assert.equal(r.status, 200);
writeFileSync(new URL('home.html', OUT), await r.text());

// 2. Validation
r = await post({ url: 'not a url' });
assert.equal(r.status, 400);
r = await post({ url: 'http://localhost:3000' });
assert.equal(r.status, 400);
r = await post({ url: 'javascript:alert(1)' });
assert.equal(r.status, 400);

// 3. Create link for a site with metadata
r = await post({ url: 'admin.posterflix.test' });
assert.equal(r.status, 201);
const a = await r.json();
console.log('created:', a);
assert.equal(a.name, 'Posterflix Admin');
assert.equal(a.url, 'https://admin.posterflix.test/');
assert.match(a.appLink, /\/a\/posterflix-admin-[a-z0-9]{4}\/$/);
const base = new URL(a.appLink).pathname;

// 4. Install page
r = await call(base.slice(0, -1));
assert.equal(r.status, 301);
r = await call(base);
assert.equal(r.status, 200);
const page = await r.text();
assert.ok(page.includes('rel="manifest"') && page.includes('Install on iPhone') && page.includes('Opens admin.posterflix.test'));
writeFileSync(new URL('install.html', OUT), page);

// 5. Manifest
r = await call(base + 'manifest.webmanifest');
const mf = await r.json();
console.log('manifest:', mf);
assert.equal(mf.display, 'standalone');
assert.equal(mf.start_url, base + 'launch');
assert.equal(mf.scope, base);
assert.equal(mf.theme_color, '#E50914');
assert.equal(mf.icons[0].sizes, '180x180');

// 6. Icon = site's PNG
r = await call(base + 'icon.png');
const iconBytes = Buffer.from(await r.arrayBuffer());
assert.ok(iconBytes.equals(ICON));

// 7. Launch page redirects to the real site
r = await call(base + 'launch');
const launch = await r.text();
assert.ok(launch.includes('location.replace("https://admin.posterflix.test/")'));

// 8. iOS profile
r = await call(base + 'install.mobileconfig');
assert.equal(r.headers.get('content-type'), 'application/x-apple-aspen-config');
const profile = await r.text();
writeFileSync(new URL('profile.mobileconfig', OUT), profile);

// 9. Unreachable site → generated icon + hostname name
r = await post({ url: 'https://down.example.com/login', name: '' });
const b = await r.json();
console.log('fallback:', b);
assert.equal(r.status, 201);
assert.equal(b.name, 'Example');
assert.ok(b.warnings.length > 0);
const b64 = new URL(b.appLink).pathname;
r = await call(b64 + 'icon.png');
const gen = Buffer.from(await r.arrayBuffer());
writeFileSync(new URL('generated-icon.png', OUT), gen);
r = await call(b64 + 'manifest.webmanifest');
const mf2 = await r.json();
assert.equal(mf2.icons[0].src, 'icon-512.png');
r = await call(b64 + 'install.mobileconfig');
writeFileSync(new URL('profile-fallback.mobileconfig', OUT), await r.text());
r = await call(b64);
writeFileSync(new URL('install-fallback.html', OUT), await r.text());

// 10. Custom name + escaping
r = await post({ url: 'https://down.example.com', name: 'Tom & Jerry <Shop>' });
const c = await r.json();
assert.equal(c.name, 'Tom & Jerry Shop');
r = await call(new URL(c.appLink).pathname);
assert.ok((await r.text()).includes('Tom &amp; Jerry Shop'));

// 11. Unknown link
r = await call('/a/nothing-here/');
assert.equal(r.status, 404);

console.log('\nAll checks passed ✓');

// 12. Swapped fields are fixed automatically
r = await post({ url: 'fullyfilmy', name: 'https://down.example.com/' });
assert.equal(r.status, 201);
const s = await r.json();
assert.equal(s.url, 'https://down.example.com/');
assert.equal(s.name, 'fullyfilmy');
console.log('Swapped-field check passed ✓');
