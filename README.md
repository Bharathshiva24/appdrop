# AppDrop: paste a website, get an "install as app" link

**Paste URL → get app link → open link → install.** The website owner doesn't need to change anything.

| Device | What the app link does | Taps |
|---|---|---|
| iPhone / iPad (Safari, Chrome, Edge) | Opens the real website and shows **Share → Add to Home Screen**. Apple offers websites no install API, so this is the minimum. The saved app keeps the user's existing login | 3 |
| Android (Chrome, Edge, Samsung Internet) | One **Install** button, then the browser's confirmation. Installs a web app with the site's name and icon that opens the real website | 2 |
| Windows / Mac (Chrome, Edge) | Same as Android | 2 |
| Instagram, WhatsApp and other in-app browsers | One button reopens the link in Chrome (Android) or Safari (iOS) | 1 |

No files, configuration profiles or Settings changes are involved on any device.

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
| `SAFE_BROWSING_KEY` | Google Safe Browsing API key, used to block known phishing and malware URLs |

## Project layout

```
api/index.js       Vercel function: every URL is routed here (vercel.json)
api/_lib/worker.js      The app: pages, link API, device detection, web app manifest, icons
api/_lib/storage.js     Upstash Redis storage (REST, no dependencies) + in-memory fallback
test/              npm test: end-to-end checks with a fake website and fake Redis
```

## How it works

- `POST /api/links` fetches the site and reads its name, theme color and best **PNG** icon (apple-touch-icon, then manifest icons, then favicon). If none is found, it generates a lettered icon. The link is saved in Redis.
- `/a/<slug>/` is the install page. It detects the OS and browser and shows only the quickest flow for that device.
- `/a/<slug>/manifest.webmanifest` + `sw.js` make the page installable on Android and desktop. The app starts at `/launch`, which forwards to the real site.

## Known limits of this prototype

- **iOS can't be one-click.** Apple doesn't let websites trigger installation, so iPhone users tap Share → Add to Home Screen → Add.
- **On Android and desktop, Chrome shows a thin URL bar** inside the installed app, because the real site is on a different domain from the install link. This is a browser rule.
- **Some sign-in methods don't work inside installed web apps,** e.g. "Sign in with Google" popups on some sites.
- **Abuse protection is basic.** It blocks local and private addresses and checks Safe Browsing if a key is set. Before a public launch, add rate limiting, brand-name blocking and a way to report and disable links.
- Icons must be square PNGs, at least 144 px for Android. Smaller ones fall back to the generated icon there.
