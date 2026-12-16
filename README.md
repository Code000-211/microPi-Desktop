<p align="center">
  <img src="desktop/icon.png" alt="microPi-Desktop icon" width="64" height="64" />
</p>

<h1 align="center">microPi-Desktop</h1>

<p align="center">
  <b>Lightweight Linux desktop workbench for <a href="https://github.com/Code000-211/microPi">microPi</a> (<code>upi</code>).</b><br />
  Single static Go binary · Embedded React UI · In-process sessions · Git worktrees · Subagent hub · SSH remote hosts
</p>

<p align="center">
  <a href="https://code000-211.github.io/microPi/"><b>Interactive Demo</b></a> ·
  <a href="#installation">Install</a> ·
  <a href="#showcase">Showcase</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#capabilities">Capabilities</a> ·
  <a href="#remote-linux--gpu-hosts-over-ssh">Remote SSH</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#building-from-source">Build</a> ·
  <a href="#support">Support</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workbench-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/workbench-light.png" />
    <img src="docs/assets/workbench-dark.png" alt="microPi-Desktop Workbench" width="100%" />
  </picture>
</p>

---

**microPi-Desktop** compiles `microPi`'s Go engine (`github.com/MichaelKinsy/PiG/coding`) and its React frontend into one static `CGO_ENABLED=0` executable — no Electron, no Tauri, and no runtime dependencies. Launching `upi-desktop` opens an isolated Chromium `--app` window backed by the local `upi-daemon` and shuts the daemon down cleanly on window close.

## Installation

Linux `x86_64` and `arm64` (verifies `SHA256SUMS` and installs `upi-daemon`, `upi-desktop`, icon, and `.desktop` launcher under `~/.local`):

```sh
curl -fsSL https://github.com/Code000-211/microPi-Desktop/releases/latest/download/install.sh | sh
```

<details>
<summary>Installer options and browser configuration</summary>

| Variable | Default | Purpose |
|---|---|---|
| `MICROPI_DESKTOP_VERSION` | `latest` | Pin a specific release tag (for example `v0.2.0`) |
| `MICROPI_DESKTOP_PREFIX` / `PREFIX` | `~/.local` | Install prefix (`<prefix>/bin` and `<prefix>/share`) |
| `MICROPI_DESKTOP_BIN_DIR` | `~/.local/bin` | Override binary install directory |
| `MICROPI_DESKTOP_SHARE_DIR` | `~/.local/share` | Override desktop entry and icon directory |
| `UPI_BROWSER` | auto-detect | Browser binary for `--app` mode (`google-chrome`, `chromium`, `brave-browser`, `vivaldi`, `microsoft-edge`; falls back to `xdg-open`) |

</details>

## Showcase

| Dark Mode · Chat, Code Blocks & Git Staging | Light Mode · CodeMirror 6 Editor |
|---|---|
| ![Dark Workbench with syntax-highlighted code block and Git staging panel](docs/assets/workbench-dark.png) | ![Light Workbench with multi-language CodeMirror 6 editor](docs/assets/workbench-light.png) |
| Streaming turns, collapsible thinking and inline edit diffs, 31-language code blocks, `@`-file mentions, context/cost meter, live `Checks` toggle, unified/split diffs, commit log, branch switcher, staging, and `Push`. | Adaptive Dark / Light / System themes, `Ctrl+P` Command Palette, `docsearch` project search, and multi-tab CodeMirror 6 editor covering 12 languages. |

<p align="center">
  <img src="docs/assets/settings-models.png" alt="Settings modal showing local Ollama discovery and cloud provider API-key management" width="82%" />
  <br />
  <sub><b>Models &amp; Providers:</b> Auto-discover local Ollama / LM Studio / llama.cpp / vLLM servers (<code>models.json</code>) and manage cloud API keys inline (<code>auth.json</code> + env detection).</sub>
</p>

## Architecture

```mermaid
flowchart LR
  UI["upi-desktop<br/>Standalone Chromium --app<br/>(isolated profile)"]
  subgraph Binary["upi-daemon (single static Go binary)"]
    API["HTTP + WebSocket API<br/>Embedded React UI"]
    Core["microPi Core (in-process)<br/>Sessions · Workflows · Subagents · Checks"]
    Tools["Workspace Services<br/>Git & Worktrees · docsearch · Linux PTY"]
    SSH["SSH Auto-Tunnel<br/>~/.ssh/config"]
  end
  CLI["upi CLI<br/>Shared ~/.micropi/agent<br/>(flock + fsnotify sync)"]
  Remote["Remote Linux / GPU Host<br/>Remote upi-daemon"]

  UI <-->|"Loopback HTTP / WS<br/>(Bearer token)"| API
  API --> Core
  API --> Tools
  Core <-->|"Read-only live tail<br/>& one-click takeover"| CLI
  SSH <-->|"On-demand loopback tunnel"| Remote
```

