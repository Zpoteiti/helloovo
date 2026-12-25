# apps/desktop — helloovo desktop app

Electron GUI shell for Windows, macOS, and Linux. It embeds the helloovo daemon
in-process, connects to the live helloovo server (or a self-hosted server),
pairs securely with the full-hostname confirmation dialog, and ships an isolated
Co-Browser driven over CDP 1.3.

## Security baseline

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
- The renderer talks to the main process only through the whitelisted preload
  API (`window.ovoDesktop`); every IPC payload is validated with zod in the main
  process too.
- External links open in the system browser (`setWindowOpenHandler` → deny +
  `shell.openExternal`).
- Server URLs must be `https://` (or `wss://`, normalized to `https://`); plain
  `http://`/`ws://` is exempted only for loopback (`127.0.0.1` / `localhost` / `::1`).
  No `workers.dev` host is hardcoded.
- Credentials and TOFU pins are isolated per server origin in
  `helloovo-desktop-config.json` (mode 0600). Secrets are encrypted with
  Electron `safeStorage` when an OS keyring is available; otherwise they fall
  back to a 0600 plaintext file with a warning.
- Every reconnect generates a fresh random nonce; the server signs it with its
  Ed25519 key. A fingerprint mismatch or invalid signature aborts the
  connection immediately, never overwrites the pin, and shows a red security
  alert dialog.
- Both `helloovo://pair?server=...&code=...` deep links and manual pairing
  always show an enlarged, high-contrast **full hostname** confirmation dialog
  before pairing (anti-phishing against lookalike domains).
- Zero `cookie-import.ts`, zero `web-proxy.ts`, zero `--remote-debugging-port`,
  zero Chrome cookie decryption.

## Server URL

Default: `https://helloovo.com`. Override for self-hosted servers (e.g.
`https://dev.helloovo.com`, `https://openoctopus.apple.com`) at build time with
`OVO_DESKTOP_SERVER_URL`, at runtime with the same environment variable, or via
the pairing dialog / `ovo:device:set-server-url` IPC.

## Development

```bash
npm ci
npm run build:packages
npm run build --workspace @helloovo/daemon
npm run build:main --workspace @helloovo/desktop   # esbuild -> dist/main.cjs + dist/preload.cjs
npm run dev --workspace @helloovo/desktop
```

### Linux dev `chrome-sandbox` setup

Electron's Chromium sandbox requires its `chrome-sandbox` helper to be owned by
root with the SUID bit set:

```bash
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

Only if you cannot set the SUID helper (for example inside an unprivileged
container) you may use the explicit development script, which passes
`--no-sandbox`:

```bash
npm run dev:no-sandbox --workspace @helloovo/desktop
```

Never ship or use `--no-sandbox` in production builds.

## Co-Browser

- `WebContentsView` with dedicated persistent partition `persist:ovo-cobrowser`
  (never the user's main browser).
- `webContents.debugger` attached at CDP `1.3`.
- Toolbar view: real tab list/active tab, URL bar, Pause / Takeover / Stop
  kill-switch buttons, and a collapse/open toggle. The host renderer reserves
  right-side space so the panel never covers chat; a launcher pill reopens it.
- Every navigate/click waits explicitly for page load before inspecting.
- Accessibility snapshots include stable ref IDs (`e1`, `e2`, …) and bounding
  box coordinates; screenshots return image metadata and bytes.
- MCP tools (`cobrowser_open`, `cobrowser_snapshot`, `cobrowser_click`,
  `cobrowser_type`, `cobrowser_press`, `cobrowser_scroll`, `cobrowser_screenshot`,
  `cobrowser_tabs_list`, `cobrowser_tabs_open`, `cobrowser_tabs_close`,
  `cobrowser_wait`, `cobrowser_evaluate`) are registered on the embedded
  daemon's MCP server with full JSON Schemas.

## Packaging

`electron-builder.yml` builds:

| Platform | Targets |
|---|---|
| Windows | NSIS installer + portable (x64) |
| macOS | DMG (arm64 + x64) |
| Linux | AppImage + deb (x64) |

`extraResources` bundles the shared `apps/web/dist` build as a fallback shell;
primary loading uses the live server URL. Release CI builds unsigned artifacts
and labels them clearly in the release notes.

```bash
npm run package --workspace @helloovo/desktop
```

## Gates

```bash
npm run typecheck --workspace @helloovo/desktop
npm run test --workspace @helloovo/desktop
npm run build:main --workspace @helloovo/desktop
```
