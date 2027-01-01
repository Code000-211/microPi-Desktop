package daemon

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MichaelKinsy/PiG/coding"
)

func writeTestSessionJSONL(t *testing.T, agentDir, projectDir, fileName, id, cwd, name string, baseTime time.Time, userTexts ...string) string {
	t.Helper()
	dir := filepath.Join(agentDir, "sessions", projectDir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	path := filepath.Join(dir, fileName)
	f, err := os.Create(path)
	if err != nil {
		t.Fatalf("create %s: %v", path, err)
	}
	enc := json.NewEncoder(f)
	if err := enc.Encode(map[string]any{
		"type":      "session",
		"version":   3,
		"id":        id,
		"timestamp": baseTime.UTC().Format(time.RFC3339Nano),
		"cwd":       cwd,
	}); err != nil {
		_ = f.Close()
		t.Fatalf("encode header: %v", err)
	}
	if name != "" {
		if err := enc.Encode(map[string]any{
			"type":      "session_info",
			"id":        id + "-info",
			"parentId":  nil,
			"timestamp": baseTime.Add(time.Second).UTC().Format(time.RFC3339Nano),
			"name":      name,
		}); err != nil {
			_ = f.Close()
			t.Fatalf("encode session_info: %v", err)
		}
	}
	for i, text := range userTexts {
		ts := baseTime.Add(time.Duration(i+2) * time.Second).UTC().Format(time.RFC3339Nano)
		if err := enc.Encode(map[string]any{
			"type":      "message",
			"id":        fmt.Sprintf("%s-u%d", id, i),
			"timestamp": ts,
			"message": map[string]any{
				"role":    "user",
				"content": []map[string]any{{"type": "text", "text": text}},
			},
		}); err != nil {
			_ = f.Close()
			t.Fatalf("encode user msg: %v", err)
		}
		if err := enc.Encode(map[string]any{
			"type":      "message",
			"id":        fmt.Sprintf("%s-a%d", id, i),
			"timestamp": baseTime.Add(time.Duration(i+2)*time.Second + 500*time.Millisecond).UTC().Format(time.RFC3339Nano),
			"message": map[string]any{
				"role":    "assistant",
				"content": []map[string]any{{"type": "text", "text": "reply to " + text}},
			},
		}); err != nil {
			_ = f.Close()
			t.Fatalf("encode assistant msg: %v", err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close %s: %v", path, err)
	}
	if err := os.Chtimes(path, baseTime, baseTime); err != nil {
		t.Fatalf("chtimes %s: %v", path, err)
	}
	return path
}

func appendTestMessageJSONL(t *testing.T, path, msgID, text string, ts time.Time) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatalf("open append %s: %v", path, err)
	}
	if err := json.NewEncoder(f).Encode(map[string]any{
		"type":      "message",
		"id":        msgID,
		"timestamp": ts.UTC().Format(time.RFC3339Nano),
		"message": map[string]any{
			"role":    "user",
			"content": []map[string]any{{"type": "text", "text": text}},
		},
	}); err != nil {
		_ = f.Close()
		t.Fatalf("append encode: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close %s: %v", path, err)
	}
	if err := os.Chtimes(path, ts, ts); err != nil {
		t.Fatalf("chtimes %s: %v", path, err)
	}
}

func TestListAllCachedIncrementalPerFileCache(t *testing.T) {
	agentDir := t.TempDir()
	cwd := t.TempDir()
	base := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)

	pathA := writeTestSessionJSONL(t, agentDir, "proj-a", "a.jsonl", "id-a", cwd, "Alpha", base, "hello alpha")
	pathB := writeTestSessionJSONL(t, agentDir, "proj-a", "b.jsonl", "id-b", cwd, "Beta", base.Add(1*time.Minute), "hello beta")
	pathC := writeTestSessionJSONL(t, agentDir, "proj-b", "c.jsonl", "id-c", cwd, "Gamma", base.Add(2*time.Minute), "hello gamma")

	badPath := filepath.Join(agentDir, "sessions", "proj-b", "bad.jsonl")
	if err := os.WriteFile(badPath, []byte("not json\n"), 0o644); err != nil {
		t.Fatalf("write bad.jsonl: %v", err)
	}

	var mu sync.Mutex
	parseCounts := make(map[string]int)
	resetCounts := func() {
		mu.Lock()
		clear(parseCounts)
		mu.Unlock()
	}
	countFor := func(p string) int {
		mu.Lock()
		defer mu.Unlock()
		return parseCounts[filepath.Clean(p)]
	}
	totalCounts := func() int {
		mu.Lock()
		defer mu.Unlock()
		n := 0
		for _, c := range parseCounts {
			n += c
		}
		return n
	}

	hub := NewSessionHub(agentDir, NewSessionLocker())
	defer hub.Close()
	hub.inspectSessionFile = func(path string) (coding.SessionInfo, error) {
		mu.Lock()
		parseCounts[filepath.Clean(path)]++
		mu.Unlock()
		return coding.InspectSessionFileLite(path)
	}

	// 1. Cold scan parses all 4 files once and skips corrupt bad.jsonl.
	infos, err := hub.listAllCached()
	if err != nil {
		t.Fatalf("initial listAllCached: %v", err)
	}
	if len(infos) != 3 {
		t.Fatalf("len(infos) = %d, want 3: %+v", len(infos), infos)
	}
	if infos[0].ID != "id-c" || infos[1].ID != "id-b" || infos[2].ID != "id-a" {
		t.Fatalf("unexpected ordering: %s, %s, %s", infos[0].ID, infos[1].ID, infos[2].ID)
	}
	for _, p := range []string{pathA, pathB, pathC, badPath} {
		if got := countFor(p); got != 1 {
			t.Fatalf("initial parse count for %s = %d, want 1", filepath.Base(p), got)
		}
	}

	// 2. Unchanged repeat call hits cached slice with zero re-parses.
	resetCounts()
	infos, err = hub.listAllCached()
	if err != nil {
		t.Fatalf("repeat listAllCached: %v", err)
	}
	if len(infos) != 3 || totalCounts() != 0 {
		t.Fatalf("expected cache hit with 0 parses, got len=%d parses=%d", len(infos), totalCounts())
	}

	// 3. Modifying only B re-parses ONLY B (A, C, bad.jsonl remain cached).
	resetCounts()
	appendTestMessageJSONL(t, pathB, "id-b-u-new", "follow-up beta", base.Add(10*time.Minute))
	infos, err = hub.listAllCached()
	if err != nil {
		t.Fatalf("after append listAllCached: %v", err)
	}
	if totalCounts() != 1 || countFor(pathB) != 1 {
		t.Fatalf("expected only B to be re-parsed, got total=%d counts=%v", totalCounts(), parseCounts)
	}
	if infos[0].ID != "id-b" || infos[0].MessageCount != 3 {
		t.Fatalf("expected updated B at index 0 with 3 messages, got %+v", infos[0])
	}

	// 4. Adding D parses ONLY D.
	resetCounts()
	pathD := writeTestSessionJSONL(t, agentDir, "proj-b", "d.jsonl", "id-d", cwd, "Delta", base.Add(20*time.Minute), "hello delta")
	infos, err = hub.listAllCached()
	if err != nil {
		t.Fatalf("after add listAllCached: %v", err)
	}
	if totalCounts() != 1 || countFor(pathD) != 1 {
		t.Fatalf("expected only D to be parsed, got total=%d counts=%v", totalCounts(), parseCounts)
	}
	if len(infos) != 4 || infos[0].ID != "id-d" {
		t.Fatalf("expected 4 sessions with D first, got %+v", infos)
	}

	// 5. Deleting C re-parses 0 files and evicts C from listByPath.
	resetCounts()
	if err := os.Remove(pathC); err != nil {
		t.Fatalf("remove C: %v", err)
	}
	infos, err = hub.listAllCached()
	if err != nil {
		t.Fatalf("after delete listAllCached: %v", err)
	}
	if totalCounts() != 0 {
		t.Fatalf("expected 0 parses after delete, got %d (%v)", totalCounts(), parseCounts)
	}
	if len(infos) != 3 {
		t.Fatalf("expected 3 sessions after delete, got %d", len(infos))
	}
	for _, info := range infos {
		if info.ID == "id-c" {
			t.Fatalf("deleted session id-c still returned")
		}
	}
	hub.mu.RLock()
	_, stillCached := hub.listByPath[filepath.Clean(pathC)]
	hub.mu.RUnlock()
	if stillCached {
		t.Fatalf("deleted session %s was not evicted from listByPath", pathC)
	}

	// 6. Explicit invalidateList() forces directory re-check while preserving per-file cache entries.
	resetCounts()
	hub.invalidateList()
	infos, err = hub.listAllCached()
	if err != nil {
		t.Fatalf("after invalidateList: %v", err)
	}
	if len(infos) != 3 || totalCounts() != 0 {
		t.Fatalf("expected 0 re-parses after invalidateList, got len=%d total=%d", len(infos), totalCounts())
	}

	// 7. Close() releases cached slice and per-file map.
	hub.Close()
	hub.mu.RLock()
	cachedLen := len(hub.listCached)
	byPathLen := len(hub.listByPath)
	hub.mu.RUnlock()
	if cachedLen != 0 || byPathLen != 0 {
		t.Fatalf("expected empty cache after Close, got cached=%d byPath=%d", cachedLen, byPathLen)
	}
}

