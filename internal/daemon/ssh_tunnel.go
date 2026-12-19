package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const defaultReleaseBaseURL = "https://github.com/Code000-211/microPi-Desktop/releases/latest/download"

type remoteDiscoveryPayload struct {
	Addr  string `json:"addr"`
	Token string `json:"token"`
}

// SSHEndpoint is returned to the frontend when a loopback SSH tunnel to a remote upi-daemon is active.
type SSHEndpoint struct {
	BaseURL   string `json:"baseUrl"`
	Token     string `json:"token"`
	HostLabel string `json:"hostLabel"`
}

// SSHTunnelManager bootstraps upi-daemon on an SSH host and manages the local loopback tunnel process.
type SSHTunnelManager struct {
	mu  sync.Mutex
	cmd *exec.Cmd

	// Injectable hooks for tests (nil uses production defaults).
	runSSH          func(ctx context.Context, stdin io.Reader, args ...string) ([]byte, error)
	localBinaryPath func() (string, error)
	localOS         string
	localArch       string
}

// NewSSHTunnelManager creates an idle SSHTunnelManager.
func NewSSHTunnelManager() *SSHTunnelManager {
	return &SSHTunnelManager{}
}

// Close terminates any active SSH tunnel process.
func (m *SSHTunnelManager) Close() {
	m.mu.Lock()
	cmd := m.cmd
	m.cmd = nil
	m.mu.Unlock()
	stopProcess(cmd)
}

func (m *SSHTunnelManager) execSSH(ctx context.Context, stdin io.Reader, args ...string) ([]byte, error) {
	if m.runSSH != nil {
		return m.runSSH(ctx, stdin, args...)
	}
	cmd := exec.CommandContext(ctx, "ssh", args...)
	cmd.Stdin = stdin
	return cmd.CombinedOutput()
}

func (m *SSHTunnelManager) resolveLocalBinary() (string, error) {
	if m.localBinaryPath != nil {
		return m.localBinaryPath()
	}
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("locate local upi-daemon executable: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		return resolved, nil
	}
	return exe, nil
}

func (m *SSHTunnelManager) hostPlatform() (string, string) {
	goos := m.localOS
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := m.localArch
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	return goos, goarch
}

func (m *SSHTunnelManager) runRemoteBootstrap(ctx context.Context, alias string) (remoteDiscoveryPayload, error) {
	bootCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	out, err := m.execSSH(
		bootCtx,
		nil,
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		alias,
		RemoteBootstrapScript(),
	)
	if err != nil && isMissingRemoteDaemon(err, string(out)) {
		if deployErr := m.deployRemoteDaemon(ctx, alias); deployErr != nil {
			return remoteDiscoveryPayload{}, fmt.Errorf("remote bootstrap on %s failed: %w", alias, deployErr)
		}
		retryCtx, retryCancel := context.WithTimeout(ctx, 20*time.Second)
		defer retryCancel()
		out, err = m.execSSH(
			retryCtx,
			nil,
			"-o", "BatchMode=yes",
			"-o", "ConnectTimeout=10",
			alias,
			RemoteBootstrapScript(),
		)
	}
	if err != nil {
		return remoteDiscoveryPayload{}, fmt.Errorf("remote bootstrap on %s failed: %s", alias, strings.TrimSpace(string(out)))
	}
	return parseRemoteDiscoveryOutput(string(out))
}

func (m *SSHTunnelManager) deployRemoteDaemon(ctx context.Context, alias string) error {
	probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	probeOut, err := m.execSSH(
		probeCtx,
		nil,
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		alias,
		RemotePlatformProbeScript(),
	)
	if err != nil {
		return fmt.Errorf("probe remote platform: %s", strings.TrimSpace(string(probeOut)))
	}
	remoteOS, remoteArch, err := parseRemotePlatform(string(probeOut))
	if err != nil {
		return err
	}

	localOS, localArch := m.hostPlatform()
	deployCtx, deployCancel := context.WithTimeout(ctx, 2*time.Minute)
	defer deployCancel()

	if remoteOS == localOS && remoteArch == localArch {
		binPath, err := m.resolveLocalBinary()
		if err != nil {
			return err
		}
		f, err := os.Open(binPath)
		if err != nil {
			return fmt.Errorf("open local upi-daemon binary: %w", err)
		}
		defer func() { _ = f.Close() }()

		out, err := m.execSSH(
			deployCtx,
			f,
			"-o", "BatchMode=yes",
			"-o", "ConnectTimeout=10",
			alias,
			RemoteInstallFromStdinScript(),
		)
		if err != nil {
			detail := strings.TrimSpace(string(out))
			if detail == "" {
				detail = err.Error()
			}
			return fmt.Errorf("upload upi-daemon to ~/.local/bin/upi-daemon failed: %s", detail)
		}
		return nil
	}

	script, err := RemoteDownloadScript(remoteArch)
	if err != nil {
		return err
	}
	out, err := m.execSSH(
		deployCtx,
		nil,
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		alias,
		script,
	)
	if err != nil {
		detail := strings.TrimSpace(string(out))
		if detail == "" {
			detail = err.Error()
		}
		return fmt.Errorf("install upi-daemon-linux-%s on remote host failed: %s", remoteArch, detail)
	}
	return nil
}

