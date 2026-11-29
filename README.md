# microPi-Desktop

Lightweight Linux desktop workbench for `microPi` (`upi`), built on two small binaries:

- `upi-daemon`: static Go backend (`CGO_ENABLED=0`) importing `github.com/MichaelKinsy/PiG/coding` in-process. Runs identically locally and over SSH on remote Linux/GPU machines.
- `upi-desktop`: thin Tauri 2 (WebKitGTK) Linux desktop shell (M3).

## Development

```bash
# Build frontend (web/ -> internal/webdist/dist) and static Go daemon
make all

# Run Go fmt, vet, TypeScript typecheck, and daemon race tests
make check

# Run daemon locally (creates ~/.micropi/app/daemon.json with loopback port + bearer token)
./bin/upi-daemon --listen 127.0.0.1:4177 --print-discovery

# Optional: hot-reload frontend dev server (proxies /api and /ws to 127.0.0.1:4177)
pnpm --dir web dev
```
