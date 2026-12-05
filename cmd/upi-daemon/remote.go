package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// splitHosts reads a comma-separated list of hostnames (the --allow-host flag or UPI_ALLOW_HOSTS).
func splitHosts(list string) []string {
	var out []string
	for _, host := range strings.Split(list, ",") {
		if host = strings.TrimSpace(host); host != "" {
			out = append(out, host)
		}
	}
	return out
}

// isLoopbackListen reports whether a --listen address binds loopback only.
func isLoopbackListen(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// loadOrCreateToken returns the token in path, creating the file with a random 256-bit token (mode 0600) when it does not exist. A daemon
// that other desktop apps connect to needs a token that survives a restart, and a command-line --token shows in the process list.
func loadOrCreateToken(path string, create bool) (string, error) {
	raw, err := os.ReadFile(path)
	if err == nil {
		if token := strings.TrimSpace(string(raw)); token != "" {
			return token, nil
		}
		return "", fmt.Errorf("token file %s is empty", path)
	}
	if !errors.Is(err, os.ErrNotExist) || !create {
		return "", err
	}
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	token := hex.EncodeToString(buf[:])
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	if err := os.WriteFile(path, []byte(token+"\n"), 0o600); err != nil {
		return "", err
	}
	return token, nil
}

// buildConnectURL is the app URL of a remote daemon: its address with the token the frontend picks up and removes.
func buildConnectURL(remote, token string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(remote))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("--connect needs an http:// or https:// address with a host, got %q", remote)
	}
	if token == "" {
		return "", errors.New("--connect needs the daemon's token (--token, --token-file or UPI_DAEMON_TOKEN)")
	}
	u.Path = "/"
	q := u.Query()
	q.Set("token", token)
	u.RawQuery = q.Encode()
	return u.String(), nil
}
