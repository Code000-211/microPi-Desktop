package daemon

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// DesktopVersion is stamped at release build time via -ldflags
// ("-X github.com/Code000-211/microPi-Desktop/internal/daemon.DesktopVersion=vX.Y.Z").
var DesktopVersion = "dev"

const (
	defaultDesktopReleasesAPIBase = "https://api.github.com/repos/Code000-211/microPi-Desktop"
	appUpdateCacheTTL             = 15 * time.Minute
	maxAppUpdateBinaryBytes       = 200 << 20 // 200 MiB
)

// AppUpdateStatus describes the current desktop binary version and whether a newer GitHub release is available.
type AppUpdateStatus struct {
	CurrentVersion   string `json:"currentVersion"`
	LatestVersion    string `json:"latestVersion,omitempty"`
	UpdateAvailable  bool   `json:"updateAvailable"`
	CanUpdate        bool   `json:"canUpdate"`
	CanRestart       bool   `json:"canRestart"`
	Reason           string `json:"reason,omitempty"`
	ReleaseURL       string `json:"releaseUrl,omitempty"`
	Notes            string `json:"notes,omitempty"`
	AssetName        string `json:"assetName,omitempty"`
	InstalledVersion string `json:"installedVersion,omitempty"`
	RestartRequired  bool   `json:"restartRequired"`
	CheckedAt        string `json:"checkedAt"`
}

// AppUpdateApplyResult is returned after a successful in-place binary replacement.
type AppUpdateApplyResult struct {
	OK               bool   `json:"ok"`
	PreviousVersion  string `json:"previousVersion"`
	InstalledVersion string `json:"installedVersion"`
	ExePath          string `json:"exePath"`
	RestartRequired  bool   `json:"restartRequired"`
}

// SelfUpdateOptions configures standalone CLI self-update checks and applies.
type SelfUpdateOptions struct {
	APIBase string
	ExePath string
}

type githubDesktopRelease struct {
	TagName    string                      `json:"tag_name"`
	HTMLURL    string                      `json:"html_url"`
	Body       string                      `json:"body"`
	Draft      bool                        `json:"draft"`
	Prerelease bool                        `json:"prerelease"`
	Assets     []githubDesktopReleaseAsset `json:"assets"`
}

type githubDesktopReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

type appUpdateCache struct {
	fetchedAt time.Time
	release   *githubDesktopRelease
}

func (s *Server) desktopReleasesBase() string {
	if strings.TrimSpace(s.updateAPIBase) != "" {
		return strings.TrimRight(strings.TrimSpace(s.updateAPIBase), "/")
	}
	return defaultDesktopReleasesAPIBase
}

func (s *Server) resolveUpdateExecutable() (string, error) {
	exe := strings.TrimSpace(s.updateExePath)
	if exe == "" {
		var err error
		exe, err = os.Executable()
		if err != nil {
			return "", fmt.Errorf("locate upi-daemon executable: %w", err)
		}
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	abs, err := filepath.Abs(exe)
	if err != nil {
		return "", err
	}
	return abs, nil
}

func checkExeWritable(exePath string) (bool, string) {
	if runtime.GOOS != "linux" {
		return false, fmt.Sprintf("in-place self-update is only supported on Linux (running %s)", runtime.GOOS)
	}
	if exePath == "" {
		return false, "could not resolve executable path"
	}
	dir := filepath.Dir(exePath)
	tmp, err := os.CreateTemp(dir, ".upi-daemon-writecheck-*")
	if err != nil {
		return false, fmt.Sprintf("install directory %s is not writable (%v)", dir, err)
	}
	name := tmp.Name()
	_ = tmp.Close()
	_ = os.Remove(name)
	return true, ""
}

func (s *Server) validateDesktopUpdateURL(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("invalid update URL %q", raw)
	}
	if u.Scheme == "https" {
		return u, nil
	}
	// Allow loopback HTTP only when an explicit test API base is configured.
	if u.Scheme == "http" && strings.TrimSpace(s.updateAPIBase) != "" {
		host := u.Hostname()
		if host == "localhost" {
			return u, nil
		}
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			return u, nil
		}
	}
	return nil, fmt.Errorf("update URL %q must use https", raw)
}

