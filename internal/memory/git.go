package memory

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	defaultGitTimeout = 5 * time.Second
	maxGitDiffBytes   = 64 * 1024
	maxGitStderrBytes = 4 * 1024
	maxSymlinkHops    = 16
)

var (
	gitHeadCommitRe = regexp.MustCompile(`^[0-9a-fA-F]{7,64}$`)
	gitHexCommitRe  = regexp.MustCompile(`^[0-9a-fA-F]{4,64}$`)
)

// GitHeadCommit returns the lowercase hex HEAD commit SHA for repoRoot, or ""
// if repoRoot is empty, outside a git repository, has no commits, or git fails.
func GitHeadCommit(ctx context.Context, repoRoot string) string {
	if strings.TrimSpace(repoRoot) == "" {
		return ""
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultGitTimeout)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, "git", "rev-parse", "HEAD")
	cmd.Dir = repoRoot
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	sha := strings.TrimSpace(string(out))
	if !gitHeadCommitRe.MatchString(sha) {
		return ""
	}
	return strings.ToLower(sha)
}

// GitDiffWorkingTree returns the working-tree git diff for filePaths against
// baseCommit (including both committed changes since baseCommit and uncommitted
// edits). Output is capped at 64 KiB with a truncation notice.
func GitDiffWorkingTree(ctx context.Context, repoRoot, baseCommit string, filePaths []string) (string, error) {
	if !gitHexCommitRe.MatchString(baseCommit) {
		return "", fmt.Errorf("invalid base commit %q: must be 4-64 hex characters", baseCommit)
	}
	if strings.TrimSpace(repoRoot) == "" {
		return "", fmt.Errorf("repo root is empty")
	}
	cleanRoot := filepath.Clean(canonicalPath(repoRoot))

	validPaths := make([]string, 0, len(filePaths))
	seen := make(map[string]bool, len(filePaths))
	for _, p := range filePaths {
		if strings.TrimSpace(p) == "" || strings.HasPrefix(p, "-") || strings.HasPrefix(p, ":") {
			continue
		}
		resolved, ok := ContainPathInRoot(cleanRoot, p)
		if !ok {
			continue
		}
		rel, err := filepath.Rel(cleanRoot, resolved)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || strings.HasPrefix(rel, "-") || strings.HasPrefix(rel, ":") {
			continue
		}
		rel = filepath.ToSlash(rel)
		if seen[rel] {
			continue
		}
		seen[rel] = true
		validPaths = append(validPaths, rel)
	}
	if len(validPaths) == 0 {
		return "", fmt.Errorf("no valid repository-contained file paths to diff")
	}

	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultGitTimeout)
		defer cancel()
	}

	args := make([]string, 0, 8+len(validPaths))
	args = append(args, "-c", "core.fsmonitor=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", baseCommit, "--")
	args = append(args, validPaths...)

	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = cleanRoot
	cmd.Env = append(os.Environ(), "GIT_LITERAL_PATHSPECS=1")
	cmd.WaitDelay = 2 * time.Second
	stdout := &cappedBuffer{max: maxGitDiffBytes}
	stderr := &cappedBuffer{max: maxGitStderrBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	if err := cmd.Run(); err != nil {
		msg := sanitizeGitStderr(stderr.buf.String())
		if msg != "" {
			return "", fmt.Errorf("git diff failed: %s", msg)
		}
		return "", fmt.Errorf("git diff failed: %w", err)
	}

	out := stdout.buf.String()
	if stdout.truncated {
		out += fmt.Sprintf("\n... [diff truncated at %d bytes]\n", maxGitDiffBytes)
	}
	return out, nil
}

