/**
 * AppDrop — paste a website URL, get a shareable "install as app" link.
 *
 *   iOS      → the link serves a configuration profile with a full-screen Web Clip
 *              that opens the real website directly.
 *   Android  → the link is an installable mini web-app (dynamic manifest) that
 *   Desktop    launches the real website.
 *
 * Cloudflare Worker, no dependencies. Storage: one KV namespace bound as LINKS.
 * Optional env vars: APP_NAME, SAFE_BROWSING_KEY, PROFILE_SIGNED ("true" once you sign profiles).
 */

const DEFAULT_BRAND = 'AppDrop';
const FETCH_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
};
const MAX_ICON_BYTES = 1024 * 1024;

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      console.error(err && err.stack ? err.stack : err);
      return new Response('Something went wrong. Please try again.', { status: 500 });
    }
  },
};

// ───────────────────────────── Routing ─────────────────────────────

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const brand = env.APP_NAME || DEFAULT_BRAND;

  if (path === '/' && request.method === 'GET') return html(homePage(brand));
  if (path === '/api/links' && request.method === 'POST') return createLink(request, env, url);

  const m = path.match(/^\/a\/([a-z0-9-]{3,48})(\/.*)?$/);
  if (m) {
    const slug = m[1];
    const rest = m[2] || '';
    if (rest === '') return Response.redirect(`${url.origin}/a/${slug}/`, 301);
    const link = await getLink(env, slug);
    if (!link) return html(notFoundPage(brand), 404);

    switch (rest) {
      case '/':
        return html(installPage(brand, link, env), 200, { 'Cache-Control': 'no-store' });
      case '/manifest.webmanifest':
        return manifestResponse(link);
      case '/icon.png':
        return pngResponse(await iconBytes(env, link));
      case '/icon-512.png':
        return pngResponse(await generatedIcon(link));
      case '/sw.js':
        return new Response(SW_JS, {
          headers: { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-cache' },
        });
      case '/launch':
        return html(launchPage(link), 200, { 'Cache-Control': 'no-store' });
      case '/install.mobileconfig':
        return profileResponse(env, link, url, brand);
    }
  }
  return html(notFoundPage(brand), 404);
}

// ───────────────────────────── Link creation ─────────────────────────────

async function createLink(request, env, reqUrl) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid request.' }, 400);
  }

  // Forgive swapped fields: website typed into "App name" and a name typed into "Website address".
  if (body && !normalizeUrl(body.url) && normalizeUrl(body.name) && /[./]/.test(body.name || '')) {
    [body.url, body.name] = [body.name, /\./.test(body.url || '') ? '' : body.url];
  }
  const target = normalizeUrl(body && body.url);
  if (!target) return json({ error: 'Enter a valid website address, like https://example.com' }, 400);
  if (isBlockedHost(target.hostname) || target.hostname === reqUrl.hostname)
    return json({ error: 'That address can’t be turned into an app.' }, 400);

  if (env.SAFE_BROWSING_KEY && (await isUnsafe(target.href, env.SAFE_BROWSING_KEY)))
    return json({ error: 'Google Safe Browsing flags this website as unsafe, so it can’t be used.' }, 400);

  const meta = await fetchMeta(target);
  const name = (cleanText(body.name) || meta.name || prettyHost(target.hostname)).slice(0, 40);
  const slug = await uniqueSlug(env, name);

  const link = {
    slug,
    url: target.href,
    host: target.hostname,
    name,
    themeColor: meta.themeColor || colorFor(target.hostname),
    icon: meta.icon ? { width: meta.icon.width, height: meta.icon.height, source: meta.icon.source } : null,
    profileUuid: crypto.randomUUID().toUpperCase(),
    clipUuid: crypto.randomUUID().toUpperCase(),
    createdAt: new Date().toISOString(),
  };

  if (meta.icon) await env.LINKS.put(`icon:${slug}`, meta.icon.bytes);
  await env.LINKS.put(`link:${slug}`, JSON.stringify(link));

  return json(
    {
      slug,
      name: link.name,
      url: link.url,
      host: link.host,
      appLink: `${reqUrl.origin}/a/${slug}/`,
      icon: `${reqUrl.origin}/a/${slug}/icon.png`,
      warnings: meta.warnings,
    },
    201
  );
}

