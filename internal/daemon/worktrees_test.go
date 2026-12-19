package daemon

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func initTestGitRepo(t *testing.T, withCommit bool) string {
	t.Helper()
	dir := t.TempDir()
	runTestGit(t, dir, "init", "-b", "main")
	runTestGit(t, dir, "config", "user.name", "Test User")
	runTestGit(t, dir, "config", "user.email", "test@example.com")
	if withCommit {
		if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("hello\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "bin.dat"), []byte{0x00, 0x01, 0x02, 0xff, 0xfe}, 0o644); err != nil {
			t.Fatal(err)
		}
		runTestGit(t, dir, "add", "README.md", "bin.dat")
		runTestGit(t, dir, "commit", "-m", "initial")
	}
	return dir
}

func runTestGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func TestCanonicalPathAndPathsEqual(t *testing.T) {
	base := t.TempDir()
	realDir := filepath.Join(base, "real-repo")
	if err := os.MkdirAll(filepath.Join(realDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	linkDir := filepath.Join(base, "link-repo")
	if err := os.Symlink(realDir, linkDir); err != nil {
		t.Fatal(err)
	}

	if got := canonicalPath("   "); got != "" {
		t.Fatalf("canonicalPath(whitespace) = %q, want empty", got)
	}
	if pathsEqual("", linkDir) || pathsEqual(linkDir, " ") || pathsEqual("", "") {
		t.Fatal("pathsEqual should return false for empty inputs")
	}
	if !pathsEqual(realDir, linkDir+"/") {
		t.Fatalf("expected symlinked dir %q and %q to be equal", realDir, linkDir)
	}
	if !pathsEqual(filepath.Join(realDir, "sub", "..", "sub"), filepath.Join(linkDir, "sub")) {
		t.Fatal("expected normalized subpaths through symlink to be equal")
	}

	// Missing nested subdirectories under a symlinked ancestor must still resolve identically.
	missingReal := filepath.Join(realDir, "deleted-wt", "nested", "leaf")
	missingLink := filepath.Join(linkDir, "deleted-wt", "nested", "leaf")
	if !pathsEqual(missingReal, missingLink) {
		t.Fatalf("missing paths not equal: %q vs %q", canonicalPath(missingReal), canonicalPath(missingLink))
	}
	if canonicalPath(missingReal) != canonicalPath(missingLink) {
		t.Fatal("canonicalPath mismatch for missing nested subdirs")
	}
}

func TestStateStoreTombstonesArchiveSessionsAndSymlinkDedup(t *testing.T) {
	base := t.TempDir()
	statePath := filepath.Join(base, "app", "state.json")
	realRepo := filepath.Join(base, "real-repo")
	if err := os.MkdirAll(realRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	linkRepo := filepath.Join(base, "link-repo")
	if err := os.Symlink(realRepo, linkRepo); err != nil {
		t.Fatal(err)
	}

	st, err := NewStateStore(statePath)
	if err != nil {
		t.Fatal(err)
	}
	ws1, err := st.AddWorkspace(realRepo, "repo")
	if err != nil {
		t.Fatal(err)
	}
	ws2, err := st.AddWorkspace(linkRepo, "repo-via-link")
	if err != nil {
		t.Fatal(err)
	}
	if ws1.ID != ws2.ID {
		t.Fatalf("expected symlinked workspace path to deduplicate: %s != %s", ws1.ID, ws2.ID)
	}

	wtReal := filepath.Join(realRepo, "wt-a")
	wtLink := filepath.Join(linkRepo, "wt-a")
	if err := st.RecordWorktree(WorktreeLink{WorkspaceID: ws1.ID, Branch: "feat/a", Path: wtReal}); err != nil {
		t.Fatal(err)
	}
	if err := st.RecordWorktree(WorktreeLink{WorkspaceID: ws1.ID, Branch: "feat/a-updated", Path: wtLink}); err != nil {
		t.Fatal(err)
	}
	if snap := st.Snapshot(); len(snap.Worktrees) != 1 || snap.Worktrees[0].Branch != "feat/a-updated" {
		t.Fatalf("expected worktree dedup via symlink, got %+v", snap.Worktrees)
	}
	if err := st.RemoveWorktreeRecord(wtReal); err != nil {
		t.Fatal(err)
	}
	if snap := st.Snapshot(); len(snap.Worktrees) != 0 {
		t.Fatalf("expected worktree removed via pathsEqual, got %+v", snap.Worktrees)
	}

	// Tombstone validation and deduplication.
	if err := st.RecordWorktreeTombstone(WorktreeTombstone{WorkspaceID: "", Path: wtReal}); err == nil {
		t.Fatal("expected error for empty workspaceId")
	}
	if err := st.RecordWorktreeTombstone(WorktreeTombstone{WorkspaceID: ws1.ID, Path: "  "}); err == nil {
		t.Fatal("expected error for empty path")
	}
	if err := st.RecordWorktreeTombstone(WorktreeTombstone{WorkspaceID: ws1.ID, Branch: "b1", Path: wtReal}); err != nil {
		t.Fatal(err)
	}
	if err := st.RecordWorktreeTombstone(WorktreeTombstone{WorkspaceID: ws1.ID, Branch: "b2", Path: wtLink}); err != nil {
		t.Fatal(err)
	}
	snap := st.Snapshot()
	if len(snap.WorktreeTombstones) != 1 || snap.WorktreeTombstones[0].Branch != "b2" {
		t.Fatalf("expected tombstone dedup via symlink, got %+v", snap.WorktreeTombstones)
	}

	// Snapshot slice isolation.
	snap.WorktreeTombstones[0].Branch = "mutated"
	if st.Snapshot().WorktreeTombstones[0].Branch != "b2" {
		t.Fatal("Snapshot did not isolate WorktreeTombstones")
	}

	// Cap at 200 tombstones.
	otherWS, err := st.AddWorkspace(t.TempDir(), "other")
	if err != nil {
		t.Fatal(err)
	}
	for i := range 210 {
		p := filepath.Join(base, fmt.Sprintf("wt-cap-%03d", i))
		if err := st.RecordWorktreeTombstone(WorktreeTombstone{
			WorkspaceID: ws1.ID,
			Branch:      fmt.Sprintf("b-%03d", i),
			Path:        p,
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.RecordWorktreeTombstone(WorktreeTombstone{
		WorkspaceID: otherWS.ID,
		Branch:      "other-branch",
		Path:        filepath.Join(base, "wt-other"),
	}); err != nil {
		t.Fatal(err)
	}
	snap = st.Snapshot()
	if len(snap.WorktreeTombstones) != 200 {
		t.Fatalf("expected 200 tombstones cap, got %d", len(snap.WorktreeTombstones))
	}
	if snap.WorktreeTombstones[0].Branch != "b-011" {
		t.Fatalf("expected oldest retained tombstone b-011, got %q", snap.WorktreeTombstones[0].Branch)
	}

	// RemoveWorkspace prunes tombstones for ws1 while retaining otherWS.
	removed, err := st.RemoveWorkspace(ws1.ID)
	if err != nil || !removed {
		t.Fatalf("RemoveWorkspace = (%v, %v)", removed, err)
	}
	snap = st.Snapshot()
	if len(snap.WorktreeTombstones) != 1 || snap.WorktreeTombstones[0].WorkspaceID != otherWS.ID {
		t.Fatalf("expected only otherWS tombstone remaining, got %+v", snap.WorktreeTombstones)
	}

	// ArchiveSessions: noop on empty, deduplicates, unpins, and persists.
	if err := st.ArchiveSessions(nil); err != nil {
		t.Fatal(err)
	}
	pinned := true
	if _, _, err := st.UpdateSessionMeta("s1", &pinned, nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.UpdateSessionMeta("s3", &pinned, nil); err != nil {
		t.Fatal(err)
	}
	if err := st.ArchiveSessions([]string{"  s1 ", "", "s2", "s1"}); err != nil {
		t.Fatal(err)
	}
	pinnedMap, archivedMap := st.SessionFlags()
	if pinnedMap["s1"] || !pinnedMap["s3"] {
		t.Fatalf("unexpected pinned flags: %+v", pinnedMap)
	}
	if !archivedMap["s1"] || !archivedMap["s2"] || archivedMap["s3"] {
		t.Fatalf("unexpected archived flags: %+v", archivedMap)
	}
	reloaded, err := NewStateStore(statePath)
	if err != nil {
		t.Fatal(err)
	}
	rPinned, rArchived := reloaded.SessionFlags()
	if rPinned["s1"] || !rPinned["s3"] || !rArchived["s1"] || !rArchived["s2"] {
		t.Fatalf("reloaded flags mismatch: pinned=%+v archived=%+v", rPinned, rArchived)
	}
}

func TestAllocateWorktreeDirAndCollisions(t *testing.T) {
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	wsPath := filepath.Join(base, "my-repo")
	if err := os.MkdirAll(wsPath, 0o755); err != nil {
		t.Fatal(err)
	}

	expectedRoot := filepath.Join(base, ".micropi", "app", "worktrees")
	if got := worktreeRootDir(agentDir); got != expectedRoot {
		t.Fatalf("worktreeRootDir = %q, want %q", got, expectedRoot)
	}
	if got := worktreeRootDir(""); !strings.HasSuffix(got, filepath.Join("app", "worktrees")) {
		t.Fatalf("worktreeRootDir(\"\") = %q, want suffix app/worktrees", got)
	}

	first := allocateWorktreeDir(agentDir, wsPath, "feat/cool-stuff")
	if !isWithinRoot(expectedRoot, first) {
		t.Fatalf("allocated path %q not under %q", first, expectedRoot)
	}
	if filepath.Base(first) != "feat-cool-stuff" {
		t.Fatalf("unexpected slug base %q", filepath.Base(first))
	}

	// Simulate collision on first and second directories.
	if err := os.MkdirAll(first, 0o755); err != nil {
		t.Fatal(err)
	}
	second := allocateWorktreeDir(agentDir, wsPath, "feat/cool-stuff")
	if filepath.Base(second) != "feat-cool-stuff-2" {
		t.Fatalf("expected -2 suffix on collision, got %q", second)
	}
	if err := os.MkdirAll(second, 0o755); err != nil {
		t.Fatal(err)
	}
	third := allocateWorktreeDir(agentDir, wsPath, "feat/cool-stuff")
	if filepath.Base(third) != "feat-cool-stuff-3" {
		t.Fatalf("expected -3 suffix on collision, got %q", third)
	}
}

func TestParseGitWorktreePorcelainZ(t *testing.T) {
	raw := strings.Join([]string{
		"worktree /tmp/repo main",
		"HEAD 1111111222222233333334444444555555566666",
		"branch refs/heads/main",
		"",
		"worktree /tmp/wt with spaces",
		"HEAD aaaaaaa11111112222222333333344444445555555",
		"detached",
		"locked reason here",
		"",
		"worktree /tmp/wt-prunable",
		"HEAD bbbbbbb11111112222222333333344444445555555",
		"branch refs/heads/feat/x",
		"prunable gitdir file points to non-existent location",
		"",
		"worktree /tmp/bare-repo.git",
		"bare",
		"",
		"",
	}, "\x00")

	entries := parseGitWorktreePorcelainZ(raw)
	if len(entries) != 4 {
		t.Fatalf("len(entries) = %d, want 4: %+v", len(entries), entries)
	}
	if entries[0].Path != "/tmp/repo main" || entries[0].Branch != "main" || entries[0].Detached {
		t.Fatalf("unexpected entry 0: %+v", entries[0])
	}
	if entries[1].Path != "/tmp/wt with spaces" || !entries[1].Detached || !entries[1].Locked || entries[1].Branch != "" {
		t.Fatalf("unexpected entry 1: %+v", entries[1])
	}
	if entries[2].Path != "/tmp/wt-prunable" || entries[2].Branch != "feat/x" || !entries[2].Prunable {
		t.Fatalf("unexpected entry 2: %+v", entries[2])
	}
	if entries[3].Path != "/tmp/bare-repo.git" || !entries[3].Bare {
		t.Fatalf("unexpected entry 3: %+v", entries[3])
	}
}

func TestReconcileWorkspaceWorktreesFilteringAndCache(t *testing.T) {
	ctx := context.Background()
	repo := initTestGitRepo(t, true)
	base := t.TempDir()
	agentDir := filepath.Join(base, ".micropi", "agent")
	statePath := filepath.Join(base, ".micropi", "app", "state.json")

	st, err := NewStateStore(statePath)
	if err != nil {
		t.Fatal(err)
	}
	ws, err := st.AddWorkspace(repo, "demo")
	if err != nil {
		t.Fatal(err)
	}

	// Create outside-repo worktree (recorded in state with BaseBranch & CreatedAt).
	outsideWT := allocateWorktreeDir(agentDir, repo, "feat/outside")
	if err := os.MkdirAll(filepath.Dir(outsideWT), 0o755); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "worktree", "add", "-b", "feat/outside", outsideWT)
	fixedTime := time.Date(2025, 3, 4, 5, 6, 7, 0, time.UTC)
	if err := st.RecordWorktree(WorktreeLink{
		WorkspaceID: ws.ID,
		Branch:      "feat/outside",
		BaseBranch:  "main",
		Path:        outsideWT,
		CreatedAt:   fixedTime,
	}); err != nil {
		t.Fatal(err)
	}

	// Legacy .wt worktree (not in state.json -> discovered via git).
	legacyWT := filepath.Join(repo, ".wt", "legacy-feat")
	if err := os.MkdirAll(filepath.Dir(legacyWT), 0o755); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "worktree", "add", "-b", "feat/legacy", legacyWT)

	// Detached worktree.
	detachedWT := filepath.Join(base, "detached-wt")
	runTestGit(t, repo, "worktree", "add", "--detach", detachedWT, "HEAD")
	headSHA, err := resolveHeadCommitSHA(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}

	// Prunable worktree (deleted manually from disk without git worktree remove).
	prunableWT := filepath.Join(base, "prunable-wt")
	runTestGit(t, repo, "worktree", "add", "-b", "feat/prunable", prunableWT)
	if err := os.RemoveAll(prunableWT); err != nil {
		t.Fatal(err)
	}

	// Ephemeral subagent worktrees that MUST be filtered out:
	// 1. Inside <agentDir>/worktrees
	agentSubWT := filepath.Join(agentDir, "worktrees", "sess-1", "worker-1")
	if err := os.MkdirAll(filepath.Dir(agentSubWT), 0o755); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, repo, "worktree", "add", "-b", "agent-worker-branch", agentSubWT)

	// 2. Inside a micropi-worktrees-* temp root
	tempSubParent := filepath.Join(base, "micropi-worktrees-12345")
	if err := os.MkdirAll(tempSubParent, 0o755); err != nil {
		t.Fatal(err)
	}
	tempSubWT := filepath.Join(tempSubParent, "sub-1")
	runTestGit(t, repo, "worktree", "add", "-b", "temp-worker-branch", tempSubWT)

	// 3. Branch named wt/sub-*
	branchSubWT := filepath.Join(base, "branch-sub-wt")
	runTestGit(t, repo, "worktree", "add", "-b", "wt/sub-researcher", branchSubWT)

	beforeStateBytes, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}

	links, err := cachedWorktreesForWorkspace(ctx, st, agentDir, ws, false)
	if err != nil {
		t.Fatal(err)
	}

	afterStateBytes, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(beforeStateBytes, afterStateBytes) {
		t.Fatal("reconciliation must not modify state.json")
	}

	if len(links) != 4 {
		t.Fatalf("expected 4 reconciled worktrees (outside, legacy, detached, prunable), got %d: %+v", len(links), links)
	}

	byBranch := map[string]WorktreeLink{}
	for _, l := range links {
		byBranch[l.Branch] = l
	}

	if got, ok := byBranch["feat/outside"]; !ok || got.BaseBranch != "main" || !got.CreatedAt.Equal(fixedTime) || got.Legacy {
		t.Fatalf("unexpected outside worktree: %+v (ok=%v)", got, ok)
	}
	if got, ok := byBranch["feat/legacy"]; !ok || !got.Legacy {
		t.Fatalf("expected legacy worktree with Legacy=true: %+v (ok=%v)", got, ok)
	}
	wantDetachedBranch := "detached@" + headSHA[:7]
	if got, ok := byBranch[wantDetachedBranch]; !ok || !got.Detached {
		t.Fatalf("expected detached worktree %q, got %+v", wantDetachedBranch, byBranch)
	}
	if got, ok := byBranch["feat/prunable"]; !ok || !got.Prunable {
		t.Fatalf("expected prunable worktree with Prunable=true: %+v (ok=%v)", got, ok)
	}

	// Cache hit should NOT reflect newly created CLI worktree until invalidated or refreshed.
	cliWT := filepath.Join(base, "cli-added-wt")
	runTestGit(t, repo, "worktree", "add", "-b", "feat/cli-live", cliWT)

	cachedLinks, err := cachedWorktreesForWorkspace(ctx, st, agentDir, ws, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(cachedLinks) != 4 {
		t.Fatalf("expected cached count 4 before invalidation, got %d", len(cachedLinks))
	}
	// Mutating returned slice must not affect cache.
	cachedLinks[0].Branch = "mutated"

	invalidateWorktreeCache(st, ws.ID)
	freshLinks, err := cachedWorktreesForWorkspace(ctx, st, agentDir, ws, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(freshLinks) != 5 {
		t.Fatalf("expected 5 worktrees after cache invalidation, got %d", len(freshLinks))
	}
	for _, l := range freshLinks {
		if l.Branch == "mutated" {
			t.Fatal("cache was corrupted by caller slice mutation")
		}
	}

	// Also test refresh=true bypasses cache.
	cliWT2 := filepath.Join(base, "cli-added-wt-2")
	runTestGit(t, repo, "worktree", "add", "-b", "feat/cli-live-2", cliWT2)
	refreshed, err := cachedWorktreesForWorkspace(ctx, st, agentDir, ws, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(refreshed) != 6 {
		t.Fatalf("expected 6 worktrees with refresh=true, got %d", len(refreshed))
	}
}

func TestCopyUncommittedChangesBinaryUntrackedSymlinkAndFailure(t *testing.T) {
	ctx := context.Background()
	srcDir := initTestGitRepo(t, true)
	if err := os.WriteFile(filepath.Join(srcDir, ".gitignore"), []byte("ignored.log\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, srcDir, "add", ".gitignore")
	runTestGit(t, srcDir, "commit", "-m", "add gitignore")

	dstDir := filepath.Join(t.TempDir(), "wt-dst")
	runTestGit(t, srcDir, "worktree", "add", "-b", "feat/copy-test", dstDir)

	// 1. Tracked text modification + binary modification.
	if err := os.WriteFile(filepath.Join(srcDir, "README.md"), []byte("hello\nmodified line\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	newBin := []byte{0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef}
	if err := os.WriteFile(filepath.Join(srcDir, "bin.dat"), newBin, 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. Untracked executable script in nested subdir.
	scriptRel := filepath.Join("scripts", "run.sh")
	scriptSrc := filepath.Join(srcDir, scriptRel)
	if err := os.MkdirAll(filepath.Dir(scriptSrc), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(scriptSrc, []byte("#!/bin/sh\necho ok\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 3. Untracked symlink.
	if err := os.Symlink("README.md", filepath.Join(srcDir, "readme-link")); err != nil {
		t.Fatal(err)
	}

	// 4. Ignored file and .wt/ file that MUST NOT be copied.
	if err := os.WriteFile(filepath.Join(srcDir, "ignored.log"), []byte("secret\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(srcDir, ".wt", "old"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, ".wt", "old", "leak.txt"), []byte("nope\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := copyUncommittedChanges(ctx, srcDir, dstDir); err != nil {
		t.Fatalf("copyUncommittedChanges failed: %v", err)
	}

	// Verify destination contents.
	gotReadme, err := os.ReadFile(filepath.Join(dstDir, "README.md"))
	if err != nil || string(gotReadme) != "hello\nmodified line\n" {
		t.Fatalf("dst README.md = %q (err=%v)", string(gotReadme), err)
	}
	gotBin, err := os.ReadFile(filepath.Join(dstDir, "bin.dat"))
	if err != nil || !bytes.Equal(gotBin, newBin) {
		t.Fatalf("dst bin.dat = %x, want %x (err=%v)", gotBin, newBin, err)
	}
	dstScriptInfo, err := os.Stat(filepath.Join(dstDir, scriptRel))
	if err != nil {
		t.Fatal(err)
	}
	if dstScriptInfo.Mode().Perm()&0o111 == 0 {
		t.Fatalf("expected executable bit preserved, got mode %v", dstScriptInfo.Mode().Perm())
	}
	linkTarget, err := os.Readlink(filepath.Join(dstDir, "readme-link"))
	if err != nil || linkTarget != "README.md" {
		t.Fatalf("dst symlink = %q (err=%v)", linkTarget, err)
	}
	if _, err := os.Stat(filepath.Join(dstDir, "ignored.log")); !os.IsNotExist(err) {
		t.Fatalf("ignored.log should not be copied, stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dstDir, ".wt")); !os.IsNotExist(err) {
		t.Fatalf(".wt should not be copied, stat err=%v", err)
	}

	// Verify source checkout was left untouched.
	srcReadme, _ := os.ReadFile(filepath.Join(srcDir, "README.md"))
	if string(srcReadme) != "hello\nmodified line\n" {
		t.Fatalf("src README.md should still have uncommitted edits, got %q", string(srcReadme))
	}
	if _, err := os.Stat(filepath.Join(srcDir, "ignored.log")); err != nil {
		t.Fatalf("src ignored.log should still exist: %v", err)
	}

	// Verify apply failure returns an error and leaves srcDir untouched.
	conflictDst := filepath.Join(t.TempDir(), "wt-conflict")
	runTestGit(t, srcDir, "worktree", "add", "-b", "feat/conflict", conflictDst)
	if err := os.WriteFile(filepath.Join(conflictDst, "README.md"), []byte("diverged in dst\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, conflictDst, "add", "README.md")
	runTestGit(t, conflictDst, "commit", "-m", "conflict commit")

	if err := copyUncommittedChanges(ctx, srcDir, conflictDst); err == nil {
		t.Fatal("expected copyUncommittedChanges to fail on conflicting patch")
	}
	srcBinAfter, _ := os.ReadFile(filepath.Join(srcDir, "bin.dat"))
	if !bytes.Equal(srcBinAfter, newBin) {
		t.Fatal("srcDir must remain untouched on copyUncommittedChanges failure")
	}
}

func TestWorktreeDirtyCountAndResolveHeadCommitSHA(t *testing.T) {
	ctx := context.Background()

	// Unborn HEAD repo.
	unborn := initTestGitRepo(t, false)
	if _, err := resolveHeadCommitSHA(ctx, unborn); err == nil {
		t.Fatal("expected error for unborn HEAD")
	}

	// Normal branch.
	repo := initTestGitRepo(t, true)
	if dirty := worktreeDirtyCount(ctx, repo); dirty != 0 {
		t.Fatalf("expected clean repo dirty count 0, got %d", dirty)
	}
	sha, err := resolveHeadCommitSHA(ctx, repo)
	if err != nil {
		t.Fatalf("resolveHeadCommitSHA(normal) failed: %v", err)
	}
	wantSHA := runTestGit(t, repo, "rev-parse", "HEAD")
	if sha != wantSHA {
		t.Fatalf("resolveHeadCommitSHA = %q, want %q", sha, wantSHA)
	}

	// Detached HEAD.
	runTestGit(t, repo, "checkout", "--detach", "HEAD")
	detachedSHA, err := resolveHeadCommitSHA(ctx, repo)
	if err != nil || detachedSHA != wantSHA {
		t.Fatalf("resolveHeadCommitSHA(detached) = (%q, %v), want %q", detachedSHA, err, wantSHA)
	}

	// Dirty entries (modified tracked + untracked).
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("dirty\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "untracked.txt"), []byte("new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if dirty := worktreeDirtyCount(ctx, repo); dirty != 2 {
		t.Fatalf("expected dirty count 2, got %d", dirty)
	}
}
