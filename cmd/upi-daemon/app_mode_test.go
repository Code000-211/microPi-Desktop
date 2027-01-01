package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestIsChromiumBinary(t *testing.T) {
	for _, p := range []string{
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/opt/brave.com/brave/brave-browser",
		"/usr/bin/vivaldi-stable",
		"/usr/bin/microsoft-edge",
	} {
		if !isChromiumBinary(p) {
			t.Fatalf("isChromiumBinary(%q) = false, want true", p)
		}
	}
	for _, p := range []string{"/usr/bin/firefox", "/usr/bin/xdg-open", "safari"} {
		if isChromiumBinary(p) {
			t.Fatalf("isChromiumBinary(%q) = true, want false", p)
		}
	}
}

func TestAppModeBuildURL(t *testing.T) {
	got := buildAppURL("127.0.0.1:4242", "abc+123=")
	if got != "http://127.0.0.1:4242/auth/bootstrap?nonce=abc%2B123%3D" {
		t.Fatalf("buildAppURL with nonce = %q", got)
	}
	if strings.Contains(got, "token=") {
		t.Fatalf("buildAppURL must not include token query parameter: %q", got)
	}
	noNonce := buildAppURL("127.0.0.1:4242", "")
	if noNonce != "http://127.0.0.1:4242/" {
		t.Fatalf("buildAppURL without nonce = %q", noNonce)
	}
}

func TestAppModeURLNeverContainsBearerToken(t *testing.T) {
	const bearerToken = "deadbeef-long-lived-daemon-bearer-token"
	const bootstrapNonce = "one-time-nonce-012345"

	appURL := buildAppURL("127.0.0.1:4242", bootstrapNonce)
	if strings.Contains(appURL, bearerToken) || strings.Contains(appURL, "token=") {
		t.Fatalf("appURL leaked bearer token: %q", appURL)
	}
	args := buildBrowserArgs(
		browserLaunch{bin: "/usr/bin/chromium", isChromium: true},
		appURL,
		"/tmp/upi-profile",
	)
	for _, arg := range args {
		if strings.Contains(arg, bearerToken) || strings.Contains(arg, "token=") {
			t.Fatalf("browser arg leaked bearer token: %q", arg)
		}
	}
	if args[0] != "--app=http://127.0.0.1:4242/auth/bootstrap?nonce="+bootstrapNonce {
		t.Fatalf("unexpected --app arg: %q", args[0])
	}
}

func TestAppModeRequestBootstrapNonce(t *testing.T) {
	const bearerToken = "tok-secret"
	const wantNonce = "nonce-xyz"

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/auth/bootstrap" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.URL.RawQuery != "" {
			t.Errorf("requestBootstrapNonce must not send query params, got %q", r.URL.RawQuery)
		}
		if r.Header.Get("Authorization") != "Bearer "+bearerToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"nonce":"` + wantNonce + `"}`))
	}))
	defer ts.Close()

	addr := strings.TrimPrefix(ts.URL, "http://")
	got, err := requestBootstrapNonce(addr, bearerToken)
	if err != nil || got != wantNonce {
		t.Fatalf("requestBootstrapNonce = (%q, %v), want (%q, nil)", got, err, wantNonce)
	}
	if _, err := requestBootstrapNonce(addr, "wrong"); err == nil {
		t.Fatalf("expected error for unauthorized token")
	}
	if got, err := requestBootstrapNonce(addr, ""); err != nil || got != "" {
		t.Fatalf("requestBootstrapNonce(empty token) = (%q, %v), want (\"\", nil)", got, err)
	}
}

func TestProbeRunningDaemon(t *testing.T) {
	dir := t.TempDir()
	missing := filepath.Join(dir, "missing.json")
	if _, ok := probeRunningDaemon(missing); ok {
		t.Fatalf("expected missing discovery file to return ok=false")
	}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer ts.Close()

	addr := strings.TrimPrefix(ts.URL, "http://")
	discPath := filepath.Join(dir, "daemon.json")
	if err := writeDiscovery(discPath, daemonDiscovery{
		PID:   1234,
		Addr:  addr,
		Token: "tok-probe",
	}); err != nil {
		t.Fatalf("writeDiscovery: %v", err)
	}

	got, ok := probeRunningDaemon(discPath)
	if !ok || got.Addr != addr || got.Token != "tok-probe" {
		t.Fatalf("probeRunningDaemon(healthy) = (%+v, %v)", got, ok)
	}

	ts.Close()
	if _, ok := probeRunningDaemon(discPath); ok {
		t.Fatalf("expected closed server to return ok=false")
	}
}

func TestBuildBrowserArgsFlatpakAndNative(t *testing.T) {
	if !isFlatpakAppID("com.google.Chrome") || isFlatpakAppID("/usr/bin/google-chrome") || isFlatpakAppID("chromium") {
		t.Fatalf("isFlatpakAppID classification mismatch")
	}
	fpArgs := buildBrowserArgs(
		browserLaunch{bin: "/usr/bin/flatpak", flatpakAppID: "com.google.Chrome", isChromium: true},
		"http://127.0.0.1:4242/auth/bootstrap?nonce=abc",
		"/tmp/upi-profile",
	)
	joined := strings.Join(fpArgs, " ")
	for _, want := range []string{
		"run --filesystem=/tmp/upi-profile com.google.Chrome",
		"--app=http://127.0.0.1:4242/auth/bootstrap?nonce=abc",
		"--user-data-dir=/tmp/upi-profile",
		"--class=microPi",
		"--name=microPi",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("flatpak args %q missing %q", joined, want)
		}
	}

	nativeArgs := buildBrowserArgs(
		browserLaunch{bin: "/usr/bin/chromium", isChromium: true},
		"http://127.0.0.1:4242/",
		"/tmp/upi-profile",
	)
	if nativeArgs[0] != "--app=http://127.0.0.1:4242/" {
		t.Fatalf("unexpected native args: %v", nativeArgs)
	}
}
