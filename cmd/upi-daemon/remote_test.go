package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// µPi-Desktop: guards the remote-access helpers (allowlist parsing, persistent token, connect URL).
func TestSplitHostsAndLoopbackListen(t *testing.T) {
	got := splitHosts(" a.ts.net, ,100.1.2.3 ")
	if len(got) != 2 || got[0] != "a.ts.net" || got[1] != "100.1.2.3" {
		t.Errorf("splitHosts = %v", got)
	}
	for addr, want := range map[string]bool{
		"127.0.0.1:4177": true, "localhost:4177": true, "[::1]:4177": true,
		"100.1.2.3:4177": false, "0.0.0.0:4177": false, ":4177": false,
	} {
		if isLoopbackListen(addr) != want {
			t.Errorf("isLoopbackListen(%q) != %v", addr, want)
		}
	}
}

func TestLoadOrCreateToken(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sub", "token")
	if _, err := loadOrCreateToken(path, false); err == nil {
		t.Fatal("missing file without create must fail")
	}
	tok, err := loadOrCreateToken(path, true)
	if err != nil || len(tok) != 64 {
		t.Fatalf("create: %q %v", tok, err)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", info.Mode().Perm())
	}
	again, err := loadOrCreateToken(path, true)
	if err != nil || again != tok {
		t.Errorf("token not stable: %q %v", again, err)
	}
	empty := filepath.Join(t.TempDir(), "empty")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadOrCreateToken(empty, true); err == nil {
		t.Error("empty file must fail")
	}
}

func TestBuildConnectURL(t *testing.T) {
	u, err := buildConnectURL("http://box.ts.net:4177", "abc")
	if err != nil || !strings.HasPrefix(u, "http://box.ts.net:4177/?") || !strings.Contains(u, "token=abc") {
		t.Errorf("got %q %v", u, err)
	}
	if _, err := buildConnectURL("box.ts.net:4177", "abc"); err == nil {
		t.Error("missing scheme must fail")
	}
	if _, err := buildConnectURL("http://box.ts.net", ""); err == nil {
		t.Error("missing token must fail")
	}
}