func (s *Server) fetchLatestDesktopRelease(ctx context.Context, force bool) (*githubDesktopRelease, error) {
	s.updateCacheMu.Lock()
	if !force && s.updateCache != nil && time.Since(s.updateCache.fetchedAt) < appUpdateCacheTTL {
		cached := s.updateCache.release
		s.updateCacheMu.Unlock()
		return cached, nil
	}
	s.updateCacheMu.Unlock()

	endpoint := s.desktopReleasesBase() + "/releases/latest"
	if _, err := s.validateDesktopUpdateURL(endpoint); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "microPi-Desktop/"+DesktopVersion)

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch latest release: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("release check returned %s", resp.Status)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, (2<<20)+1))
	if err != nil {
		return nil, err
	}
	var rel githubDesktopRelease
	if err := json.Unmarshal(data, &rel); err != nil {
		return nil, fmt.Errorf("parse release response: %w", err)
	}
	if rel.Draft || strings.TrimSpace(rel.TagName) == "" {
		return nil, errors.New("no published microPi-Desktop release found")
	}

	s.updateCacheMu.Lock()
	s.updateCache = &appUpdateCache{fetchedAt: time.Now(), release: &rel}
	s.updateCacheMu.Unlock()
	return &rel, nil
}

func selectDesktopAssets(assets []githubDesktopReleaseAsset, goos, goarch string) (binAsset, sumsAsset githubDesktopReleaseAsset, err error) {
	wantBin := fmt.Sprintf("upi-daemon-%s-%s", goos, goarch)
	for _, a := range assets {
		switch a.Name {
		case wantBin:
			if a.BrowserDownloadURL != "" {
				binAsset = a
			}
		case "SHA256SUMS":
			if a.BrowserDownloadURL != "" {
				sumsAsset = a
			}
		}
	}
	if binAsset.BrowserDownloadURL == "" {
		return githubDesktopReleaseAsset{}, githubDesktopReleaseAsset{}, fmt.Errorf("release has no binary asset %s", wantBin)
	}
	if sumsAsset.BrowserDownloadURL == "" {
		return githubDesktopReleaseAsset{}, githubDesktopReleaseAsset{}, errors.New("release is missing SHA256SUMS")
	}
	return binAsset, sumsAsset, nil
}

func parseDesktopSHA256SUMS(body string) map[string]string {
	out := make(map[string]string)
	sc := bufio.NewScanner(strings.NewReader(body))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		name := strings.TrimPrefix(strings.TrimPrefix(fields[1], "*"), "./")
		out[name] = strings.ToLower(fields[0])
	}
	return out
}

// isNewerDesktopVersion reports whether latest is strictly newer than current.
// Non-semver current versions (e.g. "dev") return false so dev builds don't nag automatically.
func isNewerDesktopVersion(latest, current string) bool {
	lMaj, lMin, lPat, lPre, lOK := parseSimpleSemver(latest)
	cMaj, cMin, cPat, cPre, cOK := parseSimpleSemver(current)
	if !lOK || !cOK {
		return false
	}
	if lMaj != cMaj {
		return lMaj > cMaj
	}
	if lMin != cMin {
		return lMin > cMin
	}
	if lPat != cPat {
		return lPat > cPat
	}
	if cPre != "" && lPre == "" {
		return true
	}
	if cPre == "" && lPre != "" {
		return false
	}
	return lPre > cPre
}

func parseSimpleSemver(raw string) (major, minor, patch int, prerelease string, ok bool) {
	s := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	if s == "" {
		return 0, 0, 0, "", false
	}
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		prerelease = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return 0, 0, 0, "", false
	}
	var err error
	if major, err = strconv.Atoi(parts[0]); err != nil || major < 0 {
		return 0, 0, 0, "", false
	}
	if minor, err = strconv.Atoi(parts[1]); err != nil || minor < 0 {
		return 0, 0, 0, "", false
	}
	if patch, err = strconv.Atoi(parts[2]); err != nil || patch < 0 {
		return 0, 0, 0, "", false
	}
	return major, minor, patch, prerelease, true
}

func newStandaloneUpdateServer(opts SelfUpdateOptions) *Server {
	return &Server{
		updateAPIBase: opts.APIBase,
		updateExePath: opts.ExePath,
		httpClient:    &http.Client{Timeout: 15 * time.Second},
	}
}

