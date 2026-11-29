.PHONY: all web web-typecheck daemon test vet fmt check clean

all: web daemon

web:
	pnpm --dir web build

web-typecheck:
	pnpm --dir web typecheck

daemon:
	CGO_ENABLED=0 go build -o bin/upi-daemon ./cmd/upi-daemon

test:
	go test -count=1 -race ./...

vet:
	go vet ./...

fmt:
	@test -z "$$(gofmt -l cmd internal)" || (echo "unformatted files:"; gofmt -l cmd internal; exit 1)

check: fmt vet web-typecheck test

clean:
	rm -rf bin/
