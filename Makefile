.PHONY: all web web-typecheck web-test daemon desktop install-linux test vet fmt check clean

all: desktop

web:
	pnpm --dir web build

web-typecheck:
	pnpm --dir web typecheck

web-test:
	pnpm --dir web test

daemon:
	CGO_ENABLED=0 go build -o bin/upi-daemon ./cmd/upi-daemon

desktop: web daemon
	ln -sf upi-daemon bin/upi-desktop

install-linux: desktop
	install -Dm755 bin/upi-daemon "$$HOME/.local/bin/upi-daemon"
	ln -sf upi-daemon "$$HOME/.local/bin/upi-desktop"
	install -Dm644 desktop/icon.png "$$HOME/.local/share/icons/hicolor/256x256/apps/micropi-desktop.png"
	install -Dm644 desktop/micropi-desktop.desktop "$$HOME/.local/share/applications/micropi-desktop.desktop"

test:
	go test -count=1 -race ./...

vet:
	go vet ./...

fmt:
	@test -z "$$(gofmt -l cmd internal)" || (echo "unformatted files:"; gofmt -l cmd internal; exit 1)

check: fmt vet web-typecheck web-test test

clean:
	rm -rf bin/
