package daemon

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/MichaelKinsy/PiG/coding"
)

const worktreeCacheTTL = 5 * time.Second

type gitWorktreeEntry struct {
	Path     string
	HEAD     string
	Branch   string
	Detached bool
	Bare     bool
	Locked   bool
	Prunable bool
}

type worktreeCacheKey struct {
	state       *StateStore
	workspaceID string
}

type worktreeCacheEntry struct {
	worktrees []WorktreeLink
	expiresAt time.Time
}

var (
	worktreeCacheMu sync.Mutex
	worktreeCache   = make(map[worktreeCacheKey]worktreeCacheEntry)

	workspaceGitLocksMu sync.Mutex
	workspaceGitLocks   = make(map[string]*sync.RWMutex)
)

// workspaceGitLock returns the per-workspace RWMutex keyed by canonicalPath(wsPath)
// to serialize Git worktree/branch/checkout mutations while permitting concurrent readers.
func workspaceGitLock(wsPath string) *sync.RWMutex {
	key := canonicalPath(wsPath)
	if key == "" {
		key = filepath.Clean(wsPath)
	}
	workspaceGitLocksMu.Lock()
	defer workspaceGitLocksMu.Unlock()
	mu, ok := workspaceGitLocks[key]
	if !ok {
		mu = &sync.RWMutex{}
		workspaceGitLocks[key] = mu
	}
	return mu
}

// allocateUniqueWorktreeBranch generates a unique wt/<YYYYMMDD-HHMMSS> branch name that does not
// already exist in wsPath. Callers should hold workspaceGitLock(wsPath).Lock().
func allocateUniqueWorktreeBranch(ctx context.Context, wsPath string) string {
	base := "wt/" + time.Now().Format("20060102-150405")
	refExists := func(branch string) bool {
		cmd := exec.CommandContext(ctx, "git", "show-ref", "--verify", "--quiet", "refs/heads/"+branch)
		cmd.Dir = wsPath
		return cmd.Run() == nil
	}
	if !refExists(base) {
		return base
	}
	for i := 2; i <= 999; i++ {
		cand := fmt.Sprintf("%s-%d", base, i)
		if !refExists(cand) {
			return cand
		}
	}
	var suffix [2]byte
	_, _ = rand.Read(suffix[:])
	return fmt.Sprintf("%s-%s", base, hex.EncodeToString(suffix[:]))
}

// worktreeRootDir returns the outside-repo root directory where managed worktrees are stored
// (e.g., ~/.micropi/app/worktrees for agentDir ~/.micropi/agent).
func worktreeRootDir(agentDir string) string {
	dir := strings.TrimSpace(agentDir)
	if dir == "" {
		dir = coding.DefaultAgentDir()
	}
	return filepath.Join(filepath.Dir(filepath.Clean(dir)), "app", "worktrees")
}

// allocateWorktreeDir returns a collision-free outside-repo directory path for a new worktree.
func allocateWorktreeDir(agentDir, wsPath, branch string) string {
	canonWS := canonicalPath(wsPath)
	if canonWS == "" {
		canonWS = filepath.Clean(wsPath)
	}
	repoSlug := sanitizeSlug(filepath.Base(canonWS))
	sum := sha256.Sum256([]byte(canonWS))
	shortHash := hex.EncodeToString(sum[:4])

	parent := filepath.Join(worktreeRootDir(agentDir), fmt.Sprintf("%s-%s", repoSlug, shortHash))
	branchSlug := sanitizeSlug(branch)

	candidate := filepath.Join(parent, branchSlug)
	if _, err := os.Stat(candidate); errors.Is(err, os.ErrNotExist) {
		return candidate
	}
	for i := 2; i <= 999; i++ {
		candidate = filepath.Join(parent, fmt.Sprintf("%s-%d", branchSlug, i))
		if _, err := os.Stat(candidate); errors.Is(err, os.ErrNotExist) {
			return candidate
		}
	}
	var suffix [2]byte
	_, _ = rand.Read(suffix[:])
	return filepath.Join(parent, fmt.Sprintf("%s-%s", branchSlug, hex.EncodeToString(suffix[:])))
}

