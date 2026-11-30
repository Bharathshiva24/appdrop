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

import { BRAND_ASSETS, LOGO_SVG } from './brand.js';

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

  const asset = BRAND_ASSETS[path];
  if (asset && request.method === 'GET') {
    const bytes = Uint8Array.from(atob(asset.data), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { 'Content-Type': asset.type, 'Cache-Control': 'public, max-age=86400' } });
  }
  if (path === '/' && request.method === 'GET') return html(homePage(brand, url.origin));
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
        return html(installPage(brand, link, env, url.origin), 200, { 'Cache-Control': 'no-store' });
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
:root{
  --bg:#fff;--bg-2:#fafafa;--surface:#fff;--ink:#171717;--ink-2:#404040;--muted:#666;--faint:#8f8f8f;
  --line:#eaeaea;--line-2:#d4d4d4;--grid:#f0f0f0;
  --primary:#171717;--primary-hover:#383838;--primary-ink:#fff;
  --blue:#0068d6;--blue-soft:#f0f7ff;
  --ok-bg:#f0fdf4;--ok:#15803d;--warn-bg:#fff9eb;--warn:#a35200;--err:#e5484d;--r:4px;
  --pad-x:clamp(20px,5vw,80px);
  --font:"Geist",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  --mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace
}
@media (prefers-color-scheme:dark){:root{
  --bg:#000;--bg-2:#0a0a0a;--surface:#0a0a0a;--ink:#ededed;--ink-2:#c7c7c7;--muted:#a1a1a1;--faint:#707070;
  --line:#242424;--line-2:#3a3a3a;--grid:#141414;
  --primary:#ededed;--primary-hover:#cfcfcf;--primary-ink:#0a0a0a;
  --blue:#52a8ff;--blue-soft:#0a1a2e;
  --ok-bg:#05200f;--ok:#4ade80;--warn-bg:#241a05;--warn:#ffb224;--err:#ff6369}}
html,body{height:100%}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--bg);color:var(--ink);
  font:15px/1.6 var(--font);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
a{color:var(--blue);text-underline-offset:3px}
::selection{background:var(--ink);color:var(--bg)}
.nav{height:64px;flex:none;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:0 var(--pad-x);
  background:color-mix(in srgb,var(--bg) 85%,transparent);backdrop-filter:saturate(180%) blur(8px);-webkit-backdrop-filter:saturate(180%) blur(8px);
  border-bottom:1px solid var(--line);position:sticky;top:0;z-index:10}
.logo{display:flex;align-items:center;gap:10px;font-weight:600;font-size:18px;letter-spacing:-.04em;color:var(--ink);text-decoration:none}
.logo svg{width:24px;height:24px;display:block;color:var(--ink)}
.nav-links{display:flex;align-items:center;gap:8px;font-size:14px}
.nav-links a:not(.btn){color:var(--muted);text-decoration:none;padding:6px 10px;border-radius:var(--r);transition:color .15s,background .15s}
.nav-links a:not(.btn):hover{color:var(--ink);background:var(--bg-2)}
main{flex:1;display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr)}
.pane{padding:clamp(40px,7vw,104px) var(--pad-x);position:relative}
.pane.alt{background:var(--bg-2);border-left:1px solid var(--line)}
.hero{background-image:linear-gradient(var(--grid) 1px,transparent 1px),linear-gradient(90deg,var(--grid) 1px,transparent 1px);background-size:56px 56px;background-position:-1px -1px}
.hero::before{content:"";position:absolute;inset:0;background:radial-gradient(ellipse 80% 70% at 20% 30%,transparent 0%,var(--bg) 78%);pointer-events:none}
.hero>*{position:relative}
@media (max-width:900px){main{grid-template-columns:1fr}.pane.alt{border-left:0;border-top:1px solid var(--line)}.hide-sm{display:none!important}}
.eyebrow{display:inline-flex;align-items:center;gap:8px;font:500 12px/1 var(--mono);letter-spacing:.02em;color:var(--ink-2);
  background:var(--surface);border:1px solid var(--line);padding:7px 10px;border-radius:var(--r)}
