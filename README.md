# dsh-remote-gate

A third-party phone remote-access plugin compatible with DeepSeek Harness (DSH): one npm package that adds a "📱 Phone access" panel to your dsh settings — custom username/password, LAN QR access, and a one-click public cloudflared tunnel. The phone browser shows the exact same dsh web as your computer, live, with **no dsh config changes, no public IP, no phone VPN**.

> ⚠️ **Non-official notice**: this is a community third-party project with no affiliation, endorsement, partnership or authorization from DeepSeek. The project name follows the official brand guidelines (using the DSH abbreviation to signal ecosystem association).

**Supported devices**: any device with a modern browser — phones, tablets, laptops, desktops. The client installs **nothing** (the QR code is just a phone convenience; other devices simply open the URL).

## How it works

dsh web's `/api` browser-trust fence only accepts requests whose Host/Origin look loopback (the CLI deliberately forbids binding to 0.0.0.0). This plugin runs an authenticated "header-rewriting" gateway inside the dsh process:

```
phone browser ──HTTPS──> cloudflared tunnel ┐
phone browser ──HTTP──> LAN direct ─────────┴─> gateway (0.0.0.0:3088)
                                                ├ ① Basic auth (custom username/password, fail-limited)
                                                └ ② Host/Origin rewritten to 127.0.0.1:<dsh port>
                                                      └─> dsh web (zero changes, zero restarts)
```

## Install

**From the GitHub release (recommended — no npm account needed):**

```sh
dsh plugin --profile web add https://github.com/OUYE2023/dsh-remote-gate/releases/download/v0.1.2/dsh-remote-gate-0.1.0.tgz -w
```

Replace `v0.1.2` with the latest release tag from the [Releases](https://github.com/OUYE2023/dsh-remote-gate/releases) page.

Restart `dsh web`, then open dsh Settings → "📱 Phone access" for LAN addresses and QR codes.

Local install (unpublished / development):

```sh
dsh plugin --profile web add "D:\path\to\dsh-remote-gate" -w
```

> npm install (`dsh plugin --profile web add dsh-remote-gate -w`) will be available once the package is published to npm.

## Usage

1. **LAN (same Wi-Fi)**: scan the QR code or open `http://<computer-ip>:3088`, then enter the username/password shown in the panel (default `dsh` / a 20-char random password you can replace).
2. **Public (away from home)**: click "Enable public access" → accept the notice → cloudflared is downloaded on first use (~55MB, official source with mirror fallback, SHA-256 verified) → scan the public QR from any network.
3. Fixed public address: switch to "Named tunnel" and fill in your Cloudflare Zero Trust domain and Tunnel Token (point the Service at `http://127.0.0.1:3088`).

## Config (optional, cordis.patch.yml / --patch)

```yaml
dsh-remote-gate:
  enabled: true   # master switch
  port: 3088      # phone-access port
  user: dsh       # default username
  pass: ""        # blank = auto-generate a 20-char password persisted under $DSH_HOME/dsh-remote-gate/
```

## CLI

```sh
dsh-remote-gate status   # status and LAN addresses
dsh-remote-gate rotate   # re-roll the random password (takes effect on next dsh restart; use the panel for live changes)
```

## Security

- Every source (LAN and public) must pass Basic auth; constant-time comparison plus per-IP failure limiting (≥10 failures in 5 minutes → 5-minute lock).
- Public access is "link + username/password"; use a strong password and turn it off when done.
- The quick-tunnel URL changes each time it is enabled; use a named tunnel with a strong password for a fixed address.

## Compatibility

- Node ≥ 20, dsh running the web profile.
- Tested with dsh 0.1.5-rc.1, 0.2.1-rc.2 and 0.3.0-rc.2 (web profile, browser session and settings panel).
- Browser-session launch token: `connection.authenticatedUrl` (dsh 0.1.2–0.2.x) or the `webserver/entry-url` event (dsh 0.3.x), auto-detected.
- RPC gate: `connection.requestRejection` (dsh 0.2.x) or `connection.authentication.authenticate` (dsh 0.3.x), falling back to a loopback Host check; on dsh 0.3 the route also runs behind the web server's default auth policy.
- Strips the browser-side `Sec-Fetch-Site` header before forwarding: dsh's Host/Origin fence rejects `cross-site` with 403 `forbidden`, which happens after Basic auth when the phone opens the link from another app.
- Injects `crypto.randomUUID` / `AbortSignal.any` polyfills for insecure LAN HTTP contexts (no-op where native).

## Development

```sh
npm install
npm run build:client   # client/index.jsx → client/client.js
npm test               # gateway unit tests (auth/rewrite/rate-limit/LAN switch/WS)
```

## License

Apache-2.0