async function getLink(env, slug) {
  const raw = await env.LINKS.get(`link:${slug}`);
  return raw ? JSON.parse(raw) : null;
}

async function uniqueSlug(env, name) {
  const base =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'app';
  for (let i = 0; i < 5; i++) {
    const slug = `${base}-${Math.random().toString(36).slice(2, 6)}`;
    if (!(await env.LINKS.get(`link:${slug}`))) return slug;
  }
  return `${base}-${crypto.randomUUID().slice(0, 8)}`;
}

function normalizeUrl(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s || s.length > 2048) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  if (!u.hostname.includes('.') || u.username || u.password) return null;
  u.hash = '';
  return u;
}

function isBlockedHost(host) {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h.startsWith('[')) return true; // IPv6 literals
  const ip = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31))
      return true;
  }
  return false;
}

async function isUnsafe(href, key) {
  try {
    const res = await fetch(`https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client: { clientId: 'appdrop', clientVersion: '1.0' },
        threatInfo: {
          threatTypes: ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE', 'POTENTIALLY_HARMFUL_APPLICATION'],
          platformTypes: ['ANY_PLATFORM'],
          threatEntryTypes: ['URL'],
          threatEntries: [{ url: href }],
        },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Array.isArray(data.matches) && data.matches.length > 0;
  } catch {
    return false;
  }
}

// ───────────────────────────── Website metadata ─────────────────────────────

async function fetchMeta(target) {
  const out = { name: null, themeColor: null, icon: null, warnings: [] };
  let page = '';
  let base = target;

  try {
    const res = await fetch(target.href, { headers: FETCH_HEADERS, redirect: 'follow', signal: AbortSignal.timeout(8000) });
    if (res.url) base = new URL(res.url);
    if (res.ok && (res.headers.get('content-type') || '').includes('html')) page = (await res.text()).slice(0, 400_000);
    else out.warnings.push(`Couldn’t read the page (HTTP ${res.status}), so default details were used.`);
  } catch {
    out.warnings.push('Couldn’t reach the website from our server. The app link still works, but the name and icon may be generic. You can set the name yourself.');
  }

  const links = [...page.matchAll(/<link\b[^>]*>/gi)].map((m) => parseAttrs(m[0]));
  const metas = [...page.matchAll(/<meta\b[^>]*>/gi)].map((m) => parseAttrs(m[0]));
  const metaContent = (key) => {
    const tag = metas.find((a) => (a.name || a.property || '').toLowerCase() === key);
    return tag && tag.content ? decodeEntities(tag.content).trim() : null;
  };
  const title = page.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  let manifest = null;
  let manifestBase = base;
  const manifestLink = links.find((a) => relsOf(a).includes('manifest') && a.href);
  if (manifestLink) {
    try {
      const r = await fetch(new URL(manifestLink.href, base).href, { headers: FETCH_HEADERS, signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        manifestBase = new URL(r.url || new URL(manifestLink.href, base).href);
        manifest = await r.json();
      }
    } catch {
      /* ignore broken manifests */
    }
  }

  out.name = firstText(
    metaContent('apple-mobile-web-app-title'),
    manifest && manifest.short_name,
    manifest && manifest.name,
    metaContent('application-name'),
    metaContent('og:site_name'),
    title && shortenTitle(decodeEntities(title[1]))
  );
  out.themeColor = validColor(metaContent('theme-color')) || validColor(manifest && manifest.theme_color);

  // Icon candidates, best first. Only PNG is accepted (iOS Web Clips need PNG).
  const candidates = [];
  for (const a of links) {
    if (!a.href) continue;
    const rels = relsOf(a);
    let href;
    try {
      href = new URL(a.href, base).href;
    } catch {
      continue;
    }
    if (rels.includes('apple-touch-icon') || rels.includes('apple-touch-icon-precomposed'))
      candidates.push({ href, size: maxSize(a.sizes) || 180, prio: 3 });
    else if (rels.includes('icon') && /png/i.test(a.type || a.href)) candidates.push({ href, size: maxSize(a.sizes) || 32, prio: 1 });
  }
  for (const i of (manifest && Array.isArray(manifest.icons) && manifest.icons) || []) {
    if (!i || !i.src || !/png/i.test(i.type || i.src) || /maskable/.test(i.purpose || '')) continue;
    try {
      candidates.push({ href: new URL(i.src, manifestBase).href, size: maxSize(i.sizes) || 192, prio: 2 });
    } catch {}
  }
  candidates.sort((a, b) => Math.min(b.size, 1024) - Math.min(a.size, 1024) || b.prio - a.prio);
  candidates.push(
    { href: new URL('/apple-touch-icon.png', base).href, size: 180 },
    { href: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(base.hostname)}&sz=256`, size: 256 }
  );

  const seen = new Set();
  let best = null;
  let attempts = 0;
  for (const c of candidates) {
    if (seen.has(c.href) || attempts >= 6) continue;
    seen.add(c.href);
    attempts++;
    const icon = await fetchPng(c.href);
    if (icon && (!best || icon.width > best.width)) best = icon;
    if (best && best.width >= 180) break;
  }
  out.icon = best;
  if (!best && page) out.warnings.push('No usable icon was found on the website, so a lettered icon was generated.');
  return out;
}