// parseGitWorktreePorcelainZ parses output of `git worktree list --porcelain -z`.
func parseGitWorktreePorcelainZ(out string) []gitWorktreeEntry {
	var entries []gitWorktreeEntry
	var cur *gitWorktreeEntry
	flush := func() {
		if cur != nil && cur.Path != "" {
			entries = append(entries, *cur)
		}
		cur = nil
	}

	for _, tok := range strings.Split(out, "\x00") {
		if tok == "" {
			flush()
			continue
		}
		if strings.HasPrefix(tok, "worktree ") {
			flush()
			cur = &gitWorktreeEntry{
				Path: strings.TrimPrefix(tok, "worktree "),
			}
			continue
		}
		if cur == nil {
			continue
		}
		switch {
		case strings.HasPrefix(tok, "HEAD "):
			cur.HEAD = strings.TrimSpace(strings.TrimPrefix(tok, "HEAD "))
		case strings.HasPrefix(tok, "branch "):
			cur.Branch = strings.TrimPrefix(strings.TrimPrefix(tok, "branch "), "refs/heads/")
		case tok == "detached":
			cur.Detached = true
		case tok == "bare":
			cur.Bare = true
		case tok == "locked" || strings.HasPrefix(tok, "locked "):
			cur.Locked = true
		case tok == "prunable" || strings.HasPrefix(tok, "prunable "):
			cur.Prunable = true
		}
	}
	flush()
	return entries
}

// reconcileWorkspaceWorktrees queries git for live worktrees of ws, filters out bare/main/subagent
// checkouts, merges metadata from persisted StateStore without mutating state.json, and returns
// the resulting WorktreeLink slice.
func reconcileWorkspaceWorktrees(ctx context.Context, state *StateStore, agentDir string, ws Workspace) ([]WorktreeLink, error) {
	gl := workspaceGitLock(ws.Path)
	gl.RLock()
	defer gl.RUnlock()
	return reconcileWorkspaceWorktreesUnlocked(ctx, state, agentDir, ws)
}

func reconcileWorkspaceWorktreesUnlocked(ctx context.Context, state *StateStore, agentDir string, ws Workspace) ([]WorktreeLink, error) {
	st, err := os.Stat(ws.Path)
	if err != nil || !st.IsDir() {
		return []WorktreeLink{}, nil
	}
	if !isGitRepo(ctx, ws.Path) {
		return []WorktreeLink{}, nil
	}

	cmd := exec.CommandContext(ctx, "git", "worktree", "list", "--porcelain", "-z")
	cmd.Dir = ws.Path
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git worktree list failed: %s: %w", strings.TrimSpace(stderr.String()), err)
	}

	effectiveAgentDir := strings.TrimSpace(agentDir)
	if effectiveAgentDir == "" {
		effectiveAgentDir = coding.DefaultAgentDir()
	}
	canonAgentWT := canonicalPath(filepath.Join(effectiveAgentDir, "worktrees"))
	canonLegacyRoot := canonicalPath(filepath.Join(ws.Path, ".wt"))

	var persisted []WorktreeLink
	if state != nil {
		persisted = state.Snapshot().Worktrees
	}

	entries := parseGitWorktreePorcelainZ(stdout.String())
	links := make([]WorktreeLink, 0, len(entries))
	for _, entry := range entries {
		if entry.Bare {
			continue
		}
		if pathsEqual(entry.Path, ws.Path) {
			continue
		}
		canonEntry := canonicalPath(entry.Path)
		if canonEntry == "" {
			continue
		}
		if canonAgentWT != "" && isWithinRoot(canonAgentWT, canonEntry) {
			continue
		}
		if hasSubagentTempSegment(canonEntry) {
			continue
		}
		if strings.HasPrefix(entry.Branch, "wt/sub-") {
			continue
		}

		var baseBranch string
		var createdAt time.Time
		for _, prev := range persisted {
			if pathsEqual(prev.Path, entry.Path) {
				baseBranch = prev.BaseBranch
				createdAt = prev.CreatedAt
				break
			}
		}
		if createdAt.IsZero() {
			if info, statErr := os.Stat(entry.Path); statErr == nil {
				createdAt = info.ModTime().UTC()
			} else {
				createdAt = time.Now().UTC()
			}
		}

		branch := entry.Branch
		if entry.Detached && branch == "" {
			if entry.HEAD != "" {
				branch = "detached@" + entry.HEAD[:min(7, len(entry.HEAD))]
			} else {
				branch = "detached"
			}
		}

		legacy := canonLegacyRoot != "" && isWithinRoot(canonLegacyRoot, canonEntry)
		links = append(links, WorktreeLink{
			WorkspaceID: ws.ID,
			Branch:      branch,
			BaseBranch:  baseBranch,
			Path:        filepath.Clean(entry.Path),
			CreatedAt:   createdAt,
			Detached:    entry.Detached,
			Prunable:    entry.Prunable,
			Legacy:      legacy,
		})
	}
	return links, nil
}

