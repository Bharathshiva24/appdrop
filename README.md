# AppDrop: paste a website, get an "install as app" link

**Paste URL → get app link → open link → install.** The website owner doesn't need to change anything.

| Device | What the app link does | Taps |
|---|---|---|
| iPhone / iPad (Safari) | Downloads a configuration profile with a full-screen **Web Clip** that opens the real website | ~4 |
| Android (Chrome, Edge, Samsung Internet) | Installs a small web app with the site's name and icon, which opens the real website | 1–2 |
| Windows / Mac (Chrome, Edge) | Same as Android | 1–2 |

The installed app keeps its own cookies, so users sign in once and stay signed in.

## Deploy on Vercel

1. Push this repo to GitHub.
2. In Vercel, click **Add New → Project** and import the repo. No build settings are needed: leave Framework Preset as **Other**.
3. In the project, go to **Storage → Create Database → Upstash (Redis)**, create a free database and connect it to the project.
   This adds the `KV_REST_API_URL` and `KV_REST_API_TOKEN` environment variables automatically.
4. **Redeploy**, so the deployment picks up the new variables.
5. Open `https://<your-project>.vercel.app`, paste a website and open the app link on your phone.

Without Redis connected, the app still runs, but links are kept in memory and disappear. That's only useful for a quick test.

### Optional environment variables

| Name | Purpose |
|---|---|
| `APP_NAME` | Brand name shown on the pages (default `AppDrop`) |
| `PROFILE_SIGNED` | Set to `true` once iOS profiles are signed (hides the "Not Verified" note) |
| `SAFE_BROWSING_KEY` | Google Safe Browsing API key, used to block known phishing and malware URLs |

## Project layout

```
api/index.js       Vercel function: every URL is routed here (vercel.json)
api/_lib/worker.js      The app: pages, link API, iOS profile, Android manifest, icons
api/_lib/storage.js     Upstash Redis storage (REST, no dependencies) + in-memory fallback
test/              npm test: end-to-end checks with a fake website and fake Redis
```

## How it works

- `POST /api/links` fetches the site and reads its name, theme color and best **PNG** icon (apple-touch-icon, then manifest icons, then favicon). If none is found, it generates a lettered icon. The link is saved in Redis.
- `/a/<slug>/` is the install page. It detects the device and shows the right flow. Users who open it inside Instagram or WhatsApp are told to open it in their browser.
- `/a/<slug>/install.mobileconfig` is the iOS profile (`com.apple.webClip.managed`, `FullScreen`, `IgnoreManifestScope`).
- `/a/<slug>/manifest.webmanifest` + `sw.js` make the page installable on Android and desktop. The app starts at `/launch`, which forwards to the real site.

## Known limits of this prototype

- **iOS profiles aren't signed yet,** so iOS shows "Not Verified". To fix this, sign each profile (PKCS#7) with a code-signing certificate, then set `PROFILE_SIGNED=true`.
- **On Android and desktop, Chrome shows a thin URL bar** inside the installed app, because the real site is on a different domain from the install link. This is a browser rule.
- **Some sign-in methods don't work inside installed web apps,** e.g. "Sign in with Google" popups on some sites.
- **Abuse protection is basic.** It blocks local and private addresses and checks Safe Browsing if a key is set. Before a public launch, add rate limiting, brand-name blocking and a way to report and disable links.
- Icons must be square PNGs, at least 144 px for Android. Smaller ones fall back to the generated icon there.