async function fetchPng(href) {
  try {
    const r = await fetch(href, { headers: FETCH_HEADERS, signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (bytes.length > MAX_ICON_BYTES || !isPng(bytes)) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    const width = dv.getUint32(16);
    const height = dv.getUint32(20);
    if (width < 32 || width !== height) return null; // tiny or non-square icons look bad
    return { bytes, width, height, source: href };
  } catch {
    return null;
  }
}

const isPng = (b) => b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

function parseAttrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g))
    out[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? '';
  return out;
}
const relsOf = (a) => (a.rel || '').toLowerCase().split(/\s+/);
function maxSize(sizes) {
  if (!sizes) return 0;
  return Math.max(0, ...String(sizes).split(/\s+/).map((s) => parseInt(s, 10) || 0));
}
function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}
function shortenTitle(t) {
  const first = t.replace(/\s+/g, ' ').trim().split(/\s+[|–—·•:-]\s+/)[0];
  return first.slice(0, 40);
}
function firstText(...vals) {
  for (const v of vals) {
    const c = cleanText(v);
    if (c) return c;
  }
  return null;
}
function cleanText(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
}
function validColor(c) {
  if (typeof c !== 'string') return null;
  c = c.trim();
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c) ? c : null;
}
function prettyHost(host) {
  const parts = host.replace(/^www\./, '').split('.');
  let main = parts[parts.length - 2] || parts[0];
  if (main.length <= 3 && parts.length > 2) main = parts[parts.length - 3]; // e.g. shop.co.uk
  return main.charAt(0).toUpperCase() + main.slice(1);
}

// ───────────────────────────── Android / desktop: web manifest ─────────────────────────────

function manifestResponse(link) {
  const siteIconOk = link.icon && link.icon.width >= 144;
  const icons = siteIconOk
    ? [{ src: 'icon.png', sizes: `${link.icon.width}x${link.icon.height}`, type: 'image/png', purpose: 'any' }]
    : [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }];
  const shortName = link.name.length <= 12 ? link.name : link.name.split(' ')[0].slice(0, 12);
  const manifest = {
    id: `/a/${link.slug}/`,
    name: link.name,
    short_name: shortName,
    description: `${link.name} (${link.host})`,
    start_url: `/a/${link.slug}/launch`,
    scope: `/a/${link.slug}/`,
    display: 'standalone',
    background_color: link.themeColor,
    theme_color: link.themeColor,
    icons,
  };
  return new Response(JSON.stringify(manifest, null, 2), {
    headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=300' },
  });
}

