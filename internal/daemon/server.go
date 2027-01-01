package daemon

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/MichaelKinsy/PiG/coding"
	"github.com/gorilla/websocket"
)

// Options configures a upi-daemon HTTP/WebSocket Server.
type Options struct {
	AgentDir    string
	StatePath   string
	Token       string
	SSHConfig   string
	NPMRegistry string
	WebFS       fs.FS
	// AllowedHosts are extra hostnames (Tailscale names, IPs) the daemon answers to besides loopback, for a daemon other desktop apps connect
	// to. Empty keeps the loopback-only behaviour.
	AllowedHosts []string
	// UpdateAPIBase overrides the GitHub Releases API base URL for app self-update (tests).
	UpdateAPIBase string
	// UpdateExePath overrides the executable path replaced by app self-update (tests).
	UpdateExePath string
	// OnRestart is invoked asynchronously when POST /api/app/restart is called.
	OnRestart func()
}

// Server serves the microPi-Desktop REST + WebSocket API and embedded web frontend.
type Server struct {
	agentDir              string
	token                 string
	sshConfig             string
	npmRegistry           string
	updateAPIBase         string
	updateExePath         string
	onRestart             func()
	state                 *StateStore
	locker                *SessionLocker
	hub                   *SessionHub
	sshTunnels            *SSHTunnelManager
	oauthFlows            *oauthFlowManager
	authSessions          *authSessionManager
	settingsMu            sync.Mutex
	updateMu              sync.Mutex
	updateCacheMu         sync.Mutex
	updateCache           *appUpdateCache
	pendingRestartVersion string
	httpClient            *http.Client
	upgrader              websocket.Upgrader
	mux                   *http.ServeMux
	handler               http.Handler
	providersMu           sync.Mutex
	localPresets          []localServerPreset
	// allowedHosts is Options.AllowedHosts, lower case.
	allowedHosts map[string]bool
}

// NewServer initializes state, advisory locking, the session hub, and routes.
func NewServer(opts Options) (*Server, error) {
	agentDir := opts.AgentDir
	if agentDir == "" {
		agentDir = coding.DefaultAgentDir()
	}
	statePath := opts.StatePath
	if statePath == "" {
		statePath = filepath.Join(filepath.Dir(agentDir), "app", "state.json")
	}
	store, err := NewStateStore(statePath)
	if err != nil {
		return nil, err
	}
	locker := NewSessionLocker()
	s := &Server{
		agentDir:      agentDir,
		token:         opts.Token,
		sshConfig:     opts.SSHConfig,
		npmRegistry:   opts.NPMRegistry,
		updateAPIBase: opts.UpdateAPIBase,
		updateExePath: opts.UpdateExePath,
		onRestart:     opts.OnRestart,
		state:         store,
		locker:        locker,
		hub:           NewSessionHub(agentDir, locker),
		sshTunnels:    NewSSHTunnelManager(),
		authSessions:  newAuthSessionManager(),
		httpClient:    &http.Client{Timeout: 15 * time.Second},
		mux:           http.NewServeMux(),
		allowedHosts:  map[string]bool{},
	}
	s.oauthFlows = newOAuthFlowManager(s.authFilePath)
	for _, host := range opts.AllowedHosts {
		if host = strings.ToLower(strings.TrimSpace(host)); host != "" {
			s.allowedHosts[host] = true
		}
	}
	s.upgrader = websocket.Upgrader{CheckOrigin: s.isAllowedOrigin}
	s.registerRoutes(opts.WebFS)
	s.handler = s.withHost(s.withCORS(s.withAuth(s.mux)))
	return s, nil
}

// ServeHTTP dispatches HTTP and WebSocket requests through CORS and Bearer-token auth.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

// Close cleanly shuts down all open sessions, SSH tunnels, and advisory session locks.
func (s *Server) Close() {
	if s.oauthFlows != nil {
		s.oauthFlows.Close()
	}
	if s.sshTunnels != nil {
		s.sshTunnels.Close()
	}
	if s.hub != nil {
		s.hub.Close()
	}
	if s.locker != nil {
		s.locker.Close()
	}
}

