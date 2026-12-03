package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/Code000-211/microPi-Desktop/internal/daemon"
	"github.com/Code000-211/microPi-Desktop/internal/webdist"
	"github.com/MichaelKinsy/PiG/coding"
)

type daemonDiscovery struct {
	PID       int       `json:"pid"`
	Addr      string    `json:"addr"`
	Unix      string    `json:"unix,omitempty"`
	Token     string    `json:"token"`
	StartedAt time.Time `json:"startedAt"`
}

func main() {
	defaultAppMode := filepath.Base(os.Args[0]) == "upi-desktop"
	var (
		listenAddr = flag.String("listen", "127.0.0.1:0", "Loopback address to bind (host:port)")
		unixSock   = flag.String("unix", "", "Optional Unix domain socket path instead of TCP loopback")
		agentDir   = flag.String("agent-dir", "", "Override microPi agent directory (default: ~/.micropi/agent)")
		stateFile  = flag.String("state-file", "", "Optional discovery JSON file path (0600)")
		tokenFlag  = flag.String("token", "", "Optional explicit bearer token (default: random 256-bit)")
		printJSON  = flag.Bool("print-discovery", false, "Print discovery JSON (addr + token) to stdout on startup")
		appMode    = flag.Bool("app", defaultAppMode, "Open microPi in a standalone Chromium app window and shut down on window close")
		browserBin = flag.String("browser", "", "Override browser binary for --app mode (or set UPI_BROWSER)")
	)
	flag.Parse()

	resolvedAgentDir := *agentDir
	if resolvedAgentDir == "" {
		resolvedAgentDir = coding.DefaultAgentDir()
	}
	appDataDir := filepath.Join(filepath.Dir(resolvedAgentDir), "app")
	discoveryPath := *stateFile
	if discoveryPath == "" {
		discoveryPath = filepath.Join(appDataDir, "daemon.json")
	}

	var browser browserLaunch
	if *appMode {
		var err error
		browser, err = resolveAppBrowser(*browserBin)
		if err != nil {
			log.Fatal(err)
		}
		// If a healthy local upi-daemon is already running, open a window against it instead of
		// starting a duplicate daemon (avoids Chromium single-profile handoff shutting down a new port).
		if existing, ok := probeRunningDaemon(discoveryPath); ok {
			if focusExistingAppWindow() {
				return
			}
			appURL := buildAppURL(existing.Addr, existing.Token)
			profileDir := filepath.Join(appDataDir, "browser-profile")
			if _, err := launchAppWindow(browser, appURL, profileDir); err != nil {
				log.Fatalf("launch app window: %v", err)
			}
			return
		}
	}

	token := *tokenFlag
	if token == "" {
		var buf [32]byte
		if _, err := rand.Read(buf[:]); err != nil {
			log.Fatalf("generate bearer token: %v", err)
		}
		token = hex.EncodeToString(buf[:])
	}

	webFS, err := webdist.FS()
	if err != nil {
		log.Fatalf("load embedded web assets: %v", err)
	}

	srv, err := daemon.NewServer(daemon.Options{
		AgentDir: resolvedAgentDir,
		Token:    token,
		WebFS:    webFS,
	})
	if err != nil {
		log.Fatalf("init upi-daemon: %v", err)
	}
	defer srv.Close()

	var (
		ln       net.Listener
		boundTCP string
	)
	if *unixSock != "" {
		_ = os.Remove(*unixSock)
		if err := os.MkdirAll(filepath.Dir(*unixSock), 0o700); err != nil {
			log.Fatalf("mkdir unix socket dir: %v", err)
		}
		ln, err = net.Listen("unix", *unixSock)
		if err != nil {
			log.Fatalf("listen unix %s: %v", *unixSock, err)
		}
		_ = os.Chmod(*unixSock, 0o600)
		defer func() { _ = os.Remove(*unixSock) }()
	} else {
		ln, err = net.Listen("tcp", *listenAddr)
		if err != nil {
			log.Fatalf("listen tcp %s: %v", *listenAddr, err)
		}
		boundTCP = ln.Addr().String()
	}

	disc := daemonDiscovery{
		PID:       os.Getpid(),
		Addr:      boundTCP,
		Unix:      *unixSock,
		Token:     token,
		StartedAt: time.Now().UTC(),
	}
	if err := writeDiscovery(discoveryPath, disc); err != nil {
		log.Fatalf("write discovery file %s: %v", discoveryPath, err)
	}
	defer func() { _ = os.Remove(discoveryPath) }()

	if *printJSON {
		raw, _ := json.Marshal(disc)
		fmt.Println(string(raw))
	} else if !*appMode {
		if boundTCP != "" {
			log.Printf("upi-daemon listening on http://%s (discovery: %s)", boundTCP, discoveryPath)
		} else {
			log.Printf("upi-daemon listening on unix://%s (discovery: %s)", *unixSock, discoveryPath)
		}
	}

	httpSrv := &http.Server{
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	serveErrCh := make(chan error, 1)
	go func() {
		err := httpSrv.Serve(ln)
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErrCh <- err
			return
		}
		serveErrCh <- nil
	}()

	if *appMode {
		if boundTCP == "" {
			log.Fatalf("--app mode requires a TCP --listen address")
		}
		appURL := buildAppURL(boundTCP, token)
		profileDir := filepath.Join(appDataDir, "browser-profile")
		browserCmd, err := launchAppWindow(browser, appURL, profileDir)
		if err != nil {
			log.Fatalf("launch app window: %v", err)
		}
		browserDone := make(chan error, 1)
		go func() {
			browserDone <- browserCmd.Wait()
		}()

		if browser.isChromium {
			select {
			case <-browserDone:
			case <-sigCh:
				if browserCmd.Process != nil {
					_ = browserCmd.Process.Kill()
				}
			case err := <-serveErrCh:
				if err != nil {
					log.Fatalf("serve error: %v", err)
				}
				return
			}
		} else {
			log.Printf("microPi opened via %s at %s (Ctrl+C to stop)", filepath.Base(browser.bin), appURL)
			select {
			case <-sigCh:
			case err := <-serveErrCh:
				if err != nil {
					log.Fatalf("serve error: %v", err)
				}
				return
			}
		}
	} else {
		select {
		case <-sigCh:
		case err := <-serveErrCh:
			if err != nil {
				log.Fatalf("serve error: %v", err)
			}
			return
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
	if err := <-serveErrCh; err != nil {
		log.Fatalf("serve error: %v", err)
	}
}

func writeDiscovery(path string, disc daemonDiscovery) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(disc, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