const SW_JS = `// Minimal service worker so every browser treats this as an installable app.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => e.respondWith(fetch(e.request)));
`;

// ───────────────────────────── iOS: configuration profile ─────────────────────────────

async function profileResponse(env, link, reqUrl, brand) {
  const icon = await iconBytes(env, link);
  const prefix = reqUrl.hostname.split('.').reverse().join('.').replace(/[^a-zA-Z0-9.-]/g, '');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>FullScreen</key>
      <true/>
      <key>Icon</key>
      <data>${toBase64(icon)}</data>
      <key>IgnoreManifestScope</key>
      <true/>
      <key>IsRemovable</key>
      <true/>
      <key>Label</key>
      <string>${xmlEscape(link.name)}</string>
      <key>Precomposed</key>
      <true/>
      <key>URL</key>
      <string>${xmlEscape(link.url)}</string>
      <key>PayloadDescription</key>
      <string>Adds ${xmlEscape(link.name)} to your Home Screen.</string>
      <key>PayloadDisplayName</key>
      <string>${xmlEscape(link.name)}</string>
      <key>PayloadIdentifier</key>
      <string>${prefix}.webclip.${link.slug}</string>
      <key>PayloadType</key>
      <string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key>
      <string>${link.clipUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Installs ${xmlEscape(link.name)} (${xmlEscape(link.host)}) as an app on your Home Screen. It only adds an icon — it doesn’t change any settings.</string>
  <key>PayloadDisplayName</key>
  <string>${xmlEscape(link.name)}</string>
  <key>PayloadIdentifier</key>
  <string>${prefix}.profile.${link.slug}</string>
  <key>PayloadOrganization</key>
  <string>${xmlEscape(brand)}</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${link.profileUuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/x-apple-aspen-config',
      'Content-Disposition': `inline; filename="${link.slug}.mobileconfig"`,
      'Cache-Control': 'no-store',
    },
  });
}

// ───────────────────────────── Icons ─────────────────────────────

async function iconBytes(env, link) {
  if (link.icon) {
    const stored = await env.LINKS.get(`icon:${link.slug}`, 'arrayBuffer');
    if (stored) return new Uint8Array(stored);
  }
  return generatedIcon(link);
}

function pngResponse(bytes) {
  return new Response(bytes, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' } });
}

// A 512×512 PNG with the app's first letter, drawn from a tiny pixel font.
const FONT = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '10001', '11001', '10101', '10011', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};

async function generatedIcon(link) {
  const size = 512;
  const [r, g, b] = hexToRgb(link.themeColor || colorFor(link.host));
  const ch = ((link.name.normalize('NFKD').match(/[a-z0-9]/i) || ['A'])[0] || 'A').toUpperCase();
  const glyph = FONT[ch] || FONT.A;
  const cell = 30; // 5×7 glyph → 150×210 px, inside the maskable safe zone
  const gx = (size - 5 * cell) / 2;
  const gy = (size - 7 * cell) / 2;
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const shade = 1.12 - (0.28 * y) / size; // soft vertical gradient
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const col = Math.floor((x - gx) / cell);
      const row = Math.floor((y - gy) / cell);
      const on = row >= 0 && row < 7 && col >= 0 && col < 5 && glyph[row][col] === '1';
      if (on) {
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 255;
      } else {
        rgba[i] = Math.min(255, r * shade);
        rgba[i + 1] = Math.min(255, g * shade);
        rgba[i + 2] = Math.min(255, b * shade);
      }
      rgba[i + 3] = 255;
    }
  }
  return encodePng(size, size, rgba);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