func (s *Server) registerRoutes(webFS fs.FS) {
	// Health, auth bootstrap, runtime info, app self-update, notifications & SSH remote tunnel
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /auth/bootstrap", s.handleAuthBootstrap)
	s.mux.HandleFunc("POST /api/auth/bootstrap", s.handleAuthBootstrapIssue)
	s.mux.HandleFunc("GET /api/info", s.handleInfo)
	s.mux.HandleFunc("GET /api/app/update", s.handleAppUpdateGet)
	s.mux.HandleFunc("POST /api/app/update", s.handleAppUpdatePost)
	s.mux.HandleFunc("POST /api/app/restart", s.handleAppRestartPost)
	s.mux.HandleFunc("POST /api/notify", s.handleNotify)
	s.mux.HandleFunc("GET /api/ssh/hosts", s.handleSSHHosts)
	s.mux.HandleFunc("POST /api/ssh/connect", s.handleSSHConnect)
	s.mux.HandleFunc("POST /api/ssh/disconnect", s.handleSSHDisconnect)
	s.mux.HandleFunc("POST /api/ssh/update", s.handleSSHUpdate)

	// Filesystem browser (folder picker, works over SSH tunnel)
	s.mux.HandleFunc("GET /api/fs/list", s.handleFSList)

	// Workspaces, worktrees, files, diff, docsearch
	s.mux.HandleFunc("GET /api/workspaces", s.handleWorkspacesList)
	s.mux.HandleFunc("POST /api/workspaces", s.handleWorkspacesAdd)
	s.mux.HandleFunc("PATCH /api/workspaces/{id}", s.handleWorkspacesPatch)
	s.mux.HandleFunc("DELETE /api/workspaces/{id}", s.handleWorkspacesDelete)
	s.mux.HandleFunc("POST /api/workspaces/{id}/worktrees", s.handleWorktreeCreate)
	s.mux.HandleFunc("DELETE /api/workspaces/{id}/worktrees", s.handleWorktreeRemove)
	s.mux.HandleFunc("GET /api/workspaces/{id}/tree", s.handleWorkspaceTree)
	s.mux.HandleFunc("GET /api/workspaces/{id}/files", s.handleWorkspaceFilesList)
	s.mux.HandleFunc("GET /api/workspaces/{id}/file", s.handleWorkspaceFileGet)
	s.mux.HandleFunc("PUT /api/workspaces/{id}/file", s.handleWorkspaceFilePut)
	s.mux.HandleFunc("GET /api/workspaces/{id}/diff", s.handleWorkspaceDiff)
	s.mux.HandleFunc("GET /api/workspaces/{id}/git/log", s.handleWorkspaceGitLog)
	s.mux.HandleFunc("GET /api/workspaces/{id}/git/branches", s.handleWorkspaceGitBranches)
	s.mux.HandleFunc("POST /api/workspaces/{id}/git/checkout", s.handleWorkspaceGitCheckout)
	s.mux.HandleFunc("POST /api/workspaces/{id}/git/stage", s.handleWorkspaceGitStage)
	s.mux.HandleFunc("POST /api/workspaces/{id}/git/unstage", s.handleWorkspaceGitUnstage)
	s.mux.HandleFunc("POST /api/workspaces/{id}/git/discard", s.handleWorkspaceGitDiscard)
	s.mux.HandleFunc("POST /api/workspaces/{id}/git/commit", s.handleWorkspaceGitCommit)
	s.mux.HandleFunc("POST /api/workspaces/{id}/git/merge", s.handleWorkspaceGitMerge)
	s.mux.HandleFunc("POST /api/workspaces/{id}/git/push", s.handleWorkspaceGitPush)
	s.mux.HandleFunc("GET /api/workspaces/{id}/search", s.handleWorkspaceSearch)

	// Persistent memory (opt-in, human-curated review & ingestion)
	s.mux.HandleFunc("GET /api/memory/settings", s.handleMemorySettingsGet)
	s.mux.HandleFunc("PATCH /api/memory/settings", s.handleMemorySettingsPatch)
	s.mux.HandleFunc("GET /api/workspaces/{id}/memory", s.handleWorkspaceMemoryGet)
	s.mux.HandleFunc("POST /api/workspaces/{id}/memory/{memId}/approve", s.handleWorkspaceMemoryApprove)
	s.mux.HandleFunc("POST /api/workspaces/{id}/memory/{memId}/confirm", s.handleWorkspaceMemoryConfirm)
	s.mux.HandleFunc("POST /api/workspaces/{id}/memory/{memId}/edit", s.handleWorkspaceMemoryEdit)
	s.mux.HandleFunc("POST /api/workspaces/{id}/memory/{memId}/reject", s.handleWorkspaceMemoryReject)
	s.mux.HandleFunc("POST /api/workspaces/{id}/memory/{memId}/retract", s.handleWorkspaceMemoryRetract)
	s.mux.HandleFunc("DELETE /api/workspaces/{id}/memory/{memId}", s.handleWorkspaceMemoryDelete)
	s.mux.HandleFunc("DELETE /api/workspaces/{id}/memory/tombstones/{tombId}", s.handleWorkspaceMemoryUnblock)
	s.mux.HandleFunc("POST /api/workspaces/{id}/memory/rebuild", s.handleWorkspaceMemoryRebuild)
	s.mux.HandleFunc("POST /api/workspaces/{id}/memory/ingest", s.handleWorkspaceMemoryIngest)

	// Sessions & live WebSocket stream
	s.mux.HandleFunc("GET /api/sessions", s.handleSessionsList)
	s.mux.HandleFunc("POST /api/sessions", s.handleSessionsCreate)
	s.mux.HandleFunc("GET /api/sessions/{id}", s.handleSessionGet)
	s.mux.HandleFunc("DELETE /api/sessions/{id}", s.handleSessionDelete)
	s.mux.HandleFunc("PATCH /api/sessions/{id}/meta", s.handleSessionMetaPatch)
	s.mux.HandleFunc("POST /api/sessions/{id}/takeover", s.handleSessionTakeover)
	s.mux.HandleFunc("POST /api/sessions/{id}/fork", s.handleSessionFork)
	s.mux.HandleFunc("POST /api/sessions/{id}/prompt", s.handleSessionPrompt)
	s.mux.HandleFunc("POST /api/sessions/{id}/steer", s.handleSessionSteer)
	s.mux.HandleFunc("POST /api/sessions/{id}/followup", s.handleSessionFollowUp)
	s.mux.HandleFunc("POST /api/sessions/{id}/abort", s.handleSessionAbort)
	s.mux.HandleFunc("POST /api/sessions/{id}/retry", s.handleSessionRetry)
	s.mux.HandleFunc("POST /api/sessions/{id}/compact", s.handleSessionCompact)
	s.mux.HandleFunc("POST /api/sessions/{id}/model", s.handleSessionModel)
	s.mux.HandleFunc("POST /api/sessions/{id}/thinking", s.handleSessionThinking)
	s.mux.HandleFunc("POST /api/sessions/{id}/rename", s.handleSessionRename)
	s.mux.HandleFunc("GET /api/sessions/{id}/jobs", s.handleSessionJobs)
	s.mux.HandleFunc("POST /api/sessions/{id}/jobs/{jobId}/kill", s.handleSessionJobKill)
	s.mux.HandleFunc("POST /api/sessions/{id}/jobs/{jobId}/message", s.handleSessionJobMessage)
	s.mux.HandleFunc("GET /api/sessions/{id}/jobs/{jobId}/transcript", s.handleSessionJobTranscript)
	s.mux.HandleFunc("GET /api/sessions/{id}/checks", s.handleSessionChecks)
	s.mux.HandleFunc("POST /api/sessions/{id}/checks", s.handleSessionChecksSet)
	s.mux.HandleFunc("POST /api/sessions/{id}/auto-approve", s.handleSessionAutoApprove)
	s.mux.HandleFunc("GET /api/sessions/{id}/commands", s.handleSessionCommands)
	s.mux.HandleFunc("GET /api/sessions/{id}/workflow", s.handleSessionWorkflowGet)
	s.mux.HandleFunc("POST /api/sessions/{id}/workflow/action", s.handleSessionWorkflowAction)
	s.mux.HandleFunc("GET /ws/sessions/{id}", s.handleSessionWS)

	// Settings, prompts, auth status, models, custom/local providers, keybindings
	s.mux.HandleFunc("GET /api/settings", s.handleSettingsGet)
	s.mux.HandleFunc("PATCH /api/settings", s.handleSettingsPatch)
	s.mux.HandleFunc("GET /api/prompts", s.handlePromptsGet)
	s.mux.HandleFunc("PUT /api/prompts", s.handlePromptsPut)
	s.mux.HandleFunc("GET /api/auth/providers", s.handleAuthProvidersGet)
	s.mux.HandleFunc("PUT /api/auth/providers/{provider}", s.handleAuthProviderPut)
	s.mux.HandleFunc("DELETE /api/auth/providers/{provider}", s.handleAuthProviderDelete)
	s.mux.HandleFunc("POST /api/auth/oauth/start", s.handleOAuthStart)
	s.mux.HandleFunc("GET /api/auth/oauth/{id}", s.handleOAuthGet)
	s.mux.HandleFunc("POST /api/auth/oauth/{id}/respond", s.handleOAuthRespond)
	s.mux.HandleFunc("DELETE /api/auth/oauth/{id}", s.handleOAuthCancel)
	s.mux.HandleFunc("GET /api/models", s.handleModelsGet)
	s.mux.HandleFunc("GET /api/providers/custom", s.handleCustomProvidersList)
	s.mux.HandleFunc("PUT /api/providers/custom/{id}", s.handleCustomProviderPut)
	s.mux.HandleFunc("DELETE /api/providers/custom/{id}", s.handleCustomProviderDelete)
	s.mux.HandleFunc("POST /api/providers/probe", s.handleProviderProbe)
	s.mux.HandleFunc("GET /api/providers/discover", s.handleProvidersDiscover)
	s.mux.HandleFunc("GET /api/keybindings", s.handleKeybindingsGet)
	s.mux.HandleFunc("PUT /api/keybindings", s.handleKeybindingsPut)

	// Pi package manager + pi.dev catalog
	s.mux.HandleFunc("GET /api/packages/search", s.handlePackagesSearch)
	s.mux.HandleFunc("GET /api/packages/installed", s.handlePackagesInstalled)
	s.mux.HandleFunc("POST /api/packages/install", s.handlePackagesInstall)
	s.mux.HandleFunc("POST /api/packages/remove", s.handlePackagesRemove)
	s.mux.HandleFunc("POST /api/packages/update", s.handlePackagesUpdate)
	s.mux.HandleFunc("POST /api/packages/check-updates", s.handlePackagesCheckUpdates)

	// Interactive PTY WebSocket
	s.mux.HandleFunc("GET /ws/pty", s.handlePTYWS)

	// Embedded static web frontend (SPA fallback)
	if webFS != nil {
		fileServer := http.FileServer(http.FS(webFS))
		s.mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.URL.Path, "/api/") || strings.HasPrefix(r.URL.Path, "/ws/") {
				writeError(w, http.StatusNotFound, "not found")
				return
			}
			clean := strings.TrimPrefix(filepath.Clean(r.URL.Path), "/")
			if clean == "" || clean == "." {
				clean = "index.html"
			}
			if _, err := fs.Stat(webFS, clean); err != nil {
				r.URL.Path = "/"
			}
			fileServer.ServeHTTP(w, r)
		})
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleInfo(w http.ResponseWriter, _ *http.Request) {
	host, _ := os.Hostname()
	writeJSON(w, http.StatusOK, map[string]any{
		"hostname":       host,
		"agentDir":       s.agentDir,
		"desktopVersion": DesktopVersion,
		"microPiVersion": coding.MicroPiVersion,
		"pigVersion":     coding.Version,
	})
}

