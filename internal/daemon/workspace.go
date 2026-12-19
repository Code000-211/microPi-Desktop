package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/MichaelKinsy/PiG/coding"
	chromahtml "github.com/alecthomas/chroma/v2/formatters/html"
	"github.com/alecthomas/chroma/v2/lexers"
	"github.com/alecthomas/chroma/v2/styles"
)

const maxEditableFileBytes = 2 * 1024 * 1024

// FileNode describes one entry in a workspace directory listing.
type FileNode struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	IsDir  bool   `json:"isDir"`
	Size   int64  `json:"size,omitempty"`
	Status string `json:"status,omitempty"` // git status short code ("M", "A", "?", "D")
}

// FSDirEntry describes one directory entry returned by GET /api/fs/list.
type FSDirEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
	IsGit bool   `json:"isGit"`
}

// DiffFile describes one changed file in a workspace or worktree.
type DiffFile struct {
	Path           string `json:"path"`
	Status         string `json:"status"`
	Added          int    `json:"added"`
	Removed        int    `json:"removed"`
	Patch          string `json:"patch"`
	Untracked      bool   `json:"untracked,omitempty"`
	Staged         bool   `json:"staged,omitempty"`
	Unstaged       bool   `json:"unstaged,omitempty"`
	IndexStatus    string `json:"indexStatus,omitempty"`
	WorktreeStatus string `json:"worktreeStatus,omitempty"`
}

type gitFileStatus struct {
	Status         string
	IndexStatus    string
	WorktreeStatus string
	Staged         bool
	Unstaged       bool
	Untracked      bool
}

func (s *Server) resolveWorkspaceRoot(r *http.Request) (Workspace, string, error) {
	id := r.PathValue("id")
	ws, ok := s.state.GetWorkspace(id)
	if !ok {
		return Workspace{}, "", errors.New("workspace not found")
	}
	root := ws.Path
	if wt := strings.TrimSpace(r.URL.Query().Get("worktree")); wt != "" {
		links, wtErr := cachedWorktreesForWorkspace(r.Context(), s.state, s.agentDir, ws, false)
		if wtErr != nil {
			return Workspace{}, "", wtErr
		}
		var matched *WorktreeLink
		for i := range links {
			if pathsEqual(links[i].Path, wt) {
				matched = &links[i]
				break
			}
		}
		if matched == nil {
			return Workspace{}, "", errors.New("unknown worktree for workspace")
		}
		root = matched.Path
	}
	return ws, root, nil
}

// safeSubpath ensures rel resolves strictly inside root (blocking path traversal and escaping symlinks).
func safeSubpath(root, rel string) (string, error) {
	cleanRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		cleanRoot = filepath.Clean(root)
	}
	target := filepath.Clean(filepath.Join(cleanRoot, rel))
	if !isWithinRoot(cleanRoot, target) {
		return "", errors.New("path escapes workspace root")
	}
	if realTarget, err := filepath.EvalSymlinks(target); err == nil {
		if !isWithinRoot(cleanRoot, realTarget) {
			return "", errors.New("symlink escapes workspace root")
		}
		return realTarget, nil
	}
	// When target does not exist yet (e.g., creating a new file), verify the nearest existing ancestor
	// does not resolve outside cleanRoot via a symlinked directory.
	for probe := filepath.Dir(target); probe != cleanRoot && len(probe) > len(cleanRoot); probe = filepath.Dir(probe) {
		if realProbe, err := filepath.EvalSymlinks(probe); err == nil {
			if !isWithinRoot(cleanRoot, realProbe) {
				return "", errors.New("symlink escapes workspace root")
			}
			break
		}
	}
	return target, nil
}

func isWithinRoot(cleanRoot, candidate string) bool {
	return candidate == cleanRoot || strings.HasPrefix(candidate, cleanRoot+string(filepath.Separator))
}

func (s *Server) handleFSList(w http.ResponseWriter, r *http.Request) {
	home, _ := os.UserHomeDir()
	if home != "" {
		home = filepath.Clean(home)
	}
	rawPath := strings.TrimSpace(r.URL.Query().Get("path"))
	var target string
	switch {
	case rawPath == "" || rawPath == "~":
		if home != "" {
			target = home
		} else {
			target = "/"
		}
	case strings.HasPrefix(rawPath, "~/") || strings.HasPrefix(rawPath, "~"+string(filepath.Separator)):
		if home == "" {
			writeError(w, http.StatusBadRequest, "home directory unavailable")
			return
		}
		target = filepath.Join(home, rawPath[2:])
	default:
		target = rawPath
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	abs = filepath.Clean(abs)
	info, err := os.Stat(abs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !info.IsDir() {
		writeError(w, http.StatusBadRequest, "path is not a directory")
		return
	}
	dirEntries, err := os.ReadDir(abs)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	showHidden := r.URL.Query().Get("showHidden") == "1" || strings.EqualFold(r.URL.Query().Get("showHidden"), "true")
	entries := make([]FSDirEntry, 0, len(dirEntries))
	for _, entry := range dirEntries {
		name := entry.Name()
		if !showHidden && strings.HasPrefix(name, ".") {
			continue
		}
		fullPath := filepath.Join(abs, name)
		isDir := entry.IsDir()
		if !isDir && entry.Type()&os.ModeSymlink != 0 {
			targetInfo, statErr := os.Stat(fullPath)
			if statErr != nil {
				continue
			}
			isDir = targetInfo.IsDir()
		}
		if !isDir {
			continue
		}
		_, gitErr := os.Stat(filepath.Join(fullPath, ".git"))
		entries = append(entries, FSDirEntry{
			Name:  name,
			Path:  fullPath,
			IsDir: true,
			IsGit: gitErr == nil,
		})
	}
	slices.SortFunc(entries, func(a, b FSDirEntry) int {
		if c := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return strings.Compare(a.Name, b.Name)
	})
	parent := filepath.Dir(abs)
	if parent == abs {
		parent = ""
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":    abs,
		"parent":  parent,
		"home":    home,
		"entries": entries,
	})
}

func (s *Server) handleWorkspacesList(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true")
	snap := s.state.Snapshot()
	worktrees := make([]WorktreeLink, 0)
	for _, ws := range snap.Workspaces {
		if ws.Archived {
			continue
		}
		st, statErr := os.Stat(ws.Path)
		if statErr != nil || !st.IsDir() {
			continue
		}
		links, err := cachedWorktreesForWorkspace(r.Context(), s.state, s.agentDir, ws, refresh)
		if err != nil {
			continue
		}
		worktrees = append(worktrees, links...)
	}
	tombstones := snap.WorktreeTombstones
	if tombstones == nil {
		tombstones = []WorktreeTombstone{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"workspaces":         snap.Workspaces,
		"worktrees":          worktrees,
		"worktreeTombstones": tombstones,
	})
}

func (s *Server) handleWorkspacesAdd(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	ws, err := s.state.AddWorkspace(req.Path, req.Name)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, ws)
}

