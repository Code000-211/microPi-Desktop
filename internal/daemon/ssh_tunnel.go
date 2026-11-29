package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"
)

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

// Connect bootstraps upi-daemon on alias over SSH and opens a local loopback forward to it.
func (m *SSHTunnelManager) Connect(ctx context.Context, alias string) (SSHEndpoint, error) {
	if err := ValidateSSHAlias(alias); err != nil {
		return SSHEndpoint{}, err
	}
	bootCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	bootCmd := exec.CommandContext(
		bootCtx,
		"ssh",
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		alias,
		RemoteBootstrapScript(),
	)
	out, err := bootCmd.CombinedOutput()
	if err != nil {
		return SSHEndpoint{}, fmt.Errorf("remote bootstrap on %s failed: %s", alias, strings.TrimSpace(string(out)))
	}

	remote, err := parseRemoteDiscoveryOutput(string(out))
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
		`if [ -z "$BIN" ]; then echo "upi-daemon not found on remote host" >&2; exit 127; fi; ` +
		`rm -f "$DISC"; ` +
		`nohup "$BIN" --listen 127.0.0.1:0 --state-file "$DISC" >/dev/null 2>&1 </dev/null & ` +
		`i=0; while [ $i -lt 50 ]; do if [ -s "$DISC" ]; then cat "$DISC"; exit 0; fi; sleep 0.1; i=$((i+1)); done; ` +
		`echo "timed out waiting for remote upi-daemon" >&2; exit 1'`
}

func parseRemoteDiscoveryOutput(output string) (remoteDiscoveryPayload, error) {
	lines := strings.Split(output, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var payload remoteDiscoveryPayload
		if err := json.Unmarshal([]byte(line), &payload); err != nil {
			return remoteDiscoveryPayload{}, fmt.Errorf("invalid remote discovery JSON: %w", err)
		}
		if strings.TrimSpace(payload.Addr) == "" || strings.TrimSpace(payload.Token) == "" {
			return remoteDiscoveryPayload{}, errors.New("remote discovery payload missing addr or token")
		}
		return payload, nil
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