async function zlibDeflate(bytes) {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
async function encodePng(w, h, rgba) {
  const raw = new Uint8Array(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0;
    raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (1 + w * 4) + 1);
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', await zlibDeflate(raw)),
    pngChunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function colorFor(seed) {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return hslToHex(h % 360, 0.55, 0.45);
}
function hslToHex(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return '#' + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function hexToRgb(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

// ───────────────────────────── Helpers ─────────────────────────────

function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/(.{68})/g, '$1\n      ');
}
const xmlEscape = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const esc = xmlEscape;
const jsString = (s) => JSON.stringify(String(s)).replace(/</g, '\\u003c');

function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...headers,
    },
  });
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// ───────────────────────────── Pages ─────────────────────────────

const BASE_CSS = `
*{box-sizing:border-box}
:root{--bg:#f5f5f7;--card:#fff;--ink:#111114;--muted:#6b6b76;--line:#e6e6ea;--accent:#3b5bfd;--accent-ink:#fff;--ok:#12805c;--warn:#a15c00;--radius:20px}
@media (prefers-color-scheme:dark){:root{--bg:#0d0d10;--card:#17171c;--ink:#f2f2f5;--muted:#9a9aa6;--line:#2a2a33;--accent:#6d84ff;--ok:#3ccf98;--warn:#f0a340}}
html,body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--accent)}
.wrap{max-width:560px;margin:0 auto;padding:28px 18px 60px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:-.01em}
.brand i{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,var(--accent),#9b5cff);display:inline-block}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:22px}
h1{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:28px 0 10px}
h2{font-size:18px;margin:0 0 12px}
p.lead{color:var(--muted);margin:0 0 22px;font-size:17px}
label{display:block;font-size:14px;font-weight:600;margin:0 0 6px}
input{width:100%;font:inherit;padding:14px 14px;border-radius:12px;border:1px solid var(--line);background:var(--bg);color:var(--ink);outline:none}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 25%,transparent)}
.field{margin-bottom:14px}
.btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;font:inherit;font-weight:650;padding:15px 18px;border-radius:14px;border:0;background:var(--accent);color:var(--accent-ink);text-decoration:none;cursor:pointer}
.btn[disabled]{opacity:.55;cursor:default}
.btn.secondary{background:transparent;color:var(--ink);border:1px solid var(--line)}
.row{display:flex;gap:10px}.row>*{flex:1}
.muted{color:var(--muted)}.small{font-size:13.5px}
.err{color:#d33;font-size:14px;margin-top:10px;min-height:1px}
.app{display:flex;align-items:center;gap:16px}
.app img{width:72px;height:72px;border-radius:17px;box-shadow:0 2px 10px rgba(0,0,0,.12);flex:none;background:var(--line)}
.app .name{font-size:21px;font-weight:700;letter-spacing:-.02em;line-height:1.2}
.pill{display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--muted);background:var(--bg);border:1px solid var(--line);border-radius:999px;padding:3px 10px;margin-top:6px}
ol.steps{list-style:none;padding:0;margin:18px 0 0;counter-reset:s}
ol.steps li{counter-increment:s;display:flex;gap:12px;padding:10px 0;border-top:1px solid var(--line)}
ol.steps li:first-child{border-top:0}
ol.steps li::before{content:counter(s);flex:none;width:26px;height:26px;border-radius:50%;background:var(--bg);border:1px solid var(--line);display:grid;place-items:center;font-size:13px;font-weight:700}
.note{font-size:14px;padding:12px 14px;border-radius:12px;background:color-mix(in srgb,var(--warn) 12%,transparent);color:var(--ink);margin-top:14px}
.success{font-size:15px;padding:12px 14px;border-radius:12px;background:color-mix(in srgb,var(--ok) 14%,transparent);margin-top:14px}
.hidden{display:none!important}
.gap{height:14px}
details{margin-top:16px;font-size:14.5px}summary{cursor:pointer;color:var(--muted)}
kbd{font:inherit;font-weight:650;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:0 6px}
footer{margin-top:26px;text-align:center;font-size:12.5px;color:var(--muted)}
`;

