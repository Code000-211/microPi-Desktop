.PHONY: daemon test vet fmt check clean

daemon:
	CGO_ENABLED=0 go build -o bin/upi-daemon ./cmd/upi-daemon

test:
	go test -count=1 -race ./...

vet:
	go vet ./...

fmt:
	@test -z "$$(gofmt -l cmd internal)" || (echo "unformatted files:"; gofmt -l cmd internal; exit 1)

check: fmt vet test

clean:
	rm -rf bin/
