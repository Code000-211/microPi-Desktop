package daemon

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	sessionCookieName         = "upi_session"
	defaultBootstrapNonceTTL  = 60 * time.Second
	maxPendingBootstrapNonces = 64
	maxSessionCookies         = 64
)

type bootstrapNonceEntry struct {
	hash      [32]byte
	expiresAt time.Time
}

// authSessionManager tracks short-lived single-use bootstrap nonces and
// opaque in-memory loopback session cookies (stored only as SHA-256 digests).
type authSessionManager struct {
	mu           sync.Mutex
	now          func() time.Time
	bootstrapTTL time.Duration
	nonces       []bootstrapNonceEntry
	sessions     [][32]byte
}

func newAuthSessionManager() *authSessionManager {
	return &authSessionManager{
		now:          time.Now,
		bootstrapTTL: defaultBootstrapNonceTTL,
	}
}

func (m *authSessionManager) nowTime() time.Time {
	if m.now != nil {
		return m.now()
	}
	return time.Now()
}

func (m *authSessionManager) ttl() time.Duration {
	if m.bootstrapTTL > 0 {
		return m.bootstrapTTL
	}
	return defaultBootstrapNonceTTL
}

func randomHexToken(numBytes int) string {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		panic("crypto/rand failed: " + err.Error())
	}
	return hex.EncodeToString(buf)
}

func (m *authSessionManager) issueNonce() string {
	nonce := randomHexToken(32)
	hash := sha256.Sum256([]byte(nonce))

	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.nowTime()
	kept := m.nonces[:0]
	for _, entry := range m.nonces {
		if now.Before(entry.expiresAt) {
			kept = append(kept, entry)
		}
	}
	if len(kept) >= maxPendingBootstrapNonces {
		kept = kept[len(kept)-maxPendingBootstrapNonces+1:]
	}
	m.nonces = append(kept, bootstrapNonceEntry{
		hash:      hash,
		expiresAt: now.Add(m.ttl()),
	})
	return nonce
}

func (m *authSessionManager) consumeNonce(raw string) bool {
	if raw == "" {
		return false
	}
	target := sha256.Sum256([]byte(raw))

	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.nowTime()
	matched := false
	kept := make([]bootstrapNonceEntry, 0, len(m.nonces))
	for _, entry := range m.nonces {
		if !now.Before(entry.expiresAt) {
			continue
		}
		if subtle.ConstantTimeCompare(entry.hash[:], target[:]) == 1 && !matched {
			matched = true
			continue
		}
		kept = append(kept, entry)
	}
	m.nonces = kept
	return matched
}

func (m *authSessionManager) issueSession() string {
	tok := randomHexToken(32)
	hash := sha256.Sum256([]byte(tok))

	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.sessions) >= maxSessionCookies {
		m.sessions = m.sessions[len(m.sessions)-maxSessionCookies+1:]
	}
	m.sessions = append(m.sessions, hash)
	return tok
}

func (m *authSessionManager) validSession(raw string) bool {
	if raw == "" {
		return false
	}
	target := sha256.Sum256([]byte(raw))

	m.mu.Lock()
	defer m.mu.Unlock()
	match := 0
	for _, h := range m.sessions {
		match |= subtle.ConstantTimeCompare(h[:], target[:])
	}
	return match == 1
}

// IssueBootstrapNonce mints a short-lived, single-use nonce that can be
// exchanged via GET /auth/bootstrap?nonce=<nonce> for an HttpOnly session cookie.
func (s *Server) IssueBootstrapNonce() string {
	return s.authSessions.issueNonce()
}

func (s *Server) handleAuthBootstrapIssue(w http.ResponseWriter, r *http.Request) {
	// Only holders of the daemon bearer token may mint new bootstrap nonces;
	// reject cookie-only callers to prevent nonce/session ring-buffer eviction.
	tok := extractToken(r)
	if tok == "" || subtle.ConstantTimeCompare([]byte(tok), []byte(s.token)) != 1 {
		writeError(w, http.StatusUnauthorized, "bearer token required")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	writeJSON(w, http.StatusOK, map[string]string{
		"nonce": s.IssueBootstrapNonce(),
	})
}

func (s *Server) handleAuthBootstrap(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Referrer-Policy", "no-referrer")

	nonce := r.URL.Query().Get("nonce")
	if !s.authSessions.consumeNonce(nonce) {
		writeError(w, http.StatusUnauthorized, "invalid or expired bootstrap nonce")
		return
	}

	sessionToken := s.authSessions.issueSession()
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    sessionToken,
		Path:     "/",
		HttpOnly: true,
		Secure:   r.TLS != nil,
		SameSite: http.SameSiteStrictMode,
	})
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (s *Server) isSameOriginForCookie(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	// Require exact host:port match against r.Host so another localhost port
	// cannot abuse SameSite=Strict loopback cookies for CSRF or CSWSH (/ws/pty).
	if r.Host != "" && strings.EqualFold(u.Host, r.Host) {
		return true
	}
	return s.allowedHosts[strings.ToLower(u.Hostname())]
}

func (s *Server) isAuthorized(r *http.Request) bool {
	if tok := extractToken(r); tok != "" && subtle.ConstantTimeCompare([]byte(tok), []byte(s.token)) == 1 {
		return true
	}
	if c, err := r.Cookie(sessionCookieName); err == nil && s.authSessions.validSession(c.Value) {
		return s.isSameOriginForCookie(r)
	}
	return false
}
