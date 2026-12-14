package daemon

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestAppRestartEndpoint(t *testing.T) {
	// Without OnRestart callback, returns 501 Not Implemented.
	srvDisabled, err := NewServer(Options{
		AgentDir:  t.TempDir(),
		StatePath: filepath.Join(t.TempDir(), "state.json"),
		Token:     "tok",
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(srvDisabled.Close)
	tsDisabled := httptest.NewServer(srvDisabled)
	t.Cleanup(tsDisabled.Close)

	resp := doReq(t, http.MethodPost, tsDisabled.URL+"/api/app/restart", "tok", nil)
	if resp.StatusCode != http.StatusNotImplemented {
		t.Fatalf("POST /api/app/restart without OnRestart = %d, want 501", resp.StatusCode)
	}

	// With OnRestart callback, returns 200 and invokes callback asynchronously.
	var restarted atomic.Bool
	done := make(chan struct{})
	srvEnabled, err := NewServer(Options{
		AgentDir:  t.TempDir(),
		StatePath: filepath.Join(t.TempDir(), "state.json"),
		Token:     "tok",
		OnRestart: func() {
			if restarted.CompareAndSwap(false, true) {
				close(done)
			}
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(srvEnabled.Close)
	tsEnabled := httptest.NewServer(srvEnabled)
	t.Cleanup(tsEnabled.Close)

	resp = doReq(t, http.MethodPost, tsEnabled.URL+"/api/app/restart", "tok", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/app/restart with OnRestart = %d, want 200", resp.StatusCode)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("OnRestart callback was not invoked")
	}
}

func TestSSHTunnelUpdateRemote(t *testing.T) {
	localBin := filepath.Join(t.TempDir(), "upi-daemon")
	if err := os.WriteFile(localBin, []byte("new-daemon-bytes"), 0o755); err != nil {
		t.Fatalf("write fake local binary: %v", err)
	}
	var sawProbe, sawInstall, sawStop bool
	mgr := &SSHTunnelManager{
		localBinaryPath: func() (string, error) { return localBin, nil },
		localOS:         "linux",
		localArch:       "amd64",
		runSSH: func(_ context.Context, stdin io.Reader, args ...string) ([]byte, error) {
			cmd := args[len(args)-1]
			switch {
			case strings.Contains(cmd, "uname -s"):
				sawProbe = true
				return []byte("UPI_PLATFORM:Linux:x86_64\n"), nil
			case strings.Contains(cmd, "upi-daemon.tmp"):
				sawInstall = true
				if stdin == nil {
					t.Error("expected local binary on stdin")
				}
				return nil, nil
			case strings.Contains(cmd, "daemon.json") && strings.Contains(cmd, "kill -TERM"):
				sawStop = true
				return nil, nil
			default:
				t.Errorf("unexpected ssh command: %s", cmd)
				return nil, nil
			}
		},
	}

	if err := mgr.UpdateRemote(context.Background(), "devbox"); err != nil {
		t.Fatalf("UpdateRemote: %v", err)
	}
	if !sawProbe || !sawInstall || !sawStop {
		t.Fatalf("expected probe=%v install=%v stop=%v to all be true", sawProbe, sawInstall, sawStop)
	}
}
