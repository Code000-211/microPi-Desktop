# microPi-Desktop

Lightweight Linux desktop workbench for [`microPi`](https://github.com/Code000-211/microPi) (`upi`), shipped as a single static Go binary (`CGO_ENABLED=0`) with an embedded React UI and in-process `microPi` sessions — no Electron, no Tauri, and no runtime dependencies.

- **`upi-daemon`** serves the embedded frontend, authenticated REST/WebSocket API, in-process sessions, `docsearch`, Linux PTY terminals, and `~/.ssh/config` remote auto-tunnels.
- **`upi-desktop`** (symlink to `upi-daemon`, or `upi-daemon --app`) opens the UI in a standalone Chromium/Chrome/Brave/Vivaldi/Edge `--app` window using an isolated profile (`~/.micropi/app/browser-profile`) and shuts the daemon down cleanly when the window closes. If a local daemon is already running, it attaches a window to it instead of spawning a second instance.

## Installation (Linux x64 / ARM64)

Install the latest release (verifies `SHA256SUMS` and installs `upi-daemon`, `upi-desktop`, icon, and `.desktop` launcher into `~/.local`):

```sh
curl -fsSL https://github.com/Code000-211/microPi-Desktop/releases/latest/download/install.sh | sh
```

Optional environment variables for `install.sh`:

- `MICROPI_DESKTOP_VERSION` — release tag to install (e.g. `v0.1.0`; default: `latest`)
- `MICROPI_DESKTOP_PREFIX` / `PREFIX` — install prefix (defaults to `~/.local`)
- `MICROPI_DESKTOP_BIN_DIR` / `MICROPI_DESKTOP_SHARE_DIR` — override target bin/share directories

Desktop mode (`upi-desktop`) looks for `google-chrome`, `chromium`, `brave-browser`, `vivaldi`, or `microsoft-edge` on `PATH` (falling back to `xdg-open`). Set `UPI_BROWSER` or pass `--browser` to pick a specific browser binary.

## Features

### Chat & Sessions
- **Live streaming** with collapsible thinking blocks, tool execution traces, and syntax-highlighted Markdown code blocks (31 languages, line numbers, soft-wrap toggle, one-click copy, diff tinting, and clickable workspace file links).
- **Image attachments** via clipboard paste, drag-and-drop, or file picker (`PNG`, `JPEG`, `WebP`, `GIF`), rendered inline in chat turns.
- **Turn controls:** live `Steer` vs `Follow-up` message queue while an agent is running, manual context compaction (`/compact` or stats bar button), one-click retry on failed or aborted turns, in-chat search (`Ctrl+F`), and automatic WebSocket reconnect with full snapshot recovery.
- **Shared CLI state:** uses `~/.micropi/agent` directly alongside the `upi` CLI. Sessions currently held by `upi` open read-only with live `fsnotify` updates and one-click takeover once released.

### Workspaces, Sidebar & Git Worktrees
- **Project sidebar** with collapsible workspace groups, pinning, archiving, inline rename, quick-filter search, and two-step session deletion.
- **Browseable directory picker** (`/api/fs/list`) that works both locally and over SSH.
- **Git worktrees:** create isolated branches/worktrees per task, switch between repo and worktrees, merge worktrees back with automatic conflict abort and reporting, or remove them.

### Resizable Workbench Panel
- **Diff:** syntax-highlighted unified patch viewer, click any line to insert `file:line` references into the composer, per-file and bulk `Stage`/`Unstage`, discard with confirmation, commit (all changes or staged-only), `Push`, and worktree merge.
- **Files:** workspace browser, in-process `docsearch` project search, and CodeMirror 6 editor with syntax highlighting for Go, TypeScript/JavaScript, Python, Rust, C/C++, CSS, HTML, XML, JSON, YAML, SQL, and Markdown.
- **Hub:** live Subagent tree with transcript inspector and direct steer messaging, background Bash jobs, and live background compiler/linter check diagnostics with clickable `file:line` jumps.
- **Workflow:** native `/grill-me`, `/plan` (rendered Markdown plan & approval gate), `/goal`, `/teamwork`, and `/deep` reasoning controls.
- **Terminal:** embedded Linux PTY (`xterm.js`) running in the active workspace or worktree.

### Providers, Prompts & Extensions
- **Cloud & local models:** inline API-key management (`~/.micropi/agent/auth.json` plus environment variable detection) and local/custom OpenAI- or Anthropic-compatible provider auto-discovery and probing (`models.json`).
- **System prompts:** edit global and per-project `APPEND_SYSTEM.md` and `SYSTEM.md`.
- **Extensions (`pi.dev`):** search, install, update, and remove extensions, skills, prompts, and themes globally or per project with live session reload.
- **Customization:** Dark / Light / System themes, adjustable chat font size, and configurable shortcuts stored in `keybindings.json`.

## Remote Linux / GPU Hosts over SSH

Install or copy the static `upi-daemon` binary to `~/.local/bin/upi-daemon` (or anywhere on `PATH`) on any host defined in `~/.ssh/config`. Selecting `ssh: <host>` in the Host & Worktree modal starts the remote daemon on demand and establishes a loopback SSH tunnel automatically.

## Default Keyboard Shortcuts

All shortcuts can be customized in **Settings -> Remote & Tasten** (`~/.micropi/agent/keybindings.json`):

| Shortcut | Action |
|---|---|
| `Ctrl+B` | Toggle sidebar |
| `Ctrl+J` | Toggle right workbench panel |
| `Ctrl+N` | New session |
| `Ctrl+K` | Open Host, Workspaces & Worktrees modal |
| `Ctrl+,` | Open Settings |
| `Ctrl+F` | Search in active chat |
| `Ctrl+S` | Save active file in editor |
| `Esc` | Cancel dialog or abort active agent run |

## CLI Usage

```text
upi-daemon [flags]
upi-desktop [flags]   # symlink to upi-daemon; defaults to --app=true

  --app              Open standalone Chromium app window and exit on close
  --browser string   Override browser binary for --app mode (or set UPI_BROWSER)
  --listen string    Loopback address to bind (default "127.0.0.1:0")
  --unix string      Optional Unix domain socket path instead of TCP loopback
  --agent-dir string Override microPi agent directory (default ~/.micropi/agent)
  --state-file path  Optional discovery JSON path (default ~/.micropi/app/daemon.json)
  --token string     Explicit bearer token (default: random 256-bit hex)
  --print-discovery  Print discovery JSON (pid, addr, token) to stdout on startup
```

## Building from Source & Development

Requires **Go 1.27+**, **Node.js 22+**, **pnpm 10+**, and a sibling checkout of [`Code000-211/microPi`](https://github.com/Code000-211/microPi) (`PiG` branch) at `../microPi`:

```bash
git clone -b PiG https://github.com/Code000-211/microPi.git
git clone https://github.com/Code000-211/microPi-Desktop.git
cd microPi-Desktop

pnpm --dir web install --frozen-lockfile

# Build frontend (web/ -> internal/webdist/dist) and static binary (bin/upi-daemon + bin/upi-desktop)
make desktop

# Install binary, symlink, icon, and .desktop launcher into ~/.local
make install-linux

# Run full verification (gofmt, go vet, tsc --noEmit, Vitest suite, go test -race)
make check
```

For frontend hot-reload during development:

```bash
# Terminal 1: run daemon on a fixed loopback port
./bin/upi-daemon --listen 127.0.0.1:4177 --print-discovery

# Terminal 2: start Vite dev server (proxies /api and /ws to 127.0.0.1:4177)
pnpm --dir web dev
```