// Connect bootstraps upi-daemon on alias over SSH (deploying it automatically if missing)
// and opens a local loopback forward to it.
func (m *SSHTunnelManager) Connect(ctx context.Context, alias string) (SSHEndpoint, error) {
	if err := ValidateSSHAlias(alias); err != nil {
		return SSHEndpoint{}, err
	}

	remote, err := m.runRemoteBootstrap(ctx, alias)
	if err != nil {
		return SSHEndpoint{}, err
	}

	localPort, err := reserveLoopbackPort()
	if err != nil {
		return SSHEndpoint{}, err
	}
	forwardSpec := fmt.Sprintf("127.0.0.1:%d:%s", localPort, strings.TrimSpace(remote.Addr))
	tunnel := exec.Command(
		"ssh",
		"-N",
		"-o", "BatchMode=yes",
		"-o", "ExitOnForwardFailure=yes",
		"-o", "ServerAliveInterval=15",
		"-o", "ServerAliveCountMax=3",
		"-L", forwardSpec,
		alias,
	)
	if err := tunnel.Start(); err != nil {
		return SSHEndpoint{}, fmt.Errorf("failed to start ssh tunnel: %w", err)
	}

	exitCh := make(chan error, 1)
	go func() {
		exitCh <- tunnel.Wait()
	}()

	if err := waitForLoopbackPort(ctx, localPort, exitCh, 6*time.Second); err != nil {
		stopProcess(tunnel)
		return SSHEndpoint{}, err
	}

	m.mu.Lock()
	prev := m.cmd
	m.cmd = tunnel
	m.mu.Unlock()
	stopProcess(prev)

	return SSHEndpoint{
		BaseURL:   fmt.Sprintf("http://127.0.0.1:%d", localPort),
		Token:     remote.Token,
		HostLabel: "ssh: " + alias,
	}, nil
}

// ValidateSSHAlias rejects empty aliases, leading flags, and shell/control characters.
func ValidateSSHAlias(alias string) error {
	trimmed := strings.TrimSpace(alias)
	if trimmed == "" || strings.HasPrefix(trimmed, "-") {
		return errors.New("invalid SSH host alias")
	}
	for _, r := range trimmed {
		ok := (r >= 'a' && r <= 'z') ||
			(r >= 'A' && r <= 'Z') ||
			(r >= '0' && r <= '9') ||
			r == '.' || r == '_' || r == '-'
		if !ok {
			return errors.New("SSH host alias contains unsupported characters")
		}
	}
	return nil
}

// RemoteBootstrapScript returns the POSIX shell command executed over SSH to reuse or start remote upi-daemon.
func RemoteBootstrapScript() string {
	return "sh -lc '" +
		`DISC="$HOME/.micropi/app/remote-daemon.json"; ` +
		`if [ -f "$DISC" ]; then ` +
		`  PID=$(sed -n "s/.*\"pid\"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p" "$DISC" | head -n 1); ` +
		`  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then cat "$DISC"; exit 0; fi; ` +
		`fi; ` +
		`BIN=$(command -v upi-daemon || true); ` +
		`if [ -z "$BIN" ] && [ -x "$HOME/.local/bin/upi-daemon" ]; then BIN="$HOME/.local/bin/upi-daemon"; fi; ` +
		`if [ -z "$BIN" ] && [ -x "$HOME/bin/upi-daemon" ]; then BIN="$HOME/bin/upi-daemon"; fi; ` +
		`if [ -z "$BIN" ]; then echo "upi-daemon not found on remote host" >&2; exit 127; fi; ` +
		`rm -f "$DISC"; ` +
		`nohup "$BIN" --listen 127.0.0.1:0 --state-file "$DISC" >/dev/null 2>&1 </dev/null & ` +
		`i=0; while [ $i -lt 50 ]; do if [ -s "$DISC" ]; then cat "$DISC"; exit 0; fi; sleep 0.1; i=$((i+1)); done; ` +
		`echo "timed out waiting for remote upi-daemon" >&2; exit 1'`
}