func (s *Server) handleWorkspacesPatch(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var patch WorkspacePatch
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	ws, found, err := s.state.UpdateWorkspace(id, patch)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}
	writeJSON(w, http.StatusOK, ws)
}

func (s *Server) handleWorkspacesDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	removed, err := s.state.RemoveWorkspace(id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !removed {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}
	invalidateWorktreeCache(s.state, id)
	writeJSON(w, http.StatusOK, map[string]any{"removed": true})
}

func (s *Server) handleWorktreeCreate(w http.ResponseWriter, r *http.Request) {
	ws, _, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var req struct {
		Branch     string `json:"branch"`
		BaseBranch string `json:"baseBranch"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	branch := strings.TrimSpace(req.Branch)
	if branch != "" {
		if err := validateGitRef(branch); err != nil {
			writeError(w, http.StatusBadRequest, "invalid branch name: "+err.Error())
			return
		}
	}
	base := strings.TrimSpace(req.BaseBranch)
	if base != "" {
		if err := validateGitRef(base); err != nil {
			writeError(w, http.StatusBadRequest, "invalid base branch name: "+err.Error())
			return
		}
	}

	gl := workspaceGitLock(ws.Path)
	gl.Lock()
	defer gl.Unlock()

	if !hasHeadCommit(r.Context(), ws.Path) {
		writeError(w, http.StatusBadRequest, "repository has no commits yet; create an initial commit before adding a worktree")
		return
	}
	if branch == "" {
		branch = allocateUniqueWorktreeBranch(r.Context(), ws.Path)
	}

	wtDir := allocateWorktreeDir(s.agentDir, ws.Path, branch)
	if err := os.MkdirAll(filepath.Dir(wtDir), 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	_, preBranchErr := runGit(r.Context(), ws.Path, "show-ref", "--verify", "--quiet", "refs/heads/"+branch)
	branchExistedBefore := preBranchErr == nil

	args := []string{"worktree", "add", "-b", branch, wtDir}
	if base != "" {
		args = append(args, base)
	}
	if out, err := runGit(r.Context(), ws.Path, args...); err != nil {
		if !branchExistedBefore {
			_, _ = runGit(context.Background(), ws.Path, "worktree", "remove", "--force", wtDir)
			_, _ = runGit(context.Background(), ws.Path, "branch", "-D", branch)
		}
		writeError(w, http.StatusBadRequest, fmt.Sprintf("git worktree add failed: %s", strings.TrimSpace(out)))
		return
	}
	link := WorktreeLink{
		WorkspaceID: ws.ID,
		Branch:      branch,
		BaseBranch:  base,
		Path:        wtDir,
		CreatedAt:   time.Now().UTC(),
	}
	if err := s.state.RecordWorktree(link); err != nil {
		_, _ = runGit(context.Background(), ws.Path, "worktree", "remove", "--force", wtDir)
		if !branchExistedBefore {
			_, _ = runGit(context.Background(), ws.Path, "branch", "-D", branch)
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	invalidateWorktreeCache(s.state, ws.ID)
	writeJSON(w, http.StatusCreated, link)
}

func (s *Server) handleWorktreeRemove(w http.ResponseWriter, r *http.Request) {
	ws, _, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var req struct {
		Path         string `json:"path"`
		Force        bool   `json:"force"`
		DeleteBranch bool   `json:"deleteBranch"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}

	gl := workspaceGitLock(ws.Path)
	gl.Lock()
	defer gl.Unlock()

	links, wtErr := cachedWorktreesForWorkspaceLocked(r.Context(), s.state, s.agentDir, ws, true)
	if wtErr != nil {
		writeError(w, http.StatusBadRequest, wtErr.Error())
		return
	}
	var matched *WorktreeLink
	for i := range links {
		if pathsEqual(links[i].Path, req.Path) {
			matched = &links[i]
			break
		}
	}
	if matched == nil {
		writeError(w, http.StatusBadRequest, "unknown worktree for workspace")
		return
	}
	cleanWT := matched.Path

	if s.hub.HasRunningCWD(cleanWT) {
		writeErrorCode(w, http.StatusConflict, "session_running", "cannot delete worktree while a session in it is running")
		return
	}
	if !req.Force {
		if st, statErr := os.Stat(cleanWT); statErr == nil && st.IsDir() {
			if dirty := worktreeDirtyCount(r.Context(), cleanWT); dirty > 0 {
				writeJSON(w, http.StatusConflict, map[string]any{
					"error":      "worktree has uncommitted changes",
					"code":       "worktree_dirty",
					"dirtyCount": dirty,
				})
				return
			}
		}
	}

	listedIDs, _ := s.hub.ListIDsByCWD(cleanWT)

	_, wtStatErr := os.Stat(cleanWT)
	if errors.Is(wtStatErr, os.ErrNotExist) && matched.Prunable {
		if out, rmErr := runGit(r.Context(), ws.Path, "worktree", "prune"); rmErr != nil {
			writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
			return
		}
	} else {
		args := []string{"worktree", "remove"}
		if req.Force {
			args = append(args, "--force")
		}
		args = append(args, cleanWT)
		if out, rmErr := runGit(r.Context(), ws.Path, args...); rmErr != nil {
			writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
			return
		}
	}

	closedIDs := s.hub.CloseByCWD(cleanWT)
	archivedIDs := mergeUniqueIDs(closedIDs, listedIDs)

	branchDeleted := false
	branchDeleteError := ""
	if req.DeleteBranch && matched.Branch != "" && !matched.Detached {
		flag := "-d"
		if req.Force {
			flag = "-D"
		}
		if bOut, bErr := runGit(r.Context(), ws.Path, "branch", flag, matched.Branch); bErr != nil {
			branchDeleteError = strings.TrimSpace(bOut)
		} else {
			branchDeleted = true
		}
	}

	_ = s.state.RemoveWorktreeRecord(cleanWT)
	_ = s.state.RecordWorktreeTombstone(WorktreeTombstone{
		WorkspaceID: ws.ID,
		Branch:      matched.Branch,
		Path:        cleanWT,
		DeletedAt:   time.Now().UTC(),
	})
	invalidateWorktreeCache(s.state, ws.ID)
	_ = s.state.ArchiveSessions(archivedIDs)

	resp := map[string]any{
		"removed":            true,
		"archivedSessionIds": archivedIDs,
		"branchDeleted":      branchDeleted,
	}
	if branchDeleteError != "" {
		resp["branchDeleteError"] = branchDeleteError
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleWorkspaceTree(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	rel := strings.TrimSpace(r.URL.Query().Get("path"))
	dir, err := safeSubpath(root, rel)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	statusMap := gitStatusMap(r.Context(), root)
	nodes := make([]FileNode, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if name == ".git" || name == ".wt" || name == "node_modules" {
			continue
		}
		relPath := name
		if rel != "" {
			relPath = filepath.ToSlash(filepath.Join(rel, name))
		}
		var size int64
		if !entry.IsDir() {
			if info, err := entry.Info(); err == nil {
				size = info.Size()
			}
		}
		nodes = append(nodes, FileNode{
			Name:   name,
			Path:   relPath,
			IsDir:  entry.IsDir(),
			Size:   size,
			Status: statusMap[relPath].Status,
		})
	}
	slices.SortFunc(nodes, func(a, b FileNode) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	writeJSON(w, http.StatusOK, map[string]any{"path": rel, "entries": nodes})
}

func (s *Server) handleWorkspaceFileGet(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	rel := strings.TrimSpace(r.URL.Query().Get("path"))
	if rel == "" {
		writeError(w, http.StatusBadRequest, "path query parameter is required")
		return
	}
	full, err := safeSubpath(root, rel)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	info, err := os.Stat(full)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if info.IsDir() {
		writeError(w, http.StatusBadRequest, "path is a directory")
		return
	}
	if info.Size() > maxEditableFileBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "file exceeds 2 MiB limit")
		return
	}
	raw, err := os.ReadFile(full)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	resp := map[string]any{
		"path":    rel,
		"content": string(raw),
		"size":    len(raw),
	}
	if r.URL.Query().Get("highlight") == "1" {
		resp["highlightedHtml"] = highlightWithChroma(rel, string(raw))
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleWorkspaceFilePut(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var req struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	if strings.TrimSpace(req.Path) == "" {
		writeError(w, http.StatusBadRequest, "path is required")
		return
	}
	if len(req.Content) > maxEditableFileBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "file exceeds 2 MiB limit")
		return
	}
	for _, seg := range strings.Split(filepath.ToSlash(filepath.Clean(req.Path)), "/") {
		if seg == ".git" {
			writeError(w, http.StatusBadRequest, "writing inside .git is not allowed")
			return
		}
	}
	full, err := safeSubpath(root, req.Path)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := os.WriteFile(full, []byte(req.Content), 0o644); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"saved": true, "path": req.Path})
}

