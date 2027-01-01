package daemon

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func newAuthTestServer(t *testing.T, token string) (*Server, *httptest.Server) {
	t.Helper()
	srv, err := NewServer(Options{
		AgentDir: t.TempDir(),
		Token:    token,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(srv.Close)
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	return srv, ts
}

func noRedirectClient() *http.Client {
	return &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func TestBootstrapNonceSingleUseAndCookie(t *testing.T) {
	const bearerToken = "super-secret-daemon-bearer-token"
	srv, ts := newAuthTestServer(t, bearerToken)
	client := noRedirectClient()

	nonce := srv.IssueBootstrapNonce()
	if nonce == "" {
		t.Fatal("IssueBootstrapNonce returned empty nonce")
	}

	resp, err := client.Get(ts.URL + "/auth/bootstrap?nonce=" + url.QueryEscape(nonce))
	if err != nil {
		t.Fatalf("GET /auth/bootstrap: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusSeeOther {
		t.Fatalf("first bootstrap status = %d, want %d", resp.StatusCode, http.StatusSeeOther)
	}
	if loc := resp.Header.Get("Location"); loc != "/" {
		t.Fatalf("Location = %q, want %q", loc, "/")
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	if rp := resp.Header.Get("Referrer-Policy"); rp != "no-referrer" {
		t.Fatalf("Referrer-Policy = %q, want no-referrer", rp)
	}

	var sessionCookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == sessionCookieName {
			sessionCookie = c
			break
		}
	}
	if sessionCookie == nil {
		t.Fatalf("missing %s cookie in response", sessionCookieName)
	}
	if !sessionCookie.HttpOnly {
		t.Fatalf("session cookie must be HttpOnly")
	}
	if sessionCookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("session cookie SameSite = %v, want SameSiteStrictMode", sessionCookie.SameSite)
	}
	if sessionCookie.Path != "/" {
		t.Fatalf("session cookie Path = %q, want %q", sessionCookie.Path, "/")
	}
	if sessionCookie.Value == "" || sessionCookie.Value == bearerToken {
		t.Fatalf("session cookie value must be a non-empty opaque token distinct from bearer token")
	}

	// Second use of the same nonce must fail and must not issue a cookie.
	resp2, err := client.Get(ts.URL + "/auth/bootstrap?nonce=" + url.QueryEscape(nonce))
	if err != nil {
		t.Fatalf("second GET /auth/bootstrap: %v", err)
	}
	defer func() { _ = resp2.Body.Close() }()
	if resp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed bootstrap status = %d, want %d", resp2.StatusCode, http.StatusUnauthorized)
	}
	if len(resp2.Cookies()) != 0 {
		t.Fatalf("replayed bootstrap must not set cookies, got %v", resp2.Cookies())
	}

	// Missing and unknown nonces must fail.
	for _, q := range []string{"", "?nonce=not-a-real-nonce"} {
		r, err := client.Get(ts.URL + "/auth/bootstrap" + q)
		if err != nil {
			t.Fatalf("GET /auth/bootstrap%s: %v", q, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("GET /auth/bootstrap%s status = %d, want %d", q, r.StatusCode, http.StatusUnauthorized)
		}
	}
}

func TestBootstrapNonceExpired(t *testing.T) {
	srv, ts := newAuthTestServer(t, "bearer-expiry-test")
	client := noRedirectClient()

	var mu sync.Mutex
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	srv.authSessions.now = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}

	nonce := srv.IssueBootstrapNonce()

	mu.Lock()
	now = now.Add(defaultBootstrapNonceTTL)
	mu.Unlock()

	resp, err := client.Get(ts.URL + "/auth/bootstrap?nonce=" + url.QueryEscape(nonce))
	if err != nil {
		t.Fatalf("GET expired /auth/bootstrap: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired bootstrap status = %d, want %d", resp.StatusCode, http.StatusUnauthorized)
	}
	if len(resp.Cookies()) != 0 {
		t.Fatalf("expired bootstrap must not set cookies, got %v", resp.Cookies())
	}
}

func TestBootstrapNonceConcurrentSingleUse(t *testing.T) {
	srv, ts := newAuthTestServer(t, "bearer-race-test")
	client := noRedirectClient()
	nonce := srv.IssueBootstrapNonce()

	const workers = 16
	var (
		wg          sync.WaitGroup
		okCount     atomic.Int32
		rejectCount atomic.Int32
	)
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			resp, err := client.Get(ts.URL + "/auth/bootstrap?nonce=" + url.QueryEscape(nonce))
			if err != nil {
				t.Errorf("concurrent bootstrap request failed: %v", err)
				return
			}
			_ = resp.Body.Close()
			switch resp.StatusCode {
			case http.StatusSeeOther:
				okCount.Add(1)
			case http.StatusUnauthorized:
				rejectCount.Add(1)
			default:
				t.Errorf("unexpected concurrent bootstrap status: %d", resp.StatusCode)
			}
		}()
	}
	close(start)
	wg.Wait()

	if got := okCount.Load(); got != 1 {
		t.Fatalf("concurrent bootstrap 303 count = %d, want 1", got)
	}
	if got := rejectCount.Load(); got != workers-1 {
		t.Fatalf("concurrent bootstrap 401 count = %d, want %d", got, workers-1)
	}
}