func TestListAllCachedSkipsAllMessagesText(t *testing.T) {
	agentDir := t.TempDir()
	cwd := t.TempDir()
	base := time.Date(2026, 2, 1, 9, 0, 0, 0, time.UTC)

	writeTestSessionJSONL(
		t, agentDir, "proj-lite", "lite.jsonl", "id-lite", cwd, "Lite Session", base,
		"first user prompt with searchable text",
		"second user prompt with even more text",
	)

	full, err := coding.ListAllSessions(agentDir)
	if err != nil {
		t.Fatalf("ListAllSessions: %v", err)
	}
	if len(full) != 1 || full[0].AllMessagesText == "" {
		t.Fatalf("expected ListAllSessions to populate AllMessagesText, got %+v", full)
	}

	hub := NewSessionHub(agentDir, NewSessionLocker())
	defer hub.Close()
	lite, err := hub.listAllCached()
	if err != nil {
		t.Fatalf("listAllCached: %v", err)
	}
	if len(lite) != 1 {
		t.Fatalf("len(lite) = %d, want 1", len(lite))
	}
	if lite[0].AllMessagesText != "" {
		t.Fatalf("expected AllMessagesText to be empty via Lite inspection, got len=%d (%q)", len(lite[0].AllMessagesText), lite[0].AllMessagesText)
	}
	if lite[0].ID != full[0].ID || lite[0].Name != full[0].Name || lite[0].FirstMessage != full[0].FirstMessage || lite[0].MessageCount != full[0].MessageCount {
		t.Fatalf("lite metadata mismatch:\n got: %+v\nfull: %+v", lite[0], full[0])
	}
}

