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

var flatpakChromiumCandidates = []string{
	"com.google.Chrome",
	"org.chromium.Chromium",
	"com.brave.Browser",
	"com.vivaldi.Vivaldi",
	"com.microsoft.Edge",
	"io.github.ungoogled_software.ungoogled_chromium",
}

type browserLaunch struct {
	bin          string
	flatpakAppID string
	isChromium   bool
}

func resolveAppBrowser(explicit string) (browserLaunch, error) {
	choice := strings.TrimSpace(explicit)
	if choice == "" {
		choice = strings.TrimSpace(os.Getenv("UPI_BROWSER"))
	}
	if choice != "" {
		if isFlatpakAppID(choice) {
			if fp, err := exec.LookPath("flatpak"); err == nil {
				return browserLaunch{bin: fp, flatpakAppID: choice, isChromium: isChromiumBinary(choice)}, nil
			}
		}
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
	if fp, err := exec.LookPath("flatpak"); err == nil {
		for _, appID := range flatpakChromiumCandidates {
			if exec.Command(fp, "info", appID).Run() == nil {
				return browserLaunch{bin: fp, flatpakAppID: appID, isChromium: true}, nil
			}
		}
	}
	if bin, err := exec.LookPath("xdg-open"); err == nil {
		return browserLaunch{bin: bin, isChromium: false}, nil
	}
	return browserLaunch{}, errors.New("no browser found (install chromium, google-chrome, brave, or set UPI_BROWSER)")
}

func isFlatpakAppID(s string) bool {
	return !strings.Contains(s, "/") && strings.Count(s, ".") >= 2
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

func buildAppURL(boundTCP, bootstrapNonce string) string {
	u := url.URL{
		Scheme: "http",
		Host:   boundTCP,
		Path:   "/",
	}
	if bootstrapNonce != "" {
		u.Path = "/auth/bootstrap"
		q := u.Query()
		q.Set("nonce", bootstrapNonce)
		u.RawQuery = q.Encode()
	}
	return u.String()
}

// requestBootstrapNonce exchanges the daemon bearer token (in the Authorization header,
// never in the URL or CLI args) for a short-lived, single-use bootstrap nonce.
func requestBootstrapNonce(addr, token string) (string, error) {
	addr = strings.TrimSpace(addr)
	if addr == "" || token == "" {
		return "", nil
	}
	req, err := http.NewRequest(http.MethodPost, "http://"+addr+"/api/auth/bootstrap", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("bootstrap nonce request returned HTTP %d", resp.StatusCode)
	}
	var payload struct {
		Nonce string `json:"nonce"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return "", err
	}
	if payload.Nonce == "" {
		return "", errors.New("bootstrap nonce response was empty")
	}
	return payload.Nonce, nil
}

func buildBrowserArgs(browser browserLaunch, appURL, profileDir string) []string {
	if !browser.isChromium {
		if browser.flatpakAppID != "" {
			return []string{"run", browser.flatpakAppID, appURL}
		}
		return []string{appURL}
	}
	chromiumArgs := []string{
		"--app=" + appURL,
		"--user-data-dir=" + profileDir,
		"--class=microPi",
		"--name=microPi",
		"--window-size=1280,820",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-features=Translate",
	}
	if browser.flatpakAppID != "" {
		// Grant Flatpak Chromium access to the isolated profile directory so it does not
		// silently fall back to the default browser profile and drop --class=microPi.
		return append([]string{"run", "--filesystem=" + profileDir, browser.flatpakAppID}, chromiumArgs...)
	}
	return chromiumArgs
}

func launchAppWindow(browser browserLaunch, appURL, profileDir string) (*exec.Cmd, error) {
	if browser.isChromium {
		if err := os.MkdirAll(profileDir, 0o700); err != nil {
			return nil, err
		}
	}
	args := buildBrowserArgs(browser, appURL, profileDir)
	cmd := exec.Command(browser.bin, args...)
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return cmd, nil
}

// focusExistingAppWindow attempts to raise an already-open microPi window on X11/XWayland
// desktops so clicking the dock icon focuses the running window instead of opening a duplicate.
func focusExistingAppWindow() bool {
	if wmctrl, err := exec.LookPath("wmctrl"); err == nil {
		if exec.Command(wmctrl, "-x", "-a", "microPi").Run() == nil {
			return true
		}
	}
	if xdotool, err := exec.LookPath("xdotool"); err == nil {
		out, err := exec.Command(xdotool, "search", "--classname", "microPi").Output()
		if err == nil {
			if wid := strings.Fields(string(out)); len(wid) > 0 {
				if exec.Command(xdotool, "windowactivate", wid[0]).Run() == nil {
					return true
				}
			}
		}
	}
	return false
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