func TestAuthCookieHTTPAndWebSocket(t *testing.T) {
	const bearerToken = "bearer-auth-compat-token"
	_, ts := newAuthTestServer(t, bearerToken)
	client := noRedirectClient()

	// POST /api/auth/bootstrap must require auth.
	unauthReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/auth/bootstrap", nil)
	unauthResp, err := client.Do(unauthReq)
	if err != nil {
		t.Fatalf("unauth POST /api/auth/bootstrap: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth POST /api/auth/bootstrap = %d, want 401", unauthResp.StatusCode)
	}

	// Mint nonce via authenticated POST /api/auth/bootstrap.
	issueReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/auth/bootstrap", nil)
	issueReq.Header.Set("Authorization", "Bearer "+bearerToken)
	issueResp, err := client.Do(issueReq)
	if err != nil {
		t.Fatalf("auth POST /api/auth/bootstrap: %v", err)
	}
	var issued struct {
		Nonce string `json:"nonce"`
	}
	if err := json.NewDecoder(issueResp.Body).Decode(&issued); err != nil {
		_ = issueResp.Body.Close()
		t.Fatalf("decode nonce response: %v", err)
	}
	_ = issueResp.Body.Close()
	if issueResp.StatusCode != http.StatusOK || issued.Nonce == "" {
		t.Fatalf("POST /api/auth/bootstrap = %d, nonce=%q", issueResp.StatusCode, issued.Nonce)
	}

	// Exchange nonce for HttpOnly cookie.
	bootResp, err := client.Get(ts.URL + "/auth/bootstrap?nonce=" + url.QueryEscape(issued.Nonce))
	if err != nil {
		t.Fatalf("GET /auth/bootstrap: %v", err)
	}
	_ = bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusSeeOther || len(bootResp.Cookies()) == 0 {
		t.Fatalf("bootstrap exchange failed: status=%d cookies=%v", bootResp.StatusCode, bootResp.Cookies())
	}
	cookie := bootResp.Cookies()[0]

	// HTTP API checks.
	checkInfo := func(name string, reqMod func(*http.Request), wantStatus int) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/info", nil)
		if reqMod != nil {
			reqMod(req)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != wantStatus {
			t.Fatalf("%s status = %d, want %d", name, resp.StatusCode, wantStatus)
		}
	}

	checkInfo("no auth", nil, http.StatusUnauthorized)
	checkInfo("invalid cookie", func(r *http.Request) {
		r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "bogus"})
	}, http.StatusUnauthorized)
	checkInfo("valid cookie", func(r *http.Request) {
		r.AddCookie(cookie)
	}, http.StatusOK)
	checkInfo("valid bearer header", func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+bearerToken)
	}, http.StatusOK)
	checkInfo("valid cookie with stale bearer header", func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer stale-old-token")
		r.AddCookie(cookie)
	}, http.StatusOK)

	// WebSocket auth checks (session WS endpoint returns 404 after passing auth for unknown ID, 401 when unauthenticated).
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")
	dialCheck := func(name, target string, hdr http.Header, wantStatus int) {
		t.Helper()
		conn, resp, err := websocket.DefaultDialer.Dial(target, hdr)
		if conn != nil {
			_ = conn.Close()
		}
		if resp == nil {
			t.Fatalf("%s: expected HTTP response, err=%v", name, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != wantStatus {
			t.Fatalf("%s status = %d, want %d", name, resp.StatusCode, wantStatus)
		}
	}

	dialCheck("ws no auth", wsBase+"/ws/sessions/missing", nil, http.StatusUnauthorized)
	dialCheck("ws invalid cookie", wsBase+"/ws/sessions/missing", http.Header{
		"Cookie": []string{sessionCookieName + "=bogus"},
	}, http.StatusUnauthorized)
	dialCheck("ws valid cookie", wsBase+"/ws/sessions/missing", http.Header{
		"Cookie": []string{cookie.Name + "=" + cookie.Value},
	}, http.StatusNotFound)
	dialCheck("ws valid query token", wsBase+"/ws/sessions/missing?token="+bearerToken, nil, http.StatusNotFound)
	dialCheck("ws valid bearer header", wsBase+"/ws/sessions/missing", http.Header{
		"Authorization": []string{"Bearer " + bearerToken},
	}, http.StatusNotFound)

	// Also verify a full WebSocket upgrade succeeds with the HttpOnly cookie on /ws/pty.
	ptyHdr := http.Header{"Cookie": []string{cookie.Name + "=" + cookie.Value}}
	conn, resp, err := websocket.DefaultDialer.Dial(wsBase+"/ws/pty?cwd="+url.QueryEscape(t.TempDir()), ptyHdr)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("ws /ws/pty upgrade with cookie failed: %v", err)
	}
	_ = conn.Close()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("ws /ws/pty status = %d, want %d", resp.StatusCode, http.StatusSwitchingProtocols)
	}
}
