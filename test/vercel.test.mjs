// Checks the Vercel entry point: path restoring, host headers, and Redis storage over REST.
import assert from 'node:assert/strict';

// Fake Upstash REST endpoint
const redis = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === 'string' ? input : input.url);
  if (u.hostname === 'fake-redis.upstash.io') {
    assert.equal(init.headers.Authorization, 'Bearer test-token');
    const [cmd, key, value] = JSON.parse(init.body);
    if (cmd === 'SET') { redis.set(key, value); return Response.json({ result: 'OK' }); }
    if (cmd === 'GET') return Response.json({ result: redis.has(key) ? redis.get(key) : null });
  }
  if (u.hostname.endsWith('.invalid') || u.hostname === 'www.google.com') throw new TypeError('offline');
  return realFetch(input, init);
};

process.env.KV_REST_API_URL = 'https://fake-redis.upstash.io';
process.env.KV_REST_API_TOKEN = 'test-token';
const { GET, POST } = await import('../api/index.js');

const headers = { host: 'appdrop.vercel.app', 'x-forwarded-proto': 'https' };
const viaRewrite = (path) => `http://internal/api?__p=${encodeURIComponent(path.replace(/^\//, ''))}`;

let r = await GET(new Request(viaRewrite('/'), { headers }));
assert.equal(r.status, 200);
assert.match(await r.text(), /Turn any website into an app/);

r = await POST(new Request(viaRewrite('/api/links'), {
  method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
  body: JSON.stringify({ url: 'https://shop.example.invalid', name: 'My Shop' }),
}));
assert.equal(r.status, 201);
const link = await r.json();
assert.match(link.appLink, /^https:\/\/appdrop\.vercel\.app\/a\/my-shop-[a-z0-9]{4}\/$/);
assert.ok([...redis.keys()].some((k) => k.startsWith('link:my-shop-')));

const path = new URL(link.appLink).pathname;
r = await GET(new Request(viaRewrite(path), { headers }));
assert.equal(r.status, 200);
r = await GET(new Request(viaRewrite(path + 'icon.png'), { headers }));
assert.equal(r.headers.get('content-type'), 'image/png');
r = await GET(new Request(viaRewrite(path + 'install.mobileconfig'), { headers }));
assert.match(await r.text(), /com\.apple\.webClip\.managed/);
r = await GET(new Request(viaRewrite(path + 'manifest.webmanifest'), { headers }));
assert.equal((await r.json()).start_url, path + 'launch');

console.log('Vercel entry checks passed ✓');