func hasSubagentTempSegment(canonPath string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(canonPath), "/") {
		if strings.HasPrefix(seg, "micropi-worktrees-") {
			return true
		}
	}
	return false
}

// cachedWorktreesForWorkspace returns reconciled worktrees for ws, serving from a 5s per-workspace
// TTL cache unless refresh is true.
func cachedWorktreesForWorkspace(ctx context.Context, state *StateStore, agentDir string, ws Workspace, refresh bool) ([]WorktreeLink, error) {
	return cachedWorktreesForWorkspaceWithLock(ctx, state, agentDir, ws, refresh, false)
}

func cachedWorktreesForWorkspaceLocked(ctx context.Context, state *StateStore, agentDir string, ws Workspace, refresh bool) ([]WorktreeLink, error) {
	return cachedWorktreesForWorkspaceWithLock(ctx, state, agentDir, ws, refresh, true)
}

func cachedWorktreesForWorkspaceWithLock(ctx context.Context, state *StateStore, agentDir string, ws Workspace, refresh, gitLocked bool) ([]WorktreeLink, error) {
	key := worktreeCacheKey{state: state, workspaceID: ws.ID}
	if !refresh {
		now := time.Now()
		worktreeCacheMu.Lock()
		if entry, ok := worktreeCache[key]; ok && now.Before(entry.expiresAt) {
			cloned := slices.Clone(entry.worktrees)
			worktreeCacheMu.Unlock()
			return cloned, nil
		}
		worktreeCacheMu.Unlock()
	}

	var (
		links []WorktreeLink
		err   error
	)
	if gitLocked {
		links, err = reconcileWorkspaceWorktreesUnlocked(ctx, state, agentDir, ws)
	} else {
		links, err = reconcileWorkspaceWorktrees(ctx, state, agentDir, ws)
	}
	if err != nil {
		return nil, err
	}

	now := time.Now()
	worktreeCacheMu.Lock()
	if len(worktreeCache) > 256 {
		for k, v := range worktreeCache {
			if !now.Before(v.expiresAt) {
				delete(worktreeCache, k)
			}
		}
	}
	worktreeCache[key] = worktreeCacheEntry{
		worktrees: slices.Clone(links),
		expiresAt: now.Add(worktreeCacheTTL),
	}
	worktreeCacheMu.Unlock()
	return links, nil
}

// invalidateWorktreeCache drops cached worktree discovery entries for a workspace (or all workspaces for state when wsID is empty).
func invalidateWorktreeCache(state *StateStore, wsID string) {
	worktreeCacheMu.Lock()
	defer worktreeCacheMu.Unlock()
	if wsID == "" {
		for k := range worktreeCache {
			if k.state == state {
				delete(worktreeCache, k)
			}
		}
		return
	}
	delete(worktreeCache, worktreeCacheKey{state: state, workspaceID: wsID})
}

