# microPi-Desktop

Lightweight Linux desktop workbench for `microPi` (`upi`), built on two small binaries:

- `upi-daemon`: static Go backend (`CGO_ENABLED=0`) importing `github.com/MichaelKinsy/PiG/coding` in-process. Runs identically locally and over SSH on remote Linux/GPU machines.
- `upi-desktop`: thin Tauri 2 (WebKitGTK) Linux desktop shell with local daemon lifecycle, `~/.ssh/config` auto-tunnel, and native Linux notifications.

## Development

```bash
# Build frontend (web/ -> internal/webdist/dist) and static Go daemon
make all

# Build native Linux desktop shell (bin/upi-desktop) alongside bin/upi-daemon
make desktop

# Install both binaries + icon + desktop launcher under ~/.local
make install-linux

# Run Go fmt, vet, TypeScript typecheck, daemon race tests, and Rust unit tests
make check

# Run daemon standalone (creates ~/.micropi/app/daemon.json with loopback port + bearer token)
./bin/upi-daemon --listen 127.0.0.1:4177 --print-discovery

# Optional: hot-reload frontend dev server (proxies /api and /ws to 127.0.0.1:4177)
pnpm --dir web dev
```

### Remote Linux / GPU hosts over SSH

Copy the static `bin/upi-daemon` binary to `~/.local/bin/upi-daemon` (or anywhere on `PATH`) on any host listed in `~/.ssh/config`. Selecting `ssh: <host>` inside `upi-desktop` starts the remote daemon on demand and opens a loopback SSH tunnel automatically.

### Linux prerequisites for `make desktop` (Debian/Ubuntu)

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libssl-dev libdbus-1-dev patchelf
```