func TestListAllCachedSingleflightDedup(t *testing.T) {
	agentDir := t.TempDir()
	cwd := t.TempDir()
	base := time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC)

	path1 := writeTestSessionJSONL(t, agentDir, "proj-sf", "s1.jsonl", "sf-1", cwd, "SF 1", base, "msg 1")
	path2 := writeTestSessionJSONL(t, agentDir, "proj-sf", "s2.jsonl", "sf-2", cwd, "SF 2", base.Add(time.Minute), "msg 2")
	path3 := writeTestSessionJSONL(t, agentDir, "proj-sf", "s3.jsonl", "sf-3", cwd, "SF 3", base.Add(2*time.Minute), "msg 3")

	started := make(chan struct{})
	release := make(chan struct{})
	var startOnce sync.Once
	var totalParses atomic.Int64
	var mu sync.Mutex
	perPath := make(map[string]int)

	hub := NewSessionHub(agentDir, NewSessionLocker())
	defer hub.Close()
	hub.inspectSessionFile = func(path string) (coding.SessionInfo, error) {
		totalParses.Add(1)
		mu.Lock()
		perPath[filepath.Clean(path)]++
		mu.Unlock()
		startOnce.Do(func() { close(started) })
		<-release
		return coding.InspectSessionFileLite(path)
	}

	const callers = 16
	results := make([][]coding.SessionInfo, callers)
	errs := make([]error, callers)
	var doneCount atomic.Int64
	var wg sync.WaitGroup
	wg.Add(callers)
	for i := range callers {
		go func(idx int) {
			defer wg.Done()
			results[idx], errs[idx] = hub.listAllCached()
			doneCount.Add(1)
		}(i)
	}

	<-started
	time.Sleep(25 * time.Millisecond)
	if got := doneCount.Load(); got != 0 {
		close(release)
		wg.Wait()
		t.Fatalf("expected all callers to wait for in-flight scan, got %d finished early", got)
	}

	close(release)
	wg.Wait()

	for i := range callers {
		if errs[i] != nil {
			t.Fatalf("caller %d error: %v", i, errs[i])
		}
		if len(results[i]) != 3 || results[i][0].ID != "sf-3" || results[i][1].ID != "sf-2" || results[i][2].ID != "sf-1" {
			t.Fatalf("caller %d unexpected result: %+v", i, results[i])
		}
	}
	if got := totalParses.Load(); got != 3 {
		t.Fatalf("totalParses = %d, want 3 (perPath=%v)", got, perPath)
	}
	for _, p := range []string{path1, path2, path3} {
		mu.Lock()
		c := perPath[filepath.Clean(p)]
		mu.Unlock()
		if c != 1 {
			t.Fatalf("parse count for %s = %d, want 1", filepath.Base(p), c)
		}
	}
}