- **`upi-daemon`** hosts the embedded web bundle, authenticated REST/WS API, in-process sessions, `docsearch`, PTY terminals, and SSH tunnels.
- **`upi-desktop`** is a symlink to `upi-daemon` (equivalent to `upi-daemon --app`). If a local daemon is already healthy, it opens a window against it instead of spawning a second instance.
- **Shared CLI state:** sessions, `auth.json`, `models.json`, `settings.json`, and `keybindings.json` live in `~/.micropi/agent` and stay synchronized with the `upi` CLI via advisory file locks (`flock`) and `fsnotify`.

## Capabilities

| Area | Included in v0.2.0 |
|---|---|
| **Chat & Streaming** | Live streaming with collapsible thinking blocks, tool traces, and inline edit diff previews; `@`-file mention autocomplete; syntax-highlighted code blocks (31 languages, copy, soft-wrap, line numbers, clickable file links); copy/edit message actions; image paste, drag-and-drop, and upload (`PNG`, `JPEG`, `WebP`, `GIF`); live `Steer` vs `Follow-up` queues; context fill meter, cost display, live background `Checks` toggle, and manual `/compact`; in-chat search (`Ctrl+F`); WebSocket auto-reconnect with full snapshot recovery. |
| **Projects & Worktrees** | Command Palette (`Ctrl+P`) across workspace files, sessions, and actions; collapsible project sidebar with dirty/error status dots, pinning, archiving, inline rename, quick-filter search, and two-step session deletion; Hero screen recent-session & status summary; browseable directory picker (local and remote); Git worktree creation, switching, merge with automatic conflict abort, and cleanup. |
| **Diff & Git Panel** | Resizable right panel (`320`–`760 px`, persisted); syntax-highlighted `Unified` and side-by-side `Split` patch viewer with click-to-reference (`file:line`); per-file and bulk `Stage` / `Unstage`; discard with confirmation; commit (all or staged-only); `Push`; collapsible commit `Log`; inline Git branch switcher and creation; worktree merge. |
| **Files & Editor** | Multi-file editor tabs with unsaved-state tracking, workspace file tree, in-process `docsearch` project search, and CodeMirror 6 editor with syntax highlighting for Go, TypeScript/JavaScript, Python, Rust, C/C++, CSS, HTML, XML, JSON, YAML, SQL, and Markdown. |
| **Hub, Checks & Workflows** | Live Subagent tree with transcript inspector and direct steer messaging; background Bash job monitor; live compiler/linter check diagnostics with clickable `file:line` jumps and status-bar toggle; native `/grill-me`, `/plan` (rendered Markdown plan & approval gate), `/goal`, `/teamwork`, and `/deep` controls; resizable bottom terminal drawer (``Ctrl+` ``) and right-panel Linux PTY (`xterm.js`). |
| **Persistent Memory (opt-in)** | Right-panel **Memory** tab with attention badge, opt-in toggle, inline `memory.json` config drawer, **Project \| System-wide** switcher, agent-assisted **+ Add / Ingest** (prompt or workspace document/text), and **Proposals**, **Due**, **Verified**, **Blocked** (tombstones), and **Audit** queues shared with `upi` ([Memory Guide](https://github.com/Code000-211/microPi/blob/PiG/docs/memory.md)). |
| **Providers & Extensions** | Inline cloud API-key management (`auth.json` + env detection); local/custom OpenAI- and Anthropic-compatible provider discovery and probing (`models.json`); global and per-project system prompts (`APPEND_SYSTEM.md`, `SYSTEM.md`); `pi.dev` catalog for extensions, skills, prompts, and themes with live session reload. |

## Remote Linux / GPU Hosts over SSH

1. Place the static `upi-daemon` binary in `~/.local/bin/upi-daemon` (or anywhere on `PATH`) on any host listed in `~/.ssh/config`.
2. Press `Ctrl+K` (or click the host pill in the top bar) and choose **`ssh: <host>`**.

`upi-desktop` starts the remote daemon on demand over SSH, forwards it to a local loopback port, and exposes the remote filesystem, Git worktrees, directory picker, `docsearch`, and PTY natively in the same UI.

## Keyboard Shortcuts

All shortcuts are configurable under **Settings -> Remote & Shortcuts** (`~/.micropi/agent/keybindings.json`):

| Shortcut | Action |
|---|---|
| `Ctrl+P` | Open Command Palette (files, sessions, actions) |
| ``Ctrl+` `` | Toggle bottom terminal drawer |
| `Ctrl+B` | Toggle left sidebar |
| `Ctrl+J` | Toggle right workbench panel |
| `Ctrl+N` | Start a new session |
| `Ctrl+K` | Open Host, Workspaces & Worktrees modal |
| `Ctrl+,` | Open Settings |
| `Ctrl+F` | Search in active chat |
| `Ctrl+S` | Save active file in editor |
| `Esc` | Close modal/dialog or abort running agent turn |

<details>
<summary>CLI flags (<code>upi-daemon</code> / <code>upi-desktop</code>)</summary>

```text
upi-daemon [flags]
upi-desktop [flags]   # symlink to upi-daemon; defaults to --app=true

  --app              Open standalone Chromium app window and exit on close
  --browser string   Override browser binary for --app mode (or set UPI_BROWSER)
  --listen string    Loopback address to bind (default "127.0.0.1:0")
  --unix string      Optional Unix domain socket path instead of TCP loopback
  --agent-dir string Override microPi agent directory (default ~/.micropi/agent)
  --state-file path  Optional discovery JSON path (default ~/.micropi/app/daemon.json)
  --token string     Explicit bearer token (default: random 256-bit hex; or UPI_DAEMON_TOKEN)
  --token-file path  Read the token from this file; created (0600, random) if missing
  --allow-host list  Comma-separated extra host names the daemon answers to (or UPI_ALLOW_HOSTS)
  --connect URL      Open an app window on a remote daemon instead of starting one
  --print-discovery  Print discovery JSON (pid, addr, token) to stdout on startup
```

</details>

## Remote access (Tailscale or SSH)

The daemon serves the whole UI, so another desktop connects to it with `upi-desktop --connect`.

Server:

```bash
upi-daemon --listen 100.64.0.1:4177 \
  --allow-host box.tailnet.ts.net,100.64.0.1 \
  --token-file ~/.micropi/app/token
```

Client (token from the server's token file; use `UPI_DAEMON_TOKEN` to keep it out of the process list):

```bash
UPI_DAEMON_TOKEN=... upi-desktop --connect http://box.tailnet.ts.net:4177
```

- Without `--allow-host`, requests with any Host other than loopback are not restricted, but browsers only accept loopback origins. With it, a foreign Host header is rejected (403), which blocks DNS rebinding.
- The daemon speaks plain HTTP. Tailscale encrypts the link; do not expose the port on the open internet.
- Systemd user unit: `ExecStart=%h/.local/bin/upi-daemon --listen 100.64.0.1:4177 --allow-host box.tailnet.ts.net,100.64.0.1 --token-file %h/.micropi/app/token`, then `loginctl enable-linger $USER`.
- SSH alternative, no flags needed: `ssh -L 4177:127.0.0.1:4177 server`, then open `http://127.0.0.1:4177/?token=...`.

## Building from Source

Requires **Go 1.27+**, **Node.js 22+**, **pnpm 10+**, and a sibling checkout of [`Code000-211/microPi`](https://github.com/Code000-211/microPi) (`PiG` branch) at `../microPi`:

```bash
git clone -b PiG https://github.com/Code000-211/microPi.git
git clone https://github.com/Code000-211/microPi-Desktop.git
cd microPi-Desktop

pnpm --dir web install --frozen-lockfile

# Build frontend (web/ -> internal/webdist/dist) and static binary (bin/upi-daemon + bin/upi-desktop)
make desktop

# Install binary, symlink, icon, and .desktop entry into ~/.local
make install-linux

# Run full verification (gofmt, go vet, tsc --noEmit, Vitest suite, go test -race)
make check
```

<details>
<summary>Frontend hot-reload workflow</summary>

```bash
# Terminal 1: run daemon on a fixed loopback port
./bin/upi-daemon --listen 127.0.0.1:4177 --print-discovery

# Terminal 2: start Vite dev server (proxies /api and /ws to 127.0.0.1:4177)
pnpm --dir web dev
```

</details>

## Support

If microPi-Desktop is useful to you, you can support its development on [Patreon](https://www.patreon.com/c/Code000211) or [Buy Me a Coffee](https://buymeacoffee.com/code000).
