// Vercel entry point. Every URL is rewritten here (see vercel.json) and handed to the app.
import app from '../src/worker.js';
import { storageFromEnv } from '../src/storage.js';

const env = {
  LINKS: storageFromEnv(process.env),
  APP_NAME: process.env.APP_NAME || 'AppDrop',
  PROFILE_SIGNED: process.env.PROFILE_SIGNED || 'false',
  SAFE_BROWSING_KEY: process.env.SAFE_BROWSING_KEY || '',
};

async function handle(request) {
  // vercel.json passes the original path as ?__p=…; restore it so routing sees the real URL.
  const url = new URL(request.url);
  const original = url.searchParams.get('__p');
  if (original !== null) {
    url.searchParams.delete('__p');
    url.pathname = '/' + original.replace(/^\/+/, '');
  }
  const proto = request.headers.get('x-forwarded-proto');
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  if (host) url.host = host;
  if (proto) url.protocol = proto + ':';

  const init = { method: request.method, headers: request.headers };
  if (!['GET', 'HEAD'].includes(request.method)) {
    init.body = await request.arrayBuffer();
  }
  return app.fetch(new Request(url, init), env);
}

export const GET = handle;
export const POST = handle;
export const HEAD = handle;
