# microPi-Desktop

Lightweight Linux desktop workbench for `microPi` (`upi`), built on two small binaries:

- `upi-daemon`: static Go backend (`CGO_ENABLED=0`) importing `github.com/MichaelKinsy/PiG/coding` in-process. Runs identically locally and over SSH on remote Linux/GPU machines.
- `upi-desktop`: thin Tauri 2 (WebKitGTK) Linux desktop shell (M3).

## Development

```bash
# Build static Go daemon
make daemon

# Run daemon unit & race tests
make test

# Run daemon locally (creates ~/.micropi/app/daemon.json with loopback port + bearer token)
./bin/upi-daemon
```