func (s *Server) handleWorkspaceDiff(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if !isGitRepo(r.Context(), root) {
		writeJSON(w, http.StatusOK, map[string]any{
			"isGit":  false,
			"branch": "",
			"files":  []DiffFile{},
		})
		return
	}
	statusMap := gitStatusMap(r.Context(), root)
	var patchOut string
	if hasHeadCommit(r.Context(), root) {
		patchOut, _ = runGit(r.Context(), root, "-c", "core.quotepath=false", "diff", "--no-color", "--unified=3", "HEAD")
	} else {
		// Unborn HEAD: diff against the empty tree so staged and staged+modified files remain visible.
		if emptyTree, err := runGit(r.Context(), root, "hash-object", "-t", "tree", "/dev/null"); err == nil && strings.TrimSpace(emptyTree) != "" {
			patchOut, _ = runGit(r.Context(), root, "-c", "core.quotepath=false", "diff", "--no-color", "--unified=3", strings.TrimSpace(emptyTree))
		} else {
			patchOut, _ = runGit(r.Context(), root, "-c", "core.quotepath=false", "diff", "--no-color", "--unified=3", "--cached")
		}
	}
	files := splitUnifiedDiff(patchOut, statusMap)
	if files == nil {
		files = []DiffFile{}
	}
	seen := make(map[string]bool, len(files))
	for _, f := range files {
		seen[f.Path] = true
	}

	// Append untracked files and any staged-only entries missed by working-tree diff.
	for path, st := range statusMap {
		if st.Untracked {
			full, err := safeSubpath(root, path)
			if err != nil {
				continue
			}
			info, err := os.Stat(full)
			if err != nil || info.IsDir() || info.Size() > 256*1024 {
				continue
			}
			raw, err := os.ReadFile(full)
			if err != nil {
				continue
			}
			lines := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
			var b strings.Builder
			fmt.Fprintf(&b, "@@ -0,0 +1,%d @@\n", len(lines))
			for _, line := range lines {
				b.WriteByte('+')
				b.WriteString(line)
				b.WriteByte('\n')
			}
			files = append(files, DiffFile{
				Path:           path,
				Status:         "A",
				Added:          len(lines),
				Patch:          b.String(),
				Untracked:      true,
				Staged:         false,
				Unstaged:       true,
				WorktreeStatus: "?",
			})
			continue
		}
		if seen[path] {
			continue
		}
		if st.Staged {
			stagedPatch, _ := runGit(r.Context(), root, "-c", "core.quotepath=false", "diff", "--no-color", "--unified=3", "--cached", "--", path)
			parsed := splitUnifiedDiff(stagedPatch, statusMap)
			if len(parsed) > 0 {
				files = append(files, parsed...)
				continue
			}
		}
		files = append(files, DiffFile{
			Path:           path,
			Status:         st.Status,
			Staged:         st.Staged,
			Unstaged:       st.Unstaged,
			IndexStatus:    st.IndexStatus,
			WorktreeStatus: st.WorktreeStatus,
		})
	}
	slices.SortFunc(files, func(a, b DiffFile) int { return strings.Compare(a.Path, b.Path) })
	writeJSON(w, http.StatusOK, map[string]any{
		"isGit":  true,
		"branch": gitBranch(r.Context(), root),
		"files":  files,
	})
}

func decodeOptionalJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	err := json.NewDecoder(r.Body).Decode(dst)
	if errors.Is(err, io.EOF) {
		return nil
	}
	return err
}

func hasHeadCommit(ctx context.Context, root string) bool {
	_, err := runGit(ctx, root, "rev-parse", "--verify", "HEAD")
	return err == nil
}

func validateGitPaths(root string, paths []string) ([]string, error) {
	cleanRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		cleanRoot = filepath.Clean(root)
	}
	seen := make(map[string]bool, len(paths))
	relPaths := make([]string, 0, len(paths))
	for _, p := range paths {
		if strings.TrimSpace(p) == "" || strings.ContainsRune(p, 0) || filepath.IsAbs(p) {
			return nil, errors.New("invalid relative path")
		}
		full, err := safeSubpath(root, p)
		if err != nil {
			return nil, err
		}
		if full == cleanRoot {
			return nil, errors.New("path must refer to a file inside workspace")
		}
		rel, err := filepath.Rel(cleanRoot, full)
		if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
			return nil, errors.New("path escapes workspace root")
		}
		slashed := filepath.ToSlash(rel)
		if slices.Contains(strings.Split(slashed, "/"), ".git") {
			return nil, errors.New("path inside .git is not allowed")
		}
		if !seen[slashed] {
			seen[slashed] = true
			relPaths = append(relPaths, slashed)
		}
	}
	return relPaths, nil
}

func validateGitRef(name string) error {
	if name == "" {
		return errors.New("git ref is required")
	}
	if strings.HasPrefix(name, "-") {
		return errors.New("git ref must not start with '-'")
	}
	if strings.HasPrefix(name, "+") {
		return errors.New("git ref must not start with '+'")
	}
	for _, r := range name {
		if r <= 0x20 || r == 0x7f {
			return errors.New("git ref contains invalid whitespace or control characters")
		}
	}
	if strings.ContainsAny(name, "~^:?*[\\") ||
		strings.Contains(name, "..") ||
		strings.Contains(name, "@{") ||
		strings.HasPrefix(name, "/") ||
		strings.HasSuffix(name, "/") ||
		strings.HasSuffix(name, ".") ||
		strings.HasSuffix(name, ".lock") {
		return errors.New("invalid git ref name")
	}
	return nil
}