.eyebrow::before{content:"";width:6px;height:6px;background:var(--ok);border-radius:50%}
h1{font-size:clamp(38px,5vw,64px);line-height:1;letter-spacing:-.055em;margin:22px 0 18px;font-weight:600;max-width:14ch}
h2{font-size:20px;line-height:1.3;letter-spacing:-.03em;margin:0 0 6px;font-weight:600}
.lead{font-size:18px;line-height:1.6;color:var(--muted);max-width:50ch;margin:0 0 36px;letter-spacing:-.005em}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:24px}
.card.raised{box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px -12px rgba(0,0,0,.12)}
.stack>*+*{margin-top:16px}
label{display:block;font-size:13px;font-weight:500;color:var(--ink-2);margin:0 0 8px}
.opt{font-weight:400;color:var(--faint)}
input{width:100%;height:44px;font:inherit;font-size:15px;padding:0 12px;border-radius:var(--r);border:1px solid var(--line-2);
  background:var(--surface);color:var(--ink);outline:none;transition:border-color .15s,box-shadow .15s}
input::placeholder{color:var(--faint)}
input:hover{border-color:var(--faint)}
input:focus{border-color:var(--ink);box-shadow:0 0 0 3px color-mix(in srgb,var(--ink) 12%,transparent)}
input[readonly]{background:var(--bg-2);color:var(--ink-2);font-family:var(--mono);font-size:13.5px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:44px;padding:0 18px;font:inherit;font-size:14.5px;font-weight:500;
  border-radius:var(--r);border:1px solid transparent;cursor:pointer;text-decoration:none;transition:background .15s,border-color .15s,color .15s;white-space:nowrap}
.btn-primary{background:var(--primary);color:var(--primary-ink)}.btn-primary:hover{background:var(--primary-hover)}
.btn-secondary{background:var(--surface);color:var(--ink);border-color:var(--line-2)}.btn-secondary:hover{background:var(--bg-2);border-color:var(--faint)}
.btn-block{width:100%}.btn-sm{height:34px;padding:0 12px;font-size:14px}
.btn[disabled]{opacity:.5;cursor:default}
.btn .arrow{transition:transform .15s}.btn:hover .arrow{transform:translateX(2px)}
.row{display:flex;gap:8px}.row>*{flex:1}
.err{color:var(--err);font-size:14px;margin-top:4px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:20px}
.chip{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:var(--muted);border:1px solid var(--line);border-radius:var(--r);padding:4px 10px;background:var(--surface)}
.chip svg{width:14px;height:14px;color:var(--ink)}
.label-caps{font:500 12px/1 var(--mono);letter-spacing:.04em;text-transform:uppercase;color:var(--faint);margin:0 0 20px}
ol.steps{list-style:none;padding:0;margin:0;counter-reset:s}
ol.steps li{counter-increment:s;display:flex;gap:14px;padding:16px 0;border-top:1px solid var(--line)}
ol.steps li:first-child{border-top:0;padding-top:0}
ol.steps li:last-child{padding-bottom:0}
ol.steps li::before{content:counter(s,decimal-leading-zero);flex:none;width:28px;height:24px;border-radius:var(--r);border:1px solid var(--line);
  background:var(--surface);color:var(--ink-2);display:grid;place-items:center;font:500 11.5px/1 var(--mono)}
