package daemon

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// µPi-Desktop: guards remote access. With --allow-host the daemon must accept its own names but still reject foreign Host
// headers (DNS rebinding) and foreign origins.
func TestAllowedHostsHostAndOrigin(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	s := &Server{allowedHosts: map[string]bool{"box.tail1234.ts.net": true}}
	h := s.withHost(ok)

	for host, want := range map[string]int{
		"box.tail1234.ts.net:4177": http.StatusOK,
		"127.0.0.1:4177":           http.StatusOK,
		"localhost:4177":           http.StatusOK,
		"evil.example:4177":        http.StatusForbidden,
	} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("host %q: got %d, want %d", host, rec.Code, want)
		}
	}

	if !s.isAllowedOriginHeader("http://box.tail1234.ts.net:4177") || !s.isAllowedOriginHeader("http://localhost:4177") {
		t.Error("allowed origins rejected")
	}
	if s.isAllowedOriginHeader("http://evil.example") {
		t.Error("foreign origin accepted")
	}
}

// Without --allow-host the behavior is unchanged: no Host check, loopback-only origins.
func TestNoAllowedHostsKeepsOldBehavior(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	s := &Server{}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Host = "anything.example"
	rec := httptest.NewRecorder()
	s.withHost(ok).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("got %d", rec.Code)
	}
	if s.isAllowedOriginHeader("http://box.tail1234.ts.net") {
		t.Error("non-loopback origin accepted without allowlist")
	}
}