func (s *Server) handleWorkspaceGitStage(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if !isGitRepo(r.Context(), root) {
		writeError(w, http.StatusBadRequest, "not a git repository")
		return
	}
	var req struct {
		Paths []string `json:"paths"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	var (
		out    string
		gitErr error
	)
	if len(req.Paths) == 0 {
		out, gitErr = runGit(r.Context(), root, "add", "--all", "--", ".")
	} else {
		relPaths, vErr := validateGitPaths(root, req.Paths)
		if vErr != nil {
			writeError(w, http.StatusBadRequest, vErr.Error())
			return
		}
		args := append([]string{"add", "--"}, relPaths...)
		out, gitErr = runGit(r.Context(), root, args...)
	}
	if gitErr != nil {
		writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleWorkspaceGitUnstage(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if !isGitRepo(r.Context(), root) {
		writeError(w, http.StatusBadRequest, "not a git repository")
		return
	}
	var req struct {
		Paths []string `json:"paths"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	var relPaths []string
	if len(req.Paths) > 0 {
		relPaths, err = validateGitPaths(root, req.Paths)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	var (
		out    string
		gitErr error
	)
	if hasHeadCommit(r.Context(), root) {
		if len(relPaths) == 0 {
			out, gitErr = runGit(r.Context(), root, "reset", "HEAD", "--")
		} else {
			args := append([]string{"reset", "HEAD", "--"}, relPaths...)
			out, gitErr = runGit(r.Context(), root, args...)
		}
	} else {
		if len(relPaths) == 0 {
			out, gitErr = runGit(r.Context(), root, "rm", "--cached", "-r", "--ignore-unmatch", "--", ".")
		} else {
			args := append([]string{"rm", "--cached", "-r", "--ignore-unmatch", "--"}, relPaths...)
			out, gitErr = runGit(r.Context(), root, args...)
		}
	}
	if gitErr != nil {
		writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleWorkspaceGitDiscard(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if !isGitRepo(r.Context(), root) {
		writeError(w, http.StatusBadRequest, "not a git repository")
		return
	}
	var req struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	if len(req.Paths) == 0 {
		writeError(w, http.StatusBadRequest, "paths is required")
		return
	}
	relPaths, err := validateGitPaths(root, req.Paths)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	statusMap := gitStatusMap(r.Context(), root)
	hasHead := hasHeadCommit(r.Context(), root)
	discarded := make([]string, 0, len(relPaths))
	for _, rel := range relPaths {
		st, ok := statusMap[rel]
		inHead := false
		if hasHead {
			_, catErr := runGit(r.Context(), root, "cat-file", "-e", "HEAD:"+rel)
			inHead = catErr == nil
		}
		if inHead {
			if out, coErr := runGit(r.Context(), root, "checkout", "HEAD", "--", rel); coErr != nil {
				writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
				return
			}
		} else {
			if !ok || (!st.Untracked && !st.Staged) {
				writeError(w, http.StatusBadRequest, "path is not an untracked or staged file")
				return
			}
			if st.Staged {
				if out, rmErr := runGit(r.Context(), root, "rm", "--cached", "-f", "--ignore-unmatch", "--", rel); rmErr != nil {
					writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
					return
				}
			}
			full, subErr := safeSubpath(root, rel)
			if subErr != nil {
				writeError(w, http.StatusBadRequest, subErr.Error())
				return
			}
			if rmErr := os.RemoveAll(full); rmErr != nil {
				writeError(w, http.StatusInternalServerError, rmErr.Error())
				return
			}
		}
		discarded = append(discarded, rel)
	}
	writeJSON(w, http.StatusOK, map[string]any{"discarded": discarded})
}

func (s *Server) handleWorkspaceGitCommit(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if !isGitRepo(r.Context(), root) {
		writeError(w, http.StatusBadRequest, "not a git repository")
		return
	}
	var req struct {
		Message    string   `json:"message"`
		Paths      []string `json:"paths"`
		StagedOnly bool     `json:"stagedOnly"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	msg := strings.TrimSpace(req.Message)
	if msg == "" {
		writeError(w, http.StatusBadRequest, "commit message is required")
		return
	}
	if !req.StagedOnly {
		if len(req.Paths) == 0 {
			if out, err := runGit(r.Context(), root, "add", "--all", "--", "."); err != nil {
				writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
				return
			}
		} else {
			relPaths, vErr := validateGitPaths(root, req.Paths)
			if vErr != nil {
				writeError(w, http.StatusBadRequest, vErr.Error())
				return
			}
			addArgs := append([]string{"add", "--"}, relPaths...)
			if out, err := runGit(r.Context(), root, addArgs...); err != nil {
				writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
				return
			}
		}
	}
	out, err := runGit(r.Context(), root, "commit", "-m", msg)
	if err != nil {
		writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"output": strings.TrimSpace(out)})
}

func (s *Server) handleWorkspaceGitMerge(w http.ResponseWriter, r *http.Request) {
	ws, ok := s.state.GetWorkspace(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}
	if !isGitRepo(r.Context(), ws.Path) {
		writeError(w, http.StatusBadRequest, "not a git repository")
		return
	}
	var req struct {
		WorktreePath   string `json:"worktreePath"`
		Branch         string `json:"branch"`
		TargetBranch   string `json:"targetBranch"`
		Squash         bool   `json:"squash"`
		DeleteWorktree bool   `json:"deleteWorktree"`
		DeleteBranch   bool   `json:"deleteBranch"`
		ForceDelete    bool   `json:"forceDelete"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}

	gl := workspaceGitLock(ws.Path)
	gl.Lock()
	defer gl.Unlock()

	var (
		sourceBranch string
		cleanWT      string
		matched      *WorktreeLink
	)
	if wt := strings.TrimSpace(req.WorktreePath); wt != "" {
		links, wtErr := cachedWorktreesForWorkspaceLocked(r.Context(), s.state, s.agentDir, ws, true)
		if wtErr != nil {
			writeError(w, http.StatusBadRequest, wtErr.Error())
			return
		}
		for i := range links {
			if pathsEqual(links[i].Path, wt) {
				matched = &links[i]
				break
			}
		}
		if matched == nil {
			writeError(w, http.StatusBadRequest, "unknown worktree for workspace")
			return
		}
		cleanWT = matched.Path
		sourceBranch = gitBranch(r.Context(), cleanWT)
		if sourceBranch == "" || sourceBranch == "HEAD" {
			writeError(w, http.StatusBadRequest, "cannot merge detached HEAD worktree")
			return
		}
	} else {
		sourceBranch = strings.TrimSpace(req.Branch)
	}
	if sourceBranch == "" {
		writeError(w, http.StatusBadRequest, "source branch or worktreePath is required")
		return
	}
	if err := validateGitRef(sourceBranch); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if s.hub.HasRunningCWD(ws.Path) {
		writeErrorCode(w, http.StatusConflict, "session_running", "cannot merge while a session in the main repository is running")
		return
	}
	if req.DeleteWorktree && cleanWT != "" && s.hub.HasRunningCWD(cleanWT) {
		writeErrorCode(w, http.StatusConflict, "session_running", "cannot delete worktree while a session in it is running")
		return
	}
	if req.DeleteWorktree && cleanWT != "" && !req.ForceDelete {
		if st, statErr := os.Stat(cleanWT); statErr == nil && st.IsDir() {
			if dirty := worktreeDirtyCount(r.Context(), cleanWT); dirty > 0 {
				writeJSON(w, http.StatusConflict, map[string]any{
					"error":      "worktree has uncommitted changes",
					"code":       "worktree_dirty",
					"dirtyCount": dirty,
				})
				return
			}
		}
	}

	currentBranch := gitBranch(r.Context(), ws.Path)
	targetBranch := strings.TrimSpace(req.TargetBranch)
	if targetBranch == "" {
		targetBranch = currentBranch
	}
	if targetBranch == "" || targetBranch == "HEAD" {
		writeError(w, http.StatusBadRequest, "cannot merge into detached HEAD; specify a target branch")
		return
	}
	if err := validateGitRef(targetBranch); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if sourceBranch == targetBranch {
		writeError(w, http.StatusBadRequest, "source and target branches must differ")
		return
	}
	if targetBranch != currentBranch {
		if out, err := runGit(r.Context(), ws.Path, "checkout", targetBranch); err != nil {
			writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
			return
		}
		invalidateWorktreeCache(s.state, ws.ID)
	}

	var args []string
	if req.Squash {
		args = []string{"merge", "--squash", sourceBranch}
	} else {
		args = []string{"merge", "--no-edit", sourceBranch}
	}
	out, mergeErr := runGit(r.Context(), ws.Path, args...)
	if mergeErr != nil {
		confOut, _ := runGit(r.Context(), ws.Path, "diff", "--name-only", "--diff-filter=U")
		var conflicts []string
		for line := range strings.SplitSeq(confOut, "\n") {
			if trimmed := strings.TrimSpace(line); trimmed != "" {
				conflicts = append(conflicts, trimmed)
			}
		}
		if len(conflicts) > 0 {
			if _, abortErr := runGit(r.Context(), ws.Path, "merge", "--abort"); abortErr != nil {
				_, _ = runGit(r.Context(), ws.Path, "reset", "--merge")
			}
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":     "merge conflict",
				"code":      "merge_conflict",
				"conflicts": conflicts,
			})
			return
		}
		_, _ = runGit(r.Context(), ws.Path, "merge", "--abort")
		writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
		return
	}

	if req.Squash {
		if _, stagedErr := runGit(r.Context(), ws.Path, "diff", "--cached", "--quiet"); stagedErr != nil {
			commitOut, commitErr := runGit(r.Context(), ws.Path, "commit", "-m", fmt.Sprintf("Merge %s (squash)", sourceBranch))
			if commitErr != nil {
				writeError(w, http.StatusBadRequest, strings.TrimSpace(commitOut))
				return
			}
			if strings.TrimSpace(commitOut) != "" {
				out = strings.TrimSpace(out) + "\n" + strings.TrimSpace(commitOut)
			}
		}
	}
	resp := map[string]any{
		"merged":       true,
		"sourceBranch": sourceBranch,
		"targetBranch": targetBranch,
		"output":       strings.TrimSpace(out),
	}
	if req.DeleteWorktree && cleanWT != "" {
		listedIDs, _ := s.hub.ListIDsByCWD(cleanWT)
		var rmOut string
		var rmErr error
		_, wtStatErr := os.Stat(cleanWT)
		if errors.Is(wtStatErr, os.ErrNotExist) && matched != nil && matched.Prunable {
			rmOut, rmErr = runGit(r.Context(), ws.Path, "worktree", "prune")
		} else {
			rmArgs := []string{"worktree", "remove"}
			if req.ForceDelete {
				rmArgs = append(rmArgs, "--force")
			}
			rmArgs = append(rmArgs, cleanWT)
			rmOut, rmErr = runGit(r.Context(), ws.Path, rmArgs...)
		}
		if rmErr != nil {
			resp["worktreeDeleted"] = false
			resp["worktreeRemoveError"] = strings.TrimSpace(rmOut)
			resp["archivedSessionIds"] = []string{}
			resp["branchDeleted"] = false
			writeJSON(w, http.StatusOK, resp)
			return
		}
		closedIDs := s.hub.CloseByCWD(cleanWT)
		archivedIDs := mergeUniqueIDs(closedIDs, listedIDs)
		_ = s.state.RemoveWorktreeRecord(cleanWT)
		_ = s.state.RecordWorktreeTombstone(WorktreeTombstone{
			WorkspaceID: ws.ID,
			Branch:      sourceBranch,
			Path:        cleanWT,
			DeletedAt:   time.Now().UTC(),
		})
		invalidateWorktreeCache(s.state, ws.ID)
		_ = s.state.ArchiveSessions(archivedIDs)

		branchDeleted := false
		branchDeleteError := ""
		if req.DeleteBranch {
			flag := "-d"
			if req.ForceDelete || req.Squash {
				flag = "-D"
			}
			if bOut, bErr := runGit(r.Context(), ws.Path, "branch", flag, sourceBranch); bErr != nil {
				branchDeleteError = strings.TrimSpace(bOut)
			} else {
				branchDeleted = true
			}
		}
		resp["worktreeDeleted"] = true
		resp["worktreeRemoveError"] = ""
		resp["archivedSessionIds"] = archivedIDs
		resp["branchDeleted"] = branchDeleted
		if branchDeleteError != "" {
			resp["branchDeleteError"] = branchDeleteError
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleWorkspaceGitPush(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if !isGitRepo(r.Context(), root) {
		writeError(w, http.StatusBadRequest, "not a git repository")
		return
	}
	var req struct {
		Remote      string `json:"remote"`
		Branch      string `json:"branch"`
		SetUpstream bool   `json:"setUpstream"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	branch := strings.TrimSpace(req.Branch)
	if branch == "" {
		branch = gitBranch(r.Context(), root)
	}
	if branch == "" || branch == "HEAD" {
		writeError(w, http.StatusBadRequest, "cannot determine branch to push")
		return
	}
	if err := validateGitRef(branch); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	remote := strings.TrimSpace(req.Remote)
	if remote == "" {
		if cfgRemote, cfgErr := runGit(r.Context(), root, "config", "--get", "branch."+branch+".remote"); cfgErr == nil && strings.TrimSpace(cfgRemote) != "" {
			remote = strings.TrimSpace(cfgRemote)
		} else {
			remote = "origin"
		}
	}
	if err := validateGitRef(remote); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	args := []string{"push"}
	if req.SetUpstream {
		args = append(args, "-u")
	}
	args = append(args, "--", remote, branch)
	out, pushErr := runGit(r.Context(), root, args...)
	if pushErr != nil {
		writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"output": strings.TrimSpace(out),
		"remote": remote,
		"branch": branch,
	})
}

func (s *Server) handleWorkspaceSearch(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusOK, map[string]any{"hits": []coding.ProjectSearchHit{}, "ready": true})
		return
	}
	hits, ready := coding.SearchProject(r.Context(), root, q, 15, 2*time.Second)
	if hits == nil {
		hits = []coding.ProjectSearchHit{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"hits": hits, "ready": ready})
}

func runGit(ctx context.Context, cwd string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = cwd
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func isGitRepo(ctx context.Context, root string) bool {
	out, err := runGit(ctx, root, "rev-parse", "--is-inside-work-tree")
	return err == nil && strings.TrimSpace(out) == "true"
}

func gitBranch(ctx context.Context, root string) string {
	if out, err := runGit(ctx, root, "rev-parse", "--abbrev-ref", "HEAD"); err == nil {
		return strings.TrimSpace(out)
	}
	if out, err := runGit(ctx, root, "symbolic-ref", "--short", "HEAD"); err == nil {
		return strings.TrimSpace(out)
	}
	return ""
}

func gitStatusMap(ctx context.Context, root string) map[string]gitFileStatus {
	out, err := runGit(ctx, root, "status", "--porcelain=v1", "-uall", "-z")
	res := make(map[string]gitFileStatus)
	if err != nil {
		return res
	}
	tokens := strings.Split(out, "\x00")
	for i := 0; i < len(tokens); i++ {
		entry := tokens[i]
		if len(entry) < 4 {
			continue
		}
		x, y := entry[0], entry[1]
		path := entry[3:]
		if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
			i++
		}
		if x == '?' && y == '?' {
			res[path] = gitFileStatus{
				Status:         "?",
				WorktreeStatus: "?",
				Staged:         false,
				Unstaged:       true,
				Untracked:      true,
			}
			continue
		}
		idx := ""
		if x != ' ' {
			idx = string(x)
		}
		wt := ""
		if y != ' ' {
			wt = string(y)
		}
		summary := idx
		if summary == "" {
			summary = wt
		}
		res[path] = gitFileStatus{
			Status:         summary,
			IndexStatus:    idx,
			WorktreeStatus: wt,
			Staged:         x != ' ' && x != '!',
			Unstaged:       y != ' ' && y != '!',
		}
	}
	return res
}

func splitUnifiedDiff(raw string, statusMap map[string]gitFileStatus) []DiffFile {
	var files []DiffFile
	var cur *DiffFile
	var buf strings.Builder
	flush := func() {
		if cur != nil {
			cur.Patch = buf.String()
			files = append(files, *cur)
		}
		buf.Reset()
	}
	for line := range strings.SplitSeq(raw, "\n") {
		if strings.HasPrefix(line, "diff --git ") {
			flush()
			path := ""
			if idx := strings.LastIndex(line, " b/"); idx >= 0 {
				path = line[idx+3:]
			}
			st := statusMap[path]
			summary := st.Status
			if summary == "" {
				summary = "M"
			}
			cur = &DiffFile{
				Path:           path,
				Status:         summary,
				Staged:         st.Staged,
				Unstaged:       st.Unstaged,
				IndexStatus:    st.IndexStatus,
				WorktreeStatus: st.WorktreeStatus,
			}
			continue
		}
		if cur == nil {
			continue
		}
		if strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++") {
			cur.Added++
		} else if strings.HasPrefix(line, "-") && !strings.HasPrefix(line, "---") {
			cur.Removed++
		}
		buf.WriteString(line)
		buf.WriteByte('\n')
	}
	flush()
	return files
}

func highlightWithChroma(filename, content string) string {
	lexer := lexers.Match(filename)
	if lexer == nil {
		lexer = lexers.Fallback
	}
	it, err := lexer.Tokenise(nil, content)
	if err != nil {
		return ""
	}
	var buf bytes.Buffer
	formatter := chromahtml.New(chromahtml.WithClasses(true), chromahtml.PreventSurroundingPre(true))
	if err := formatter.Format(&buf, styles.Fallback, it); err != nil {
		return ""
	}
	return buf.String()
}

func sanitizeSlug(branch string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(branch) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_':
			b.WriteRune(r)
		case r == '/' || r == ' ' || r == '.':
			b.WriteByte('-')
		}
	}
	s := strings.Trim(b.String(), "-")
	if s == "" {
		return "worktree"
	}
	return s
}

// GitCommitSummary describes one recent commit returned by GET /api/workspaces/{id}/git/log.
type GitCommitSummary struct {
	Hash         string `json:"hash"`
	ShortHash    string `json:"shortHash"`
	Subject      string `json:"subject"`
	Author       string `json:"author"`
	RelativeTime string `json:"relativeTime"`
}

// GitBranchSummary describes one local branch returned by GET /api/workspaces/{id}/git/branches.
type GitBranchSummary struct {
	Name               string `json:"name"`
	Current            bool   `json:"current"`
	CheckedOutWorktree string `json:"checkedOutWorktree,omitempty"`
}

var skipWalkDirs = map[string]bool{
	".git":         true,
	".wt":          true,
	"node_modules": true,
	"dist":         true,
	"build":        true,
	"target":       true,
	"vendor":       true,
	".venv":        true,
	"__pycache__":  true,
	".next":        true,
}

func listWorkspaceFiles(ctx context.Context, root string, maxScan int) []string {
	if isGitRepo(ctx, root) {
		if out, err := runGit(ctx, root, "-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"); err == nil {
			var files []string
			for tok := range strings.SplitSeq(out, "\x00") {
				if tok == "" {
					continue
				}
				files = append(files, filepath.ToSlash(tok))
				if len(files) >= maxScan {
					break
				}
			}
			return files
		}
	}
	var files []string
	errLimit := errors.New("limit reached")
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if p != root && skipWalkDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		rel, relErr := filepath.Rel(root, p)
		if relErr != nil || rel == "." {
			return nil
		}
		files = append(files, filepath.ToSlash(rel))
		if len(files) >= maxScan {
			return errLimit
		}
		return nil
	})
	return files
}

func fuzzyFileScore(path, q string) int {
	if q == "" {
		return 1
	}
	lower := strings.ToLower(path)
	base := lower
	if idx := strings.LastIndexByte(lower, '/'); idx >= 0 {
		base = lower[idx+1:]
	}
	if strings.HasPrefix(base, q) {
		return 400 - len(path)
	}
	if strings.Contains(base, q) {
		return 300 - len(path)
	}
	if strings.Contains(lower, q) {
		return 200 - len(path)
	}
	// Subsequence match on full lowercase path
	qi := 0
	for i := 0; i < len(lower) && qi < len(q); i++ {
		if lower[i] == q[qi] {
			qi++
		}
	}
	if qi == len(q) {
		return 100 - len(path)
	}
	return 0
}

func (s *Server) handleWorkspaceFilesList(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	limit := 80
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, parseErr := strconv.Atoi(raw); parseErr == nil && n > 0 {
			limit = min(n, 500)
		}
	}
	all := listWorkspaceFiles(r.Context(), root, 5000)
	type scored struct {
		path  string
		score int
	}
	matches := make([]scored, 0, min(len(all), limit))
	for _, p := range all {
		sc := fuzzyFileScore(p, q)
		if sc > 0 {
			matches = append(matches, scored{path: p, score: sc})
		}
	}
	slices.SortFunc(matches, func(a, b scored) int {
		if a.score != b.score {
			return b.score - a.score
		}
		return strings.Compare(a.path, b.path)
	})
	if len(matches) > limit {
		matches = matches[:limit]
	}
	out := make([]string, len(matches))
	for i, m := range matches {
		out[i] = m.path
	}
	writeJSON(w, http.StatusOK, map[string]any{"files": out})
}

func (s *Server) handleWorkspaceGitLog(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if !isGitRepo(r.Context(), root) || !hasHeadCommit(r.Context(), root) {
		writeJSON(w, http.StatusOK, map[string]any{"commits": []GitCommitSummary{}})
		return
	}
	limit := 15
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, parseErr := strconv.Atoi(raw); parseErr == nil && n > 0 {
			limit = min(n, 50)
		}
	}
	out, err := runGit(r.Context(), root, "log", "-n", strconv.Itoa(limit), "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ar")
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"commits": []GitCommitSummary{}})
		return
	}
	commits := make([]GitCommitSummary, 0, limit)
	for line := range strings.SplitSeq(strings.TrimSpace(out), "\n") {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\x1f")
		if len(parts) < 5 {
			continue
		}
		commits = append(commits, GitCommitSummary{
			Hash:         parts[0],
			ShortHash:    parts[1],
			Subject:      parts[2],
			Author:       parts[3],
			RelativeTime: parts[4],
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"commits": commits})
}

func (s *Server) handleWorkspaceGitBranches(w http.ResponseWriter, r *http.Request) {
	ws, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if !isGitRepo(r.Context(), root) {
		writeJSON(w, http.StatusOK, map[string]any{"current": "", "branches": []GitBranchSummary{}})
		return
	}
	checkedOut := make(map[string]string)
	if !pathsEqual(ws.Path, root) {
		if mainBranch := gitBranch(r.Context(), ws.Path); mainBranch != "" && mainBranch != "HEAD" {
			checkedOut[mainBranch] = ws.Path
		}
	}
	if wts, wtErr := cachedWorktreesForWorkspace(r.Context(), s.state, s.agentDir, ws, false); wtErr == nil {
		for _, wt := range wts {
			if wt.Prunable || wt.Detached || wt.Branch == "" || pathsEqual(wt.Path, root) {
				continue
			}
			checkedOut[wt.Branch] = wt.Path
		}
	}
	current := gitBranch(r.Context(), root)
	out, err := runGit(r.Context(), root, "branch", "--format=%(HEAD)\t%(refname:short)")
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"current": current, "branches": []GitBranchSummary{}})
		return
	}
	branches := make([]GitBranchSummary, 0)
	for line := range strings.SplitSeq(strings.Trim(out, "\r\n"), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 2)
		if len(parts) < 2 {
			continue
		}
		name := strings.TrimSpace(parts[1])
		if name == "" || strings.HasPrefix(name, "wt/sub-") {
			continue
		}
		headMark := strings.TrimSpace(parts[0])
		checkedOutWT := checkedOut[name]
		if checkedOutWT == "" && headMark == "+" {
			checkedOutWT = "another worktree"
		}
		branches = append(branches, GitBranchSummary{
			Name:               name,
			Current:            headMark == "*",
			CheckedOutWorktree: checkedOutWT,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"current":  current,
		"branches": branches,
	})
}

func (s *Server) handleWorkspaceGitCheckout(w http.ResponseWriter, r *http.Request) {
	ws, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	gl := workspaceGitLock(ws.Path)
	gl.Lock()
	defer gl.Unlock()

	if !isGitRepo(r.Context(), root) {
		writeError(w, http.StatusBadRequest, "workspace is not a git repository")
		return
	}
	if s.hub.HasRunningCWD(root) {
		writeErrorCode(w, http.StatusConflict, "session_running", "cannot switch branch while a session is running")
		return
	}
	var req struct {
		Branch string `json:"branch"`
		Create bool   `json:"create"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	branch := strings.TrimSpace(req.Branch)
	if err := validateGitRef(branch); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var args []string
	if req.Create {
		args = []string{"checkout", "-b", branch}
	} else {
		args = []string{"checkout", branch}
	}
	if out, err := runGit(r.Context(), root, args...); err != nil {
		msg := strings.TrimSpace(out)
		if msg == "" {
			msg = err.Error()
		}
		writeError(w, http.StatusBadRequest, msg)
		return
	}
	invalidateWorktreeCache(s.state, ws.ID)
	writeJSON(w, http.StatusOK, map[string]any{"branch": gitBranch(r.Context(), root)})
}

func mergeUniqueIDs(groups ...[]string) []string {
	seen := make(map[string]bool)
	out := make([]string, 0)
	for _, g := range groups {
		for _, id := range g {
			if id != "" && !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out
}
