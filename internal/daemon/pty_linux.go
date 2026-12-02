//go:build linux

package daemon

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"sync"
	"syscall"
	"unsafe"

	"github.com/gorilla/websocket"
	"golang.org/x/sys/unix"
)

// linuxPTY owns a Linux /dev/ptmx master FD and child shell process without CGO or external PTY deps.
type linuxPTY struct {
	master *os.File
	cmd    *exec.Cmd
	mu     sync.Mutex
	closed bool
}

func startLinuxPTY(shell, cwd string, cols, rows uint16) (*linuxPTY, error) {
	if shell == "" {
		shell = os.Getenv("SHELL")
	}
	if shell == "" {
		shell = "/bin/bash"
	}
	if cols == 0 {
		cols = 80
	}
	if rows == 0 {
		rows = 24
	}

	masterFD, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("open /dev/ptmx: %w", err)
	}
	master := os.NewFile(uintptr(masterFD), "/dev/ptmx")

	// Unlock slave PTY (TIOCSPTLCK = 0) and query its device index (TIOCGPTN).
	var unlock int32
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, master.Fd(), unix.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); errno != 0 {
		_ = master.Close()
		return nil, fmt.Errorf("unlock ptmx: %w", errno)
	}
	ptsNum, err := unix.IoctlGetInt(int(master.Fd()), unix.TIOCGPTN)
	if err != nil {
		_ = master.Close()
		return nil, fmt.Errorf("query pts number: %w", err)
	}
	slavePath := fmt.Sprintf("/dev/pts/%d", ptsNum)
	slave, err := os.OpenFile(slavePath, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		_ = master.Close()
		return nil, fmt.Errorf("open %s: %w", slavePath, err)
	}

	p := &linuxPTY{master: master}
	_ = p.Resize(cols, rows)

	cmd := exec.Command(shell)
	cmd.Dir = cwd
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid:  true,
		Setctty: true,
		Ctty:    0,
	}
	if err := cmd.Start(); err != nil {
		_ = slave.Close()
		_ = master.Close()
		return nil, fmt.Errorf("start shell %s: %w", shell, err)
	}
	_ = slave.Close()
	p.cmd = cmd
	return p, nil
}

func (p *linuxPTY) Resize(cols, rows uint16) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.master == nil {
		return nil
	}
	ws := &unix.Winsize{Row: rows, Col: cols}
	return unix.IoctlSetWinsize(int(p.master.Fd()), unix.TIOCSWINSZ, ws)
}

func (p *linuxPTY) Close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	master := p.master
	cmd := p.cmd
	p.mu.Unlock()

	if cmd != nil && cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGHUP)
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	}
	if master != nil {
		_ = master.Close()
	}
}

type ptyControlMsg struct {
	Type string `json:"type"`
	Cols uint16 `json:"cols"`
	Rows uint16 `json:"rows"`
}

func (s *Server) handlePTYWS(w http.ResponseWriter, r *http.Request) {
	cwd := r.URL.Query().Get("cwd")
	if cwd == "" {
		cwd, _ = os.UserHomeDir()
	}
	cols := parseUint16Default(r.URL.Query().Get("cols"), 80)
	rows := parseUint16Default(r.URL.Query().Get("rows"), 24)
	shell := s.defaultShellPath(cwd)

	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = conn.Close() }()

	pty, err := startLinuxPTY(shell, cwd, cols, rows)
	if err != nil {
		_ = conn.WriteJSON(map[string]any{"type": "error", "message": err.Error()})
		return
	}
	defer pty.Close()

	done := make(chan struct{})
	var writeMu sync.Mutex

	// PTY stdout -> WebSocket binary frames.
	go func() {
		defer close(done)
		buf := make([]byte, 4096)
		for {
			n, readErr := pty.master.Read(buf)
			if n > 0 {
				writeMu.Lock()
				err := conn.WriteMessage(websocket.BinaryMessage, buf[:n])
				writeMu.Unlock()
				if err != nil {
					return
				}
			}
			if readErr != nil {
				writeMu.Lock()
				_ = conn.WriteJSON(map[string]any{"type": "exit"})
				_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "shell exited"))
				writeMu.Unlock()
				_ = conn.Close()
				return
			}
		}
	}()

	// WebSocket -> PTY stdin (binary/raw) or control JSON (resize).
	for {
		msgType, payload, err := conn.ReadMessage()
		if err != nil {
			break
		}
		if msgType == websocket.TextMessage {
			var ctrl ptyControlMsg
			if json.Unmarshal(payload, &ctrl) == nil && ctrl.Type == "resize" && ctrl.Cols > 0 && ctrl.Rows > 0 {
				_ = pty.Resize(ctrl.Cols, ctrl.Rows)
				continue
			}
		}
		if _, err := pty.master.Write(payload); err != nil {
			break
		}
	}
	pty.Close()
	<-done
}

func parseUint16Default(raw string, fallback uint16) uint16 {
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 || n > 65535 {
		return fallback
	}
	return uint16(n)
}