// CheckSelfUpdate checks GitHub Releases for a newer upi-daemon binary without starting the HTTP server.
func CheckSelfUpdate(ctx context.Context, opts SelfUpdateOptions) (AppUpdateStatus, error) {
	s := newStandaloneUpdateServer(opts)
	return s.checkAppUpdateStatus(ctx, true)
}

// ApplySelfUpdate downloads, verifies SHA256SUMS, and atomically replaces the upi-daemon binary.
func ApplySelfUpdate(ctx context.Context, opts SelfUpdateOptions) (AppUpdateApplyResult, error) {
	s := newStandaloneUpdateServer(opts)
	res, _, err := s.applyAppUpdate(ctx)
	return res, err
}

func (s *Server) checkAppUpdateStatus(ctx context.Context, force bool) (AppUpdateStatus, error) {
	exePath, exeErr := s.resolveUpdateExecutable()
	canUpdate, reason := false, ""
	if exeErr != nil {
		reason = exeErr.Error()
	} else {
		canUpdate, reason = checkExeWritable(exePath)
	}

	s.updateCacheMu.Lock()
	pendingRestart := s.pendingRestartVersion
	s.updateCacheMu.Unlock()

	rel, err := s.fetchLatestDesktopRelease(ctx, force)
	if err != nil {
		return AppUpdateStatus{}, err
	}

	asset, _, assetErr := selectDesktopAssets(rel.Assets, runtime.GOOS, runtime.GOARCH)
	if assetErr != nil && canUpdate {
		canUpdate = false
		reason = assetErr.Error()
	}

	effectiveCurrent := DesktopVersion
	if pendingRestart != "" {
		effectiveCurrent = pendingRestart
	}
	available := isNewerDesktopVersion(rel.TagName, effectiveCurrent)

	return AppUpdateStatus{
		CurrentVersion:   DesktopVersion,
		LatestVersion:    rel.TagName,
		UpdateAvailable:  available,
		CanUpdate:        canUpdate,
		CanRestart:       s.onRestart != nil,
		Reason:           reason,
		ReleaseURL:       rel.HTMLURL,
		Notes:            strings.TrimSpace(rel.Body),
		AssetName:        asset.Name,
		InstalledVersion: pendingRestart,
		RestartRequired:  pendingRestart != "",
		CheckedAt:        time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func (s *Server) applyAppUpdate(ctx context.Context) (AppUpdateApplyResult, int, error) {
	s.updateMu.Lock()
	defer s.updateMu.Unlock()

	exePath, err := s.resolveUpdateExecutable()
	if err != nil {
		return AppUpdateApplyResult{}, http.StatusBadRequest, err
	}
	if ok, reason := checkExeWritable(exePath); !ok {
		return AppUpdateApplyResult{}, http.StatusForbidden, errors.New(reason)
	}

	rel, err := s.fetchLatestDesktopRelease(ctx, true)
	if err != nil {
		return AppUpdateApplyResult{}, http.StatusBadGateway, err
	}
	binAsset, sumsAsset, err := selectDesktopAssets(rel.Assets, runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return AppUpdateApplyResult{}, http.StatusBadGateway, err
	}

	// Fetch and parse SHA256SUMS first.
	sumsText, err := s.downloadText(ctx, sumsAsset.BrowserDownloadURL, 1<<20)
	if err != nil {
		return AppUpdateApplyResult{}, http.StatusBadGateway, fmt.Errorf("download SHA256SUMS: %w", err)
	}
	sums := parseDesktopSHA256SUMS(sumsText)
	wantSHA := sums[binAsset.Name]
	if len(wantSHA) != sha256.Size*2 {
		return AppUpdateApplyResult{}, http.StatusBadGateway, fmt.Errorf("SHA256SUMS has no valid entry for %s", binAsset.Name)
	}
	if _, err := hex.DecodeString(wantSHA); err != nil {
		return AppUpdateApplyResult{}, http.StatusBadGateway, fmt.Errorf("SHA256SUMS has invalid hex digest for %s", binAsset.Name)
	}

	// Stream binary to a temp file in the executable's directory so rename is atomic.
	tmpPath, gotSHA, err := s.downloadVerifiedBinary(ctx, binAsset.BrowserDownloadURL, filepath.Dir(exePath))
	if err != nil {
		return AppUpdateApplyResult{}, http.StatusBadGateway, err
	}
	removeTmp := true
	defer func() {
		if removeTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if !strings.EqualFold(gotSHA, wantSHA) {
		return AppUpdateApplyResult{}, http.StatusBadGateway, fmt.Errorf("checksum mismatch for %s (expected %s, got %s)", binAsset.Name, wantSHA, gotSHA)
	}

	if err := os.Rename(tmpPath, exePath); err != nil {
		return AppUpdateApplyResult{}, http.StatusInternalServerError, fmt.Errorf("replace %s: %w", exePath, err)
	}
	removeTmp = false

	s.updateCacheMu.Lock()
	s.pendingRestartVersion = rel.TagName
	s.updateCache = nil
	s.updateCacheMu.Unlock()

	return AppUpdateApplyResult{
		OK:               true,
		PreviousVersion:  DesktopVersion,
		InstalledVersion: rel.TagName,
		ExePath:          exePath,
		RestartRequired:  true,
	}, http.StatusOK, nil
}

func (s *Server) handleAppUpdateGet(w http.ResponseWriter, r *http.Request) {
	force := r.URL.Query().Get("force") == "1" || strings.EqualFold(r.URL.Query().Get("force"), "true")
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	status, err := s.checkAppUpdateStatus(ctx, force)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleAppUpdatePost(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()

	res, code, err := s.applyAppUpdate(ctx)
	if err != nil {
		writeError(w, code, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleAppRestartPost(w http.ResponseWriter, _ *http.Request) {
	if s.onRestart == nil {
		writeError(w, http.StatusNotImplemented, "in-place daemon restart is not enabled in this mode; restart upi-daemon manually")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "restarting": true})
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	onRestart := s.onRestart
	go func() {
		time.Sleep(150 * time.Millisecond)
		onRestart()
	}()
}

func (s *Server) downloadText(ctx context.Context, rawURL string, limit int64) (string, error) {
	if _, err := s.validateDesktopUpdateURL(rawURL); err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "microPi-Desktop/"+DesktopVersion)
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %s", resp.Status)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return "", err
	}
	if int64(len(data)) > limit {
		return "", fmt.Errorf("response exceeds %d bytes", limit)
	}
	return string(data), nil
}

func (s *Server) downloadVerifiedBinary(ctx context.Context, rawURL, dir string) (string, string, error) {
	if _, err := s.validateDesktopUpdateURL(rawURL); err != nil {
		return "", "", err
	}
	tmp, err := os.CreateTemp(dir, ".upi-daemon-update-*")
	if err != nil {
		return "", "", fmt.Errorf("create temp file in %s: %w", dir, err)
	}
	tmpPath := tmp.Name()
	removeTmp := true
	defer func() {
		if tmp != nil {
			_ = tmp.Close()
		}
		if removeTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	downloadClient := &http.Client{Timeout: 3 * time.Minute}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("User-Agent", "microPi-Desktop/"+DesktopVersion)
	resp, err := downloadClient.Do(req)
	if err != nil {
		return "", "", fmt.Errorf("download binary: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", "", fmt.Errorf("download binary: HTTP %s", resp.Status)
	}
	if resp.ContentLength > maxAppUpdateBinaryBytes {
		return "", "", fmt.Errorf("binary exceeds %d-byte limit", maxAppUpdateBinaryBytes)
	}

	h := sha256.New()
	written, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(resp.Body, maxAppUpdateBinaryBytes+1))
	if err != nil {
		return "", "", fmt.Errorf("read binary: %w", err)
	}
	if written > maxAppUpdateBinaryBytes {
		return "", "", fmt.Errorf("binary exceeds %d-byte limit", maxAppUpdateBinaryBytes)
	}
	if resp.ContentLength >= 0 && written != resp.ContentLength {
		return "", "", fmt.Errorf("binary truncated: got %d of %d bytes", written, resp.ContentLength)
	}
	if err := tmp.Chmod(0o755); err != nil {
		return "", "", err
	}
	if err := tmp.Sync(); err != nil {
		return "", "", err
	}
	if err := tmp.Close(); err != nil {
		return "", "", err
	}
	tmp = nil
	removeTmp = false
	return tmpPath, hex.EncodeToString(h.Sum(nil)), nil
}