// RemotePlatformProbeScript prints a banner-safe platform marker for OS and CPU architecture detection.
func RemotePlatformProbeScript() string {
	return `sh -lc 'printf "UPI_PLATFORM:%s:%s\n" "$(uname -s)" "$(uname -m)"'`
}

// RemoteInstallFromStdinScript atomically installs a streamed upi-daemon binary into ~/.local/bin/upi-daemon.
func RemoteInstallFromStdinScript() string {
	return "sh -lc '" +
		`set -eu; ` +
		`mkdir -p "$HOME/.local/bin"; ` +
		`TMP="$HOME/.local/bin/upi-daemon.tmp.$$"; ` +
		`cleanup() { rm -f "$TMP"; }; ` +
		`trap cleanup EXIT INT TERM; ` +
		`cat > "$TMP"; ` +
		`[ -s "$TMP" ] || { echo "received empty upi-daemon binary" >&2; exit 1; }; ` +
		`chmod 755 "$TMP"; ` +
		`mv -f "$TMP" "$HOME/.local/bin/upi-daemon"; ` +
		`trap - EXIT INT TERM'`
}

// RemoteDownloadScript returns a POSIX shell command that downloads and SHA256-verifies
// upi-daemon-linux-<arch> from GitHub Releases into ~/.local/bin/upi-daemon.
func RemoteDownloadScript(goarch string) (string, error) {
	if goarch != "amd64" && goarch != "arm64" {
		return "", fmt.Errorf("unsupported remote architecture %q", goarch)
	}
	binName := "upi-daemon-linux-" + goarch
	return "sh -lc '" +
		`set -eu; ` +
		`BASE="` + defaultReleaseBaseURL + `"; ` +
		`BIN_NAME="` + binName + `"; ` +
		`TMP=$(mktemp -d); ` +
		`cleanup() { rm -rf "$TMP"; }; ` +
		`trap cleanup EXIT INT TERM; ` +
		`if command -v curl >/dev/null 2>&1; then ` +
		`  dl() { curl -fsSL --retry 2 -o "$2" "$1"; }; ` +
		`elif command -v wget >/dev/null 2>&1; then ` +
		`  dl() { wget -q -O "$2" "$1"; }; ` +
		`else echo "neither curl nor wget available on remote host" >&2; exit 1; fi; ` +
		`dl "$BASE/SHA256SUMS" "$TMP/SHA256SUMS"; ` +
		`dl "$BASE/$BIN_NAME" "$TMP/upi-daemon"; ` +
		`WANT=$(awk -v n="$BIN_NAME" "\$2 == n || \$2 == \"*\" n { print \$1; exit }" "$TMP/SHA256SUMS"); ` +
		`if [ -z "$WANT" ]; then echo "SHA256SUMS missing entry for $BIN_NAME" >&2; exit 1; fi; ` +
		`if command -v sha256sum >/dev/null 2>&1; then ` +
		`  GOT=$(sha256sum "$TMP/upi-daemon" | awk "{ print \$1 }"); ` +
		`elif command -v shasum >/dev/null 2>&1; then ` +
		`  GOT=$(shasum -a 256 "$TMP/upi-daemon" | awk "{ print \$1 }"); ` +
		`else echo "neither sha256sum nor shasum available on remote host" >&2; exit 1; fi; ` +
		`if [ "$GOT" != "$WANT" ]; then echo "checksum mismatch for $BIN_NAME" >&2; exit 1; fi; ` +
		`mkdir -p "$HOME/.local/bin"; ` +
		`cp "$TMP/upi-daemon" "$HOME/.local/bin/upi-daemon.new"; ` +
		`chmod 755 "$HOME/.local/bin/upi-daemon.new"; ` +
		`mv -f "$HOME/.local/bin/upi-daemon.new" "$HOME/.local/bin/upi-daemon"'`, nil
}

func isMissingRemoteDaemon(err error, output string) bool {
	if strings.Contains(output, "upi-daemon not found on remote host") {
		return true
	}
	var exitErr *exec.ExitError
	return errors.As(err, &exitErr) && exitErr.ExitCode() == 127
}

func parseRemotePlatform(output string) (string, string, error) {
	lines := strings.Split(output, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "UPI_PLATFORM:") {
			continue
		}
		parts := strings.SplitN(strings.TrimPrefix(line, "UPI_PLATFORM:"), ":", 2)
		if len(parts) != 2 {
			continue
		}
		return normalizeRemotePlatform(parts[0], parts[1])
	}
	return "", "", errors.New("could not determine remote host OS/architecture")
}

