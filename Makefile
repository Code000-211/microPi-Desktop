.PHONY: all web web-typecheck daemon desktop desktop-dev desktop-test install-linux test vet fmt check clean

all: web daemon

web:
	pnpm --dir web build

web-typecheck:
	pnpm --dir web typecheck

daemon:
	CGO_ENABLED=0 go build -o bin/upi-daemon ./cmd/upi-daemon

desktop: web daemon
	cargo build --manifest-path desktop/src-tauri/Cargo.toml --release
	mkdir -p bin && cp desktop/src-tauri/target/release/upi-desktop bin/upi-desktop

desktop-dev: daemon
	cargo run --manifest-path desktop/src-tauri/Cargo.toml --no-default-features

desktop-test:
	cargo test --manifest-path desktop/src-tauri/Cargo.toml

install-linux: desktop
	install -Dm755 bin/upi-daemon "$$HOME/.local/bin/upi-daemon"
	install -Dm755 bin/upi-desktop "$$HOME/.local/bin/upi-desktop"
	install -Dm644 desktop/src-tauri/icons/icon.png "$$HOME/.local/share/icons/hicolor/256x256/apps/micropi-desktop.png"
	install -Dm644 desktop/micropi-desktop.desktop "$$HOME/.local/share/applications/micropi-desktop.desktop"

test:
	go test -count=1 -race ./...

vet:
	go vet ./...

fmt:
	@test -z "$$(gofmt -l cmd internal)" || (echo "unformatted files:"; gofmt -l cmd internal; exit 1)

check: fmt vet web-typecheck test desktop-test

clean:
	rm -rf bin/