ol.steps b{color:var(--ink);font-weight:600}
.muted{color:var(--muted)}.small{font-size:14px}
.features{display:grid;grid-template-columns:1fr;gap:0;margin-top:48px;border:1px solid var(--line);border-radius:var(--r);background:var(--surface)}
.feature{display:flex;gap:14px;padding:18px 20px;border-top:1px solid var(--line)}
.feature:first-child{border-top:0}
.feature .ic{flex:none;width:32px;height:32px;border-radius:var(--r);border:1px solid var(--line);display:grid;place-items:center;color:var(--ink);background:var(--bg-2)}
.feature .ic svg{width:16px;height:16px}
.feature b{display:block;font-size:14.5px;font-weight:600;letter-spacing:-.01em}
.app{display:flex;align-items:center;gap:16px}
.app img{width:64px;height:64px;border-radius:var(--r);flex:none;background:var(--line);border:1px solid var(--line)}
.app .name{font-size:24px;font-weight:600;letter-spacing:-.04em;line-height:1.15;word-break:break-word}
.badge{display:inline-flex;align-items:center;gap:6px;font:400 12.5px/1.4 var(--mono);color:var(--muted);background:var(--bg-2);border:1px solid var(--line);
  border-radius:var(--r);padding:3px 8px;margin-top:8px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge svg{width:12px;height:12px;flex:none}
.notice{font-size:14px;padding:12px 14px;border-radius:var(--r);background:var(--warn-bg);color:var(--warn);border:1px solid color-mix(in srgb,var(--warn) 22%,transparent)}
.success{font-size:14px;padding:12px 14px;border-radius:var(--r);background:var(--ok-bg);color:var(--ok);border:1px solid color-mix(in srgb,var(--ok) 25%,transparent)}
.qr{display:flex;gap:18px;align-items:center}
.qr img{width:120px;height:120px;background:#fff;padding:8px;border:1px solid var(--line);border-radius:var(--r);flex:none}
.hidden{display:none!important}
details{font-size:14px}summary{cursor:pointer;color:var(--muted);font-weight:500}summary:hover{color:var(--ink)}
kbd{font:500 12.5px/1.6 var(--mono);color:var(--ink);background:var(--bg-2);border:1px solid var(--line);border-bottom-width:2px;border-radius:var(--r);padding:0 6px}
footer{flex:none;display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 24px;padding:20px var(--pad-x);background:var(--bg);
  border-top:1px solid var(--line);font-size:13px;color:var(--faint)}
footer a{color:var(--muted)}
.status{display:inline-flex;align-items:center;gap:8px}.status::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--ok)}
`;

const ICON = {
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="5" y="11" width="14" height="10"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  apple: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M16.4 12.6c0-2.4 2-3.6 2.1-3.7-1.1-1.7-2.9-1.9-3.5-1.9-1.5-.2-2.9.9-3.7.9s-1.9-.9-3.2-.8c-1.6 0-3.2 1-4 2.4-1.7 3-.4 7.4 1.2 9.8.8 1.2 1.8 2.5 3 2.4 1.2 0 1.7-.8 3.2-.8s1.9.8 3.2.8c1.3 0 2.2-1.2 3-2.4.9-1.4 1.3-2.7 1.3-2.8 0 0-2.6-1-2.6-3.9zM14 5.3c.7-.8 1.1-1.9 1-3-.9 0-2.1.6-2.8 1.4-.6.7-1.2 1.8-1 2.9 1.1.1 2.1-.5 2.8-1.3z"/></svg>',
  android: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17.6 9.5 19.4 6.4a.4.4 0 0 0-.7-.4l-1.8 3.1A11 11 0 0 0 12 8a11 11 0 0 0-4.9 1.1L5.3 6a.4.4 0 0 0-.7.4l1.8 3.1A10 10 0 0 0 1.5 17h21a10 10 0 0 0-4.9-7.5zM7 14.3a1 1 0 1 1 0-2 1 1 0 0 1 0 2zm10 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2z"/></svg>',
  desktop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="12"/><path d="M8 20h8M12 16v4"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m8 8-4 4 4 4M16 8l4 4-4 4"/></svg>',
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3"/></svg>',
  bolt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>',
};

function shell(title, body, head = '') {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap">
${head}
<style>${BASE_CSS}</style>
</head><body>${body}</body></html>`;
}

function brandHead(origin, title, description, extra = '') {
  return `
<meta name="description" content="${esc(description)}">
<meta name="theme-color" content="#000000">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta property="og:type" content="website">
<meta property="og:site_name" content="AppDrop">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${esc(origin)}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(origin)}/og.png">${extra}`;
}