function shell(title, body, head = '') {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title>
${head}
<style>${BASE_CSS}</style>
</head><body>${body}</body></html>`;
}

function homePage(brand) {
  return shell(
    `${brand} — turn any website into an app`,
    `<div class="wrap">
  <div class="brand"><i></i>${esc(brand)}</div>
  <h1>Turn any website into an app.</h1>
  <p class="lead">Paste a link and get a shareable install link. Anyone who opens it can add the site to their iPhone, Android or computer as an app, with sign-in kept.</p>

  <form id="form" class="card" autocomplete="off">
    <div class="field">
      <label for="url">Website address</label>
      <input id="url" name="url" type="text" inputmode="url" placeholder="https://admin.yoursite.com" required autofocus>
    </div>
    <div class="field">
      <label for="name">App name <span class="muted" style="font-weight:400">(optional)</span></label>
      <input id="name" name="name" type="text" maxlength="40" placeholder="Detected automatically">
    </div>
    <button class="btn" id="go" type="submit">Create app link</button>
    <div class="err" id="err" role="alert"></div>
  </form>

  <div id="result" class="card hidden" style="margin-top:16px">
    <div class="app">
      <img id="r-icon" alt="">
      <div><div class="name" id="r-name"></div><div class="pill" id="r-host"></div></div>
    </div>
    <div class="gap"></div>
    <label for="r-link">Your app link</label>
    <input id="r-link" readonly>
    <div class="gap"></div>
    <div class="row">
      <button class="btn" id="copy" type="button">Copy link</button>
      <button class="btn secondary" id="share" type="button">Share</button>
    </div>
    <div class="gap"></div>
    <a class="btn secondary" id="open" target="_blank" rel="noopener">Open install page</a>
    <div id="r-warn" class="note hidden"></div>
    <div style="text-align:center;margin-top:18px">
      <img id="qr" width="180" height="180" alt="QR code for the app link" style="border-radius:12px;background:#fff;padding:8px">
      <div class="small muted">On a computer? Scan this with your phone.</div>
    </div>
  </div>

  <div class="card" style="margin-top:16px">
    <h2>How it works</h2>
    <ol class="steps">
      <li><div><b>Paste a website.</b> <span class="muted">We fetch its name and icon. The website doesn't need any changes.</span></div></li>
      <li><div><b>Share the app link.</b> <span class="muted">Send it to yourself, your team or your customers.</span></div></li>
      <li><div><b>Open and install.</b> <span class="muted">The link walks iPhone, Android and desktop users through installing in a few taps.</span></div></li>
    </ol>
  </div>
  <footer>${esc(brand)} doesn't see or store anyone's login. The installed app opens the real website directly.</footer>
</div>
<script>
const $ = (id) => document.getElementById(id);
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('err').textContent = '';
  $('go').disabled = true; $('go').textContent = 'Creating…';
  try {
    const res = await fetch('/api/links', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: $('url').value, name: $('name').value }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Something went wrong.');
    $('r-icon').src = data.icon;
    $('r-name').textContent = data.name;
    $('r-host').textContent = 'Opens ' + data.host;
    $('r-link').value = data.appLink;
    $('open').href = data.appLink;
    $('qr').src = 'https://api.qrserver.com/v1/create-qr-code/?size=360x360&margin=0&data=' + encodeURIComponent(data.appLink);
    const w = $('r-warn');
    if (data.warnings && data.warnings.length) { w.textContent = data.warnings.join(' '); w.classList.remove('hidden'); } else w.classList.add('hidden');
    $('result').classList.remove('hidden');
    $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    $('err').textContent = err.message;
  } finally {
    $('go').disabled = false; $('go').textContent = 'Create app link';
  }
});
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('r-link').value); } catch { $('r-link').select(); document.execCommand('copy'); }
  $('copy').textContent = 'Copied ✓'; setTimeout(() => $('copy').textContent = 'Copy link', 1600);
});
$('share').addEventListener('click', async () => {
  const url = $('r-link').value;
  if (navigator.share) { try { await navigator.share({ title: $('r-name').textContent, text: 'Install ' + $('r-name').textContent + ' as an app', url }); } catch {} }
  else { $('copy').click(); }
});
</script>`
  );
}

function installPage(brand, link, env) {
  const signed = env.PROFILE_SIGNED === 'true';
  const name = esc(link.name);
  const host = esc(link.host);
  const head = `
