package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

var chromiumCandidates = []string{
	"google-chrome",
	"google-chrome-stable",
	"chromium",
	"chromium-browser",
	"brave-browser",
	"brave",
	"vivaldi",
	"vivaldi-stable",
	"microsoft-edge",
	"microsoft-edge-stable",
}

type browserLaunch struct {
	bin        string
	isChromium bool
}

func resolveAppBrowser(explicit string) (browserLaunch, error) {
	choice := strings.TrimSpace(explicit)
	if choice == "" {
		choice = strings.TrimSpace(os.Getenv("UPI_BROWSER"))
	}
	if choice != "" {
		bin, err := exec.LookPath(choice)
		if err != nil {
			return browserLaunch{}, fmt.Errorf("configured browser %q not found: %w", choice, err)
		}
		return browserLaunch{bin: bin, isChromium: isChromiumBinary(bin)}, nil
	}
	for _, name := range chromiumCandidates {
		if bin, err := exec.LookPath(name); err == nil {
			return browserLaunch{bin: bin, isChromium: true}, nil
		}
	}
	if bin, err := exec.LookPath("xdg-open"); err == nil {
		return browserLaunch{bin: bin, isChromium: false}, nil
	}
	return browserLaunch{}, errors.New("no browser found (install chromium, google-chrome, brave, or set UPI_BROWSER)")
}

func isChromiumBinary(path string) bool {
	base := strings.ToLower(filepath.Base(path))
	for _, token := range []string{"chrome", "chromium", "brave", "vivaldi", "edge"} {
		if strings.Contains(base, token) {
			return true
		}
	}
	return false
}

func buildAppURL(boundTCP, token string) string {
	u := url.URL{
		Scheme: "http",
		Host:   boundTCP,
		Path:   "/",
	}
	if token != "" {
		q := u.Query()
		q.Set("token", token)
		u.RawQuery = q.Encode()
	}
	return u.String()
}

func launchAppWindow(browser browserLaunch, appURL, profileDir string) (*exec.Cmd, error) {
	if !browser.isChromium {
		cmd := exec.Command(browser.bin, appURL)
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		return cmd, nil
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return nil, err
	}
	args := []string{
		"--app=" + appURL,
		"--user-data-dir=" + profileDir,
		"--class=microPi",
		"--window-size=1280,820",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-features=Translate",
	}
	cmd := exec.Command(browser.bin, args...)
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return cmd, nil
}

// probeRunningDaemon checks whether discoveryPath already points to a healthy local upi-daemon.
func probeRunningDaemon(discoveryPath string) (daemonDiscovery, bool) {
	raw, err := os.ReadFile(discoveryPath)
	if err != nil {
		return daemonDiscovery{}, false
	}
	var disc daemonDiscovery
	if err := json.Unmarshal(raw, &disc); err != nil || strings.TrimSpace(disc.Addr) == "" {
		return daemonDiscovery{}, false
	}
	client := &http.Client{Timeout: 350 * time.Millisecond}
	resp, err := client.Get("http://" + strings.TrimSpace(disc.Addr) + "/api/health")
	if err != nil {
		return daemonDiscovery{}, false
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return daemonDiscovery{}, false
	}
	return disc, true
}