function nav(brand, right = '') {
  return `<header class="nav"><a class="logo" href="/">${LOGO_SVG}${esc(brand)}</a><nav class="nav-links">${right}</nav></header>`;
}
function footer(brand, text) {
  return `<footer><span>© ${new Date().getFullYear()} ${esc(brand)}</span><span>${text}</span></footer>`;
}

function homePage(brand, origin) {
  const title = `${brand}: turn any website into an app`;
  const desc = 'Paste a website link and get a shareable install link. Add any site to iPhone, Android or desktop as an app, no code needed.';
  return shell(
    title,
    `${nav(brand, `<a href="#how" class="hide-sm">How it works</a><a href="#why" class="hide-sm">Why ${esc(brand)}</a>`)}
<main>
  <section class="pane hero">
    <span class="eyebrow">No code · No app store</span>
    <h1>Turn any website into an app.</h1>
    <p class="lead">Paste a link and get a shareable install link. Anyone who opens it can add the site to their iPhone, Android phone or computer as an app, and stay signed in.</p>

    <form id="form" class="card raised stack" autocomplete="off" style="max-width:600px">
      <div>
        <label for="url">Website address</label>
        <input id="url" name="url" type="text" inputmode="url" autocapitalize="off" spellcheck="false" placeholder="https://admin.yoursite.com" required autofocus>
      </div>
      <div>
        <label for="name">App name <span class="opt">(optional)</span></label>
        <input id="name" name="name" type="text" maxlength="40" placeholder="Detected from the website">
      </div>
      <button class="btn btn-primary btn-block" id="go" type="submit">Create app link <span class="arrow">→</span></button>
      <div class="err hidden" id="err" role="alert"></div>
    </form>

    <div class="chips">
      <span class="chip">${ICON.apple}iPhone &amp; iPad</span>
      <span class="chip">${ICON.android}Android</span>
      <span class="chip">${ICON.desktop}Windows &amp; Mac</span>
    </div>
  </section>

  <aside class="pane alt">
    <div id="result" class="card raised stack hidden" style="margin-bottom:48px">
      <p class="label-caps status" style="margin:0">Ready</p>
      <div class="app">
        <img id="r-icon" alt="">
        <div style="min-width:0"><div class="name" id="r-name"></div><div class="badge">${ICON.lock}<span id="r-host"></span></div></div>
      </div>
      <input id="r-link" readonly aria-label="App link">
      <div class="row">
        <button class="btn btn-primary" id="copy" type="button">Copy link</button>
        <button class="btn btn-secondary" id="share" type="button">Share</button>
        <a class="btn btn-secondary" id="open" target="_blank" rel="noopener">Open</a>
      </div>
      <div id="r-warn" class="notice hidden"></div>
      <div class="qr hide-sm">
        <img id="qr" alt="QR code for the app link">
        <div class="small muted">Scan with your phone's camera to open the install page.</div>
      </div>
    </div>

    <p class="label-caps" id="how">How it works</p>
    <ol class="steps">
      <li><div><b>Paste a website.</b> <span class="muted">We read its name and icon automatically. The website doesn't need any changes.</span></div></li>
      <li><div><b>Share the app link.</b> <span class="muted">Send it to yourself, your team or your customers.</span></div></li>
      <li><div><b>Open and install.</b> <span class="muted">The link guides iPhone, Android and desktop users through installing in a few taps.</span></div></li>
    </ol>

    <div class="features" id="why">
      <div class="feature"><span class="ic">${ICON.code}</span><div><b>No development</b><span class="muted small">Works with existing websites. Nothing to build or submit to an app store.</span></div></div>
      <div class="feature"><span class="ic">${ICON.key}</span><div><b>Sign-in kept</b><span class="muted small">The app opens the real website, so users log in once and stay logged in.</span></div></div>
      <div class="feature"><span class="ic">${ICON.bolt}</span><div><b>Full-screen experience</b><span class="muted small">Launches from the Home Screen without browser bars, like a native app.</span></div></div>
    </div>
  </aside>
</main>
${footer(brand, `${esc(brand)} never sees your passwords. Installed apps open the real website directly.`)}
<script>
const $ = (id) => document.getElementById(id);
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('err').classList.add('hidden');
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
    $('qr').src = 'https://api.qrserver.com/v1/create-qr-code/?size=264x264&margin=0&data=' + encodeURIComponent(data.appLink);
    const w = $('r-warn');
    if (data.warnings && data.warnings.length) { w.textContent = data.warnings.join(' '); w.classList.remove('hidden'); } else w.classList.add('hidden');
    $('result').classList.remove('hidden');
    $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    $('err').textContent = err.message; $('err').classList.remove('hidden');
  } finally {
    $('go').disabled = false; $('go').innerHTML = 'Create app link <span class="arrow">→</span>';
  }
});
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('r-link').value); } catch { $('r-link').select(); document.execCommand('copy'); }
  $('copy').textContent = 'Copied'; setTimeout(() => $('copy').textContent = 'Copy link', 1600);
});
$('share').addEventListener('click', async () => {
  const url = $('r-link').value;
  if (navigator.share) { try { await navigator.share({ title: $('r-name').textContent, text: 'Install ' + $('r-name').textContent + ' as an app', url }); } catch {} }
  else { $('copy').click(); }
});
</script>`,
    brandHead(origin, title, desc, `\n<meta property="og:url" content="${esc(origin)}/">`)
  );
}