// ContainPathInRoot resolves relPath within repoRoot and rejects empty paths,
// absolute paths, ".." traversal, symlink loops, and symlink escapes outside
// repoRoot. Missing or deleted files are allowed only if their lexical path
// and nearest existing ancestor directory (after resolving symlinks) stay
// inside repoRoot. Returns the resolved clean absolute path and true on success.
func ContainPathInRoot(repoRoot, relPath string) (string, bool) {
	if strings.TrimSpace(repoRoot) == "" || strings.TrimSpace(relPath) == "" {
		return "", false
	}
	if strings.ContainsRune(relPath, 0) || filepath.IsAbs(relPath) {
		return "", false
	}

	cleanRoot := filepath.Clean(canonicalPath(repoRoot))
	if !filepath.IsAbs(cleanRoot) {
		return "", false
	}
	// Ensure repoRoot itself resolves cleanly when it exists.
	if realRoot, err := filepath.EvalSymlinks(cleanRoot); err == nil {
		cleanRoot = filepath.Clean(realRoot)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", false
	}

	joined := filepath.Clean(filepath.Join(cleanRoot, relPath))
	if !isStrictSubpath(cleanRoot, joined) {
		return "", false
	}

	return resolveContainedTarget(cleanRoot, joined, 0)
}

func resolveContainedTarget(cleanRoot, joined string, depth int) (string, bool) {
	if depth >= maxSymlinkHops || !isStrictSubpath(cleanRoot, joined) {
		return "", false
	}

	realFull, symErr := filepath.EvalSymlinks(joined)
	if symErr == nil {
		realFull = filepath.Clean(realFull)
		if !isStrictSubpath(cleanRoot, realFull) {
			return "", false
		}
		return realFull, true
	}
	if !errors.Is(symErr, os.ErrNotExist) {
		return "", false
	}

	// Handle dangling symlinks explicitly so a broken link targeting outside
	// repoRoot cannot pass via its in-repo parent directory.
	if info, lerr := os.Lstat(joined); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
		target, rerr := os.Readlink(joined)
		if rerr != nil {
			return "", false
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(joined), target)
		}
		target = filepath.Clean(target)
		return resolveContainedTarget(cleanRoot, target, depth+1)
	} else if lerr != nil && !errors.Is(lerr, os.ErrNotExist) {
		return "", false
	}

	// Target does not exist (deleted/missing file). Walk up to the nearest
	// existing ancestor directory and verify its real path stays in cleanRoot.
	ancestor := filepath.Dir(joined)
	for isWithinRoot(cleanRoot, ancestor) {
		realAnc, err := filepath.EvalSymlinks(ancestor)
		if err == nil {
			realAnc = filepath.Clean(realAnc)
			if !isWithinRoot(cleanRoot, realAnc) {
				return "", false
			}
			suffix, relErr := filepath.Rel(ancestor, joined)
			if relErr != nil {
				return "", false
			}
			resolved := filepath.Clean(filepath.Join(realAnc, suffix))
			if !isStrictSubpath(cleanRoot, resolved) {
				return "", false
			}
			return resolved, true
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", false
		}
		if info, lerr := os.Lstat(ancestor); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
			suffix, relErr := filepath.Rel(ancestor, joined)
			if relErr != nil {
				return "", false
			}
			target, rerr := os.Readlink(ancestor)
			if rerr != nil {
				return "", false
			}
			if !filepath.IsAbs(target) {
				target = filepath.Join(filepath.Dir(ancestor), target)
			}
			return resolveContainedTarget(cleanRoot, filepath.Clean(filepath.Join(target, suffix)), depth+1)
		}
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			break
		}
		ancestor = parent
	}
	return "", false
}

func isWithinRoot(cleanRoot, candidate string) bool {
	rel, err := filepath.Rel(cleanRoot, candidate)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isStrictSubpath(cleanRoot, candidate string) bool {
	rel, err := filepath.Rel(cleanRoot, candidate)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

type cappedBuffer struct {
	buf       bytes.Buffer
	max       int
	truncated bool
}

func (w *cappedBuffer) Write(p []byte) (int, error) {
	if w.buf.Len() < w.max {
		remain := w.max - w.buf.Len()
		if len(p) <= remain {
			w.buf.Write(p)
		} else {
			w.buf.Write(p[:remain])
			w.truncated = true
		}
	} else if len(p) > 0 {
		w.truncated = true
	}
	return len(p), nil
}

func sanitizeGitStderr(s string) string {
	s = strings.TrimSpace(s)
	s = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r == '\t' {
			return ' '
		}
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}