// copyUncommittedChanges copies tracked diffs (binary-safe) and non-ignored untracked files/symlinks
// from srcDir into dstDir without modifying srcDir.
func copyUncommittedChanges(ctx context.Context, srcDir, dstDir string) error {
	if hasHeadCommit(ctx, srcDir) {
		patchFile, err := os.CreateTemp("", "micropi-fork-*.patch")
		if err != nil {
			return fmt.Errorf("create temp patch file: %w", err)
		}
		patchPath := patchFile.Name()
		defer func() { _ = os.Remove(patchPath) }()

		diffCmd := exec.CommandContext(ctx, "git", "diff", "--binary", "--no-ext-diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "HEAD")
		diffCmd.Dir = srcDir
		var diffErr bytes.Buffer
		diffCmd.Stdout = patchFile
		diffCmd.Stderr = &diffErr
		runErr := diffCmd.Run()
		if runErr != nil {
			_ = patchFile.Close()
			return fmt.Errorf("git diff --binary HEAD failed: %s: %w", strings.TrimSpace(diffErr.String()), runErr)
		}
		info, statErr := patchFile.Stat()
		if statErr != nil {
			_ = patchFile.Close()
			return fmt.Errorf("stat temp patch file: %w", statErr)
		}
		if info.Size() > 0 {
			if _, err := patchFile.Seek(0, io.SeekStart); err != nil {
				_ = patchFile.Close()
				return fmt.Errorf("rewind temp patch file: %w", err)
			}
			applyCmd := exec.CommandContext(ctx, "git", "apply", "--binary", "--whitespace=nowarn", "-")
			applyCmd.Dir = dstDir
			applyCmd.Stdin = patchFile
			var applyOut, applyErr bytes.Buffer
			applyCmd.Stdout = &applyOut
			applyCmd.Stderr = &applyErr
			applyRunErr := applyCmd.Run()
			_ = patchFile.Close()
			if applyRunErr != nil {
				msg := strings.TrimSpace(applyErr.String())
				if msg == "" {
					msg = strings.TrimSpace(applyOut.String())
				}
				return fmt.Errorf("git apply --binary failed: %s: %w", msg, applyRunErr)
			}
		} else {
			_ = patchFile.Close()
		}
	}

	lsCmd := exec.CommandContext(ctx, "git", "ls-files", "--others", "--exclude-standard", "-z")
	lsCmd.Dir = srcDir
	var lsOut, lsErr bytes.Buffer
	lsCmd.Stdout = &lsOut
	lsCmd.Stderr = &lsErr
	if err := lsCmd.Run(); err != nil {
		return fmt.Errorf("git ls-files failed: %s: %w", strings.TrimSpace(lsErr.String()), err)
	}

	for _, rawRel := range strings.Split(lsOut.String(), "\x00") {
		if rawRel == "" {
			continue
		}
		if shouldSkipUntrackedRelPath(rawRel) {
			continue
		}
		relFS := filepath.FromSlash(filepath.ToSlash(rawRel))
		srcFull := filepath.Join(srcDir, relFS)
		dstFull := filepath.Join(dstDir, relFS)

		info, err := os.Lstat(srcFull)
		if err != nil {
			return fmt.Errorf("stat untracked file %s: %w", rawRel, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			target, err := os.Readlink(srcFull)
			if err != nil {
				return fmt.Errorf("readlink %s: %w", rawRel, err)
			}
			if err := os.MkdirAll(filepath.Dir(dstFull), 0o755); err != nil {
				return fmt.Errorf("mkdir for symlink %s: %w", rawRel, err)
			}
			if err := os.Symlink(target, dstFull); err != nil {
				return fmt.Errorf("create symlink %s: %w", rawRel, err)
			}
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		if err := copyRegularFileWithMode(srcFull, dstFull, info.Mode().Perm()); err != nil {
			return fmt.Errorf("copy untracked file %s: %w", rawRel, err)
		}
	}
	return nil
}

func shouldSkipUntrackedRelPath(rel string) bool {
	if filepath.IsAbs(rel) {
		return true
	}
	slashed := filepath.ToSlash(rel)
	if strings.HasPrefix(slashed, "/") {
		return true
	}
	parts := strings.Split(slashed, "/")
	if slices.Contains(parts, "..") {
		return true
	}
	if len(parts) > 0 && (parts[0] == ".wt" || parts[0] == ".git") {
		return true
	}
	if slices.Contains(parts, ".git") {
		return true
	}
	clean := filepath.Clean(rel)
	return clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator))
}

func copyRegularFileWithMode(srcFull, dstFull string, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dstFull), 0o755); err != nil {
		return err
	}
	in, err := os.Open(srcFull)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()

	if info, err := os.Lstat(dstFull); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to overwrite symlink %q", dstFull)
	}
	out, err := os.OpenFile(dstFull, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Chmod(dstFull, perm)
}

// worktreeDirtyCount returns the number of dirty entries (staged, unstaged, untracked) in dir.
func worktreeDirtyCount(ctx context.Context, dir string) int {
	return len(gitStatusMap(ctx, dir))
}

// resolveHeadCommitSHA returns the resolved HEAD commit SHA, or an unborn-HEAD error.
func resolveHeadCommitSHA(ctx context.Context, dir string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", "rev-parse", "--verify", "HEAD")
	cmd.Dir = dir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	sha := strings.TrimSpace(stdout.String())
	if err != nil || sha == "" {
		return "", errors.New("repository has no commits yet; create an initial commit before adding a worktree")
	}
	return sha, nil
}
