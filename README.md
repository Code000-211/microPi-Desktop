# microPi-Desktop

Lightweight Linux desktop workbench for `microPi` (`upi`), built as a single static Go binary (`CGO_ENABLED=0`) importing `github.com/MichaelKinsy/PiG/coding` in-process:

- `upi-daemon`: serves the embedded React frontend, REST/WebSocket API, in-process sessions, `docsearch`, Linux PTY, and `~/.ssh/config` remote auto-tunnels.
- `upi-desktop` (symlink to `upi-daemon`, or `upi-daemon --app`): launches the embedded UI in a standalone Chromium/Chrome/Brave `--app` desktop window (isolated profile under `~/.micropi/app/browser-profile`, native Blink GPU speed, zero bundled browser bloat) and shuts the daemon down cleanly when the window closes. Set `UPI_BROWSER` to pick a specific browser binary.

## Development

```bash
# Build frontend (web/ -> internal/webdist/dist) and static Go binary (bin/upi-daemon + bin/upi-desktop)
make desktop

# Install upi-daemon, upi-desktop symlink, icon, and desktop launcher under ~/.local
make install-linux

# Run Go fmt, vet, TypeScript typecheck, and daemon race tests
make check

# Run daemon standalone (writes ~/.micropi/app/daemon.json with loopback port + bearer token)
./bin/upi-daemon --listen 127.0.0.1:4177 --print-discovery

# Optional: hot-reload frontend dev server (proxies /api and /ws to 127.0.0.1:4177)
pnpm --dir web dev
```

### Remote Linux / GPU hosts over SSH

Copy the static `bin/upi-daemon` binary to `~/.local/bin/upi-daemon` (or anywhere on `PATH`) on any host listed in `~/.ssh/config`. Selecting `ssh: <host>` inside `upi-desktop` starts the remote daemon on demand and opens a loopback SSH tunnel automatically.