func normalizeRemotePlatform(unameS, unameM string) (string, string, error) {
	osRaw := strings.TrimSpace(unameS)
	if osRaw != "Linux" {
		return "", "", fmt.Errorf("remote host OS %q is not supported (Linux only)", osRaw)
	}
	archRaw := strings.TrimSpace(unameM)
	switch archRaw {
	case "x86_64", "amd64":
		return "linux", "amd64", nil
	case "aarch64", "arm64":
		return "linux", "arm64", nil
	default:
		return "", "", fmt.Errorf("unsupported remote architecture %q", archRaw)
	}
}

func parseRemoteDiscoveryOutput(output string) (remoteDiscoveryPayload, error) {
	var lastErr error
	searchEnd := len(output)
	for searchEnd > 0 {
		idx := strings.LastIndexByte(output[:searchEnd], '{')
		if idx < 0 {
			break
		}
		var payload remoteDiscoveryPayload
		if err := json.NewDecoder(strings.NewReader(output[idx:])).Decode(&payload); err != nil {
			if lastErr == nil {
				lastErr = fmt.Errorf("invalid remote discovery JSON: %w", err)
			}
		} else if strings.TrimSpace(payload.Addr) != "" && strings.TrimSpace(payload.Token) != "" {
			return payload, nil
		} else if lastErr == nil {
			lastErr = errors.New("remote discovery payload missing addr or token")
		}
		searchEnd = idx
	}
	if lastErr != nil {
		return remoteDiscoveryPayload{}, lastErr
	}
	return remoteDiscoveryPayload{}, errors.New("remote upi-daemon did not return discovery JSON")
}

func reserveLoopbackPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, fmt.Errorf("reserve loopback port: %w", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port, nil
}

func waitForLoopbackPort(ctx context.Context, port int, exitCh <-chan error, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-exitCh:
			if err != nil {
				return fmt.Errorf("ssh tunnel exited early: %w", err)
			}
			return errors.New("ssh tunnel exited early")
		default:
		}
		conn, err := net.DialTimeout("tcp", addr, 150*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		time.Sleep(80 * time.Millisecond)
	}
	return errors.New("timed out waiting for SSH port forward")
}

func stopProcess(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
}

// RemoteStopDaemonScript returns a POSIX shell command that gracefully stops any running
// upi-daemon recorded in ~/.micropi/app/remote-daemon.json so the next connection boots the updated binary.
func RemoteStopDaemonScript() string {
	return `sh -c 'DISC="$HOME/.micropi/app/remote-daemon.json"; ` +
		`if [ -f "$DISC" ]; then ` +
		`  PID=$(sed -n "s/.*\"pid\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$DISC" | head -n 1); ` +
		`  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then ` +
		`    kill -TERM "$PID" 2>/dev/null || true; ` +
		`    i=0; while [ $i -lt 30 ]; do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; i=$((i+1)); done; ` +
		`  fi; ` +
		`  rm -f "$DISC"; ` +
		`fi'`
}

// UpdateRemote deploys the latest upi-daemon binary onto alias over SSH (streaming local binary
// for matching platform or downloading from GitHub Releases for cross-arch) and stops any stale
// remote daemon so the next connection starts the updated binary.
func (m *SSHTunnelManager) UpdateRemote(ctx context.Context, alias string) error {
	if err := ValidateSSHAlias(alias); err != nil {
		return err
	}
	if err := m.deployRemoteDaemon(ctx, alias); err != nil {
		return err
	}
	stopCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	_, _ = m.execSSH(
		stopCtx,
		nil,
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		alias,
		RemoteStopDaemonScript(),
	)
	m.Close()
	return nil
}

func (s *Server) handleSSHConnect(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Alias string `json:"alias"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Alias) == "" {
		writeError(w, http.StatusBadRequest, "alias is required")
		return
	}
	ep, err := s.sshTunnels.Connect(r.Context(), req.Alias)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ep)
}

func (s *Server) handleSSHDisconnect(w http.ResponseWriter, _ *http.Request) {
	s.sshTunnels.Close()
	writeJSON(w, http.StatusOK, map[string]any{"disconnected": true})
}

func (s *Server) handleSSHUpdate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Alias string `json:"alias"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Alias) == "" {
		writeError(w, http.StatusBadRequest, "alias is required")
		return
	}
	alias := strings.TrimSpace(req.Alias)
	if err := s.sshTunnels.UpdateRemote(r.Context(), alias); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "alias": alias})
}

func (s *Server) handleNotify(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Title string `json:"title"`
		Body  string `json:"body"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	title := strings.TrimSpace(req.Title)
	body := strings.TrimSpace(req.Body)
	if title == "" {
		title = "microPi"
	}
	if bin, err := exec.LookPath("notify-send"); err == nil {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = exec.CommandContext(ctx, bin, "-a", "microPi", "--", title, body).Run()
		}()
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