func TestListAllCachedInvalidateDuringFlightDoesNotCommitStale(t *testing.T) {
	agentDir := t.TempDir()
	cwd := t.TempDir()
	base := time.Date(2026, 3, 2, 10, 0, 0, 0, time.UTC)

	writeTestSessionJSONL(t, agentDir, "proj-inv", "s1.jsonl", "inv-1", cwd, "Inv 1", base, "msg 1")

	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int64

	hub := NewSessionHub(agentDir, NewSessionLocker())
	defer hub.Close()
	hub.inspectSessionFile = func(path string) (coding.SessionInfo, error) {
		if calls.Add(1) == 1 {
			close(started)
			<-release
		}
		return coding.InspectSessionFileLite(path)
	}

	errCh := make(chan error, 1)
	go func() {
		_, err := hub.listAllCached()
		errCh <- err
	}()

	<-started
	hub.invalidateList()
	close(release)
	if err := <-errCh; err != nil {
		t.Fatalf("in-flight listAllCached error: %v", err)
	}

	hub.mu.RLock()
	valid := hub.listValid
	hub.mu.RUnlock()
	if valid {
		t.Fatalf("expected listValid=false after invalidateList during in-flight scan")
	}

	// Next call commits cleanly.
	infos, err := hub.listAllCached()
	if err != nil || len(infos) != 1 || infos[0].ID != "inv-1" {
		t.Fatalf("post-invalidation listAllCached = (%+v, %v), want 1 session inv-1", infos, err)
	}
	hub.mu.RLock()
	valid = hub.listValid
	hub.mu.RUnlock()
	if !valid {
		t.Fatalf("expected listValid=true after clean rescan")
	}
}

func TestListAllCachedMissingSessionsDir(t *testing.T) {
	agentDir := t.TempDir()
	hub := NewSessionHub(agentDir, NewSessionLocker())
	defer hub.Close()

	infos, err := hub.listAllCached()
	if err != nil {
		t.Fatalf("listAllCached(missing): %v", err)
	}
	if infos == nil || len(infos) != 0 {
		t.Fatalf("expected empty non-nil slice, got %#v", infos)
	}
}