<link rel="manifest" href="manifest.webmanifest">
<meta name="theme-color" content="${esc(link.themeColor)}">
<link rel="apple-touch-icon" href="icon.png">
<link rel="icon" href="icon.png">
<meta name="apple-mobile-web-app-title" content="${name}">
<meta property="og:title" content="Install ${name}">
<meta property="og:description" content="Add ${name} to your Home Screen as an app.">
<meta property="og:image" content="icon.png">
<meta name="robots" content="noindex">`;

  return shell(
    `Install ${link.name}`,
    `<div class="wrap">
  <div class="card">
    <div class="app">
      <img src="icon.png" alt="">
      <div><div class="name">${name}</div><div class="pill">🔒 Opens ${host}</div></div>
    </div>

    <!-- iPhone / iPad (Safari) -->
    <section id="ios" class="hidden">
      <div class="gap"></div>
      <a class="btn" id="ios-install" href="install.mobileconfig">Install on iPhone</a>
      <ol class="steps">
        <li><div>Tap <b>Install on iPhone</b>, then tap <kbd>Allow</kbd>.</div></li>
        <li><div>Open the <b>Settings</b> app and tap <b>Profile Downloaded</b> near the top.</div></li>
        <li><div>Tap <kbd>Install</kbd> in the top-right corner, enter your passcode, then tap <kbd>Install</kbd> again.</div></li>
        <li><div>Open <b>${name}</b> from your Home Screen and sign in once. It will remember you.</div></li>
      </ol>
      ${
        signed
          ? ''
          : `<div class="note small">iOS may show “Not Verified” on the profile. This only means the profile hasn't been signed with a certificate yet. It just adds a Home Screen icon for ${host}.</div>`
      }
      <details><summary>Prefer the Share menu?</summary>
        <ol class="steps">
          <li><div>Open <a href="${esc(link.url)}">${host}</a> in Safari.</div></li>
          <li><div>Tap the <b>Share</b> button, then <b>Add to Home Screen</b>.</div></li>
          <li><div>Make sure <b>Open as Web App</b> is on, then tap <kbd>Add</kbd>.</div></li>
        </ol>
      </details>
    </section>

    <!-- iOS but not Safari -->
    <section id="ios-other" class="hidden">
      <div class="note">To install on iPhone, open this page in <b>Safari</b>. Other browsers can't install apps on iOS.</div>
      <div class="gap"></div>
      <button class="btn" data-copy>Copy link to open in Safari</button>
    </section>

    <!-- In-app browsers (Instagram, WhatsApp, etc.) -->
    <section id="inapp" class="hidden">
      <div class="note">This page is open inside another app. Tap <b>⋯</b> or <b>⋮</b> and choose <b>Open in browser</b> (Safari on iPhone, Chrome on Android) to install.</div>
      <div class="gap"></div>
      <button class="btn" data-copy>Copy link</button>
    </section>

    <!-- Android & desktop -->
    <section id="pwa" class="hidden">
      <div class="gap"></div>
      <button class="btn" id="pwa-install" disabled>Preparing install…</button>
      <div id="pwa-manual" class="hidden">
        <ol class="steps" id="steps-android">
          <li><div>Tap the <b>⋮</b> menu in the top-right corner of Chrome.</div></li>
          <li><div>Tap <b>Add to Home screen</b> (or <b>Install app</b>), then <kbd>Install</kbd>.</div></li>
          <li><div>Open <b>${name}</b> from your Home Screen and sign in once.</div></li>
        </ol>
        <ol class="steps hidden" id="steps-desktop">
          <li><div><b>Chrome or Edge:</b> click the install icon at the right end of the address bar, or open the menu and choose <b>Cast, save and share → Install page as app</b>.</div></li>
          <li><div><b>Safari on Mac:</b> choose <b>File → Add to Dock</b>.</div></li>
          <li><div>Open <b>${name}</b> from your apps and sign in once.</div></li>
        </ol>
      </div>
      <div id="pwa-done" class="success hidden">Installed. Open <b>${name}</b> from your Home Screen or app list.</div>
    </section>

    <div class="gap"></div>
    <a class="btn secondary" href="${esc(link.url)}" rel="noopener">Open website without installing</a>
  </div>
  <footer>This install link opens <b>${host}</b>. ${esc(brand)} isn't affiliated with ${host}. · <a href="/">Make your own</a></footer>