function installPage(brand, link, env, origin) {
  const signed = env.PROFILE_SIGNED === 'true';
  const name = esc(link.name);
  const host = esc(link.host);
  const title = `Install ${link.name} as an app`;
  const desc = `Add ${link.name} (${link.host}) to your Home Screen as an app in a few taps.`;
  const pageUrl = `${origin}/a/${link.slug}/`;
  const head = `
<link rel="manifest" href="manifest.webmanifest">
<meta name="theme-color" content="${esc(link.themeColor)}">
<meta name="description" content="${esc(desc)}">
<link rel="icon" href="icon.png">
<link rel="apple-touch-icon" href="icon.png">
<meta name="apple-mobile-web-app-title" content="${name}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(brand)}">
<meta property="og:url" content="${esc(pageUrl)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(origin)}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${esc(origin)}/og.png">
<meta name="robots" content="noindex">`;

  return shell(
    `Install ${link.name}`,
    `${nav(brand, `<a class="btn btn-secondary btn-sm" href="/">Create your own</a>`)}
<main>
  <section class="pane hero">
    <div class="app">
      <img src="icon.png" alt="">
      <div style="min-width:0"><div class="name">${name}</div><div class="badge">${ICON.lock}Opens ${host}</div></div>
    </div>
    <div style="max-width:560px;margin-top:32px" class="stack">

      <!-- iPhone / iPad (Safari) -->
      <section id="ios" class="hidden stack">
        <a class="btn btn-primary btn-block" id="ios-install" href="install.mobileconfig">Install on iPhone</a>
        <div class="card">
          <ol class="steps">
            <li><div>Tap <b>Install on iPhone</b>, then tap <kbd>Allow</kbd>.</div></li>
            <li><div>Open the <b>Settings</b> app and tap <b>Profile Downloaded</b> near the top.</div></li>
            <li><div>Tap <kbd>Install</kbd> in the top-right corner, enter your passcode, then tap <kbd>Install</kbd> again.</div></li>
            <li><div>Open <b>${name}</b> from your Home Screen and sign in once. It will remember you.</div></li>
          </ol>
        </div>
        ${
          signed
            ? ''
            : `<div class="notice">iOS may show “Not Verified” on the profile. This only means the profile hasn't been signed with a certificate yet. It just adds a Home Screen icon for ${host}.</div>`
        }
        <details><summary>Prefer the Share menu?</summary>
          <div class="card" style="margin-top:12px"><ol class="steps">
            <li><div>Open <a href="${esc(link.url)}">${host}</a> in Safari.</div></li>
            <li><div>Tap the <b>Share</b> button, then <b>Add to Home Screen</b>.</div></li>
            <li><div>Make sure <b>Open as Web App</b> is on, then tap <kbd>Add</kbd>.</div></li>
          </ol></div>
        </details>
      </section>

      <!-- iOS but not Safari -->
      <section id="ios-other" class="hidden stack">
        <div class="notice">To install on iPhone, open this page in <b>Safari</b>. Other browsers can't install apps on iOS.</div>
        <button class="btn btn-primary btn-block" data-copy>Copy link to open in Safari</button>
      </section>

      <!-- In-app browsers (Instagram, WhatsApp, etc.) -->
      <section id="inapp" class="hidden stack">
        <div class="notice">This page is open inside another app. Tap <b>⋯</b> or <b>⋮</b> and choose <b>Open in browser</b> (Safari on iPhone, Chrome on Android) to install.</div>
        <button class="btn btn-primary btn-block" data-copy>Copy link</button>
      </section>

      <!-- Android & desktop -->
      <section id="pwa" class="hidden stack">
        <button class="btn btn-primary btn-block" id="pwa-install" disabled>Preparing install…</button>
        <div id="pwa-manual" class="card hidden">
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

      <a class="btn btn-secondary btn-block" href="${esc(link.url)}" rel="noopener">Open website without installing</a>
    </div>
  </section>

  <aside class="pane alt">
    <div class="hide-sm" style="margin-bottom:40px">
      <p class="label-caps">Install on your phone</p>
      <div class="qr">
        <img src="https://api.qrserver.com/v1/create-qr-code/?size=264x264&margin=0&data=${encodeURIComponent(pageUrl)}" alt="QR code for this page">
        <div class="small muted">Scan with your phone's camera to open this page and install ${name} on iPhone or Android.</div>
      </div>
    </div>
    <p class="label-caps">About this app</p>
    <div class="features" style="margin-top:0">
      <div class="feature"><span class="ic">${ICON.lock}</span><div><b>Opens ${host}</b><span class="muted small">The app loads the real website. Your password goes only to ${host}.</span></div></div>
      <div class="feature"><span class="ic">${ICON.key}</span><div><b>Stays signed in</b><span class="muted small">Sign in once inside the app and it remembers you.</span></div></div>
      <div class="feature"><span class="ic">${ICON.bolt}</span><div><b>Easy to remove</b><span class="muted small">Delete it from your Home Screen like any other app.</span></div></div>
    </div>
  </aside>
</main>
${footer(brand, `This install link opens ${host}. ${esc(brand)} isn't affiliated with ${host}.`)}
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
      var done = function () { b.textContent = 'Copied'; };
      if (navigator.clipboard) navigator.clipboard.writeText(location.href).then(done, done); else done();
    });
  });

  if (inApp) { show('inapp'); return; }
  if (isIOS) { show(iosOtherBrowser ? 'ios-other' : 'ios'); return; }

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
    `<div style="flex:1;display:grid;place-items:center;text-align:center">
  <div><img src="icon.png" width="80" height="80" style="border-radius:4px" alt=""><div class="muted" style="margin-top:14px">Opening ${esc(link.name)}…</div>
  <noscript><a href="${esc(link.url)}">Continue</a></noscript></div>
</div>
<script>location.replace(${jsString(link.url)});</script>`,
    `<meta name="theme-color" content="${esc(link.themeColor)}"><link rel="manifest" href="manifest.webmanifest">`
  );
}

function notFoundPage(brand) {
  return shell(
    'Link not found',
    `${nav(brand)}
<main style="grid-template-columns:1fr"><section class="pane">
  <span class="eyebrow">404</span>
  <h1>This app link doesn't exist.</h1>
  <p class="lead">It may have been typed wrong or removed.</p>
  <a class="btn btn-primary" href="/">Create an app link</a>
</section></main>
${footer(brand, '')}`,
    `<link rel="icon" href="/favicon.ico" sizes="any"><link rel="icon" href="/favicon.svg" type="image/svg+xml">`
  );
}