func (s *Server) handleSSHHosts(w http.ResponseWriter, _ *http.Request) {
	hosts, err := ParseSSHConfig(s.sshConfig)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"hosts": hosts})
}

func (s *Server) withAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.token == "" {
			next.ServeHTTP(w, r)
			return
		}
		// Static frontend assets and health probe can load before token injection.
		if !strings.HasPrefix(r.URL.Path, "/api/") && !strings.HasPrefix(r.URL.Path, "/ws/") {
			next.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == "/api/health" {
			next.ServeHTTP(w, r)
			return
		}
		if !s.isAuthorized(r) {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// withHost rejects a request whose Host is neither loopback nor an allowed host, once allowed hosts are configured.
//
// µPi-Desktop: a daemon that other desktop apps reach over a network must not answer to a name an attacker points at it (DNS rebinding), so
// the Host header is checked against the allowed hosts. Without any, the loopback-only behaviour stays as it was.
func (s *Server) withHost(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(s.allowedHosts) > 0 && !s.hostAllowed(r.Host) {
			writeError(w, http.StatusForbidden, "host not allowed")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// hostAllowed reports whether a Host header names loopback or one of the allowed hosts.
func (s *Server) hostAllowed(hostport string) bool {
	u, err := url.Parse("http://" + hostport)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return isLoopbackHostname(host) || s.allowedHosts[host]
}

func (s *Server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && s.isAllowedOriginHeader(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func extractToken(r *http.Request) string {
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	}
	if strings.HasPrefix(r.URL.Path, "/ws/") {
		return r.URL.Query().Get("token")
	}
	return ""
}

func (s *Server) isAllowedOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	return origin == "" || s.isAllowedOriginHeader(origin)
}

// isAllowedOriginHeader is the loopback check widened by the allowed hosts.
func (s *Server) isAllowedOriginHeader(origin string) bool {
	if isAllowedOriginHeader(origin) {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	return s.allowedHosts[strings.ToLower(u.Hostname())]
}

func isLoopbackHostname(host string) bool {
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func isAllowedOriginHeader(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	return isLoopbackHostname(u.Hostname())
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func writeErrorCode(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]string{"error": msg, "code": code})
}