</div>
<script>
(function () {
  var launch = 'launch';
  var ua = navigator.userAgent;
  var standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (standalone) { location.replace(launch); return; }

  var $ = function (id) { return document.getElementById(id); };
  var show = function (id) { $(id).classList.remove('hidden'); };
  var isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var isAndroid = /Android/i.test(ua);
  var inApp = /FBAN|FBAV|Instagram|Line\\/|WhatsApp|Snapchat|Twitter|LinkedInApp|MicroMessenger|GSA\\//i.test(ua);
  var iosOtherBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|YaBrowser|DuckDuckGo/i.test(ua);

  document.querySelectorAll('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var done = function () { b.textContent = 'Copied ✓'; };
      if (navigator.clipboard) navigator.clipboard.writeText(location.href).then(done, done); else done();
    });
  });

  if (inApp) { show('inapp'); return; }
  if (isIOS) { show(iosOtherBrowser ? 'ios-other' : 'ios'); return; }

  // Android + desktop: installable web app
  show('pwa');
  if (!isAndroid) { $('steps-android').classList.add('hidden'); $('steps-desktop').classList.remove('hidden'); }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { scope: './' }).catch(function () {});

  var deferred = null;
  var btn = $('pwa-install');
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferred = e;
    btn.disabled = false;
    btn.textContent = 'Install app';
    $('pwa-manual').classList.add('hidden');
  });
  btn.addEventListener('click', function () {
    if (!deferred) return;
    deferred.prompt();
    deferred.userChoice.then(function (c) {
      if (c.outcome === 'accepted') { btn.classList.add('hidden'); show('pwa-done'); }
      deferred = null;
    });
  });
  window.addEventListener('appinstalled', function () { btn.classList.add('hidden'); show('pwa-done'); });
  setTimeout(function () {
    if (!deferred) { btn.classList.add('hidden'); show('pwa-manual'); }
  }, 2500);
})();
</script>`,
    head
  );
}

function launchPage(link) {
  return shell(
    link.name,
    `<div style="min-height:100vh;display:grid;place-items:center;text-align:center">
  <div><img src="icon.png" width="88" height="88" style="border-radius:20px" alt=""><div class="muted" style="margin-top:12px">Opening ${esc(link.name)}…</div>
  <noscript><a href="${esc(link.url)}">Continue</a></noscript></div>
</div>
<script>location.replace(${jsString(link.url)});</script>`,
    `<meta name="theme-color" content="${esc(link.themeColor)}"><link rel="manifest" href="manifest.webmanifest">`
  );
}

function notFoundPage(brand) {
  return shell(
    'Link not found',
    `<div class="wrap"><div class="brand"><i></i>${esc(brand)}</div><h1>This app link doesn't exist.</h1>
<p class="lead">It may have been typed wrong or removed.</p><a class="btn" href="/">Create an app link</a></div>`
  );
}
