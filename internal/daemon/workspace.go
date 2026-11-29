package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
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

// DiffFile describes one changed file in a workspace or worktree.
type DiffFile struct {
	Path      string `json:"path"`
	Status    string `json:"status"`
	Added     int    `json:"added"`
	Removed   int    `json:"removed"`
	Patch     string `json:"patch"`
	Untracked bool   `json:"untracked,omitempty"`
}

func (s *Server) resolveWorkspaceRoot(r *http.Request) (Workspace, string, error) {
	id := r.PathValue("id")
	ws, ok := s.state.GetWorkspace(id)
	if !ok {
		return Workspace{}, "", errors.New("workspace not found")
	}
	root := ws.Path
	if wt := strings.TrimSpace(r.URL.Query().Get("worktree")); wt != "" {
		cleanWT := filepath.Clean(wt)
		allowed := false
		for _, link := range s.state.Snapshot().Worktrees {
			if link.WorkspaceID == ws.ID && filepath.Clean(link.Path) == cleanWT {
				allowed = true
				break
			}
		}
		if !allowed {
			return Workspace{}, "", errors.New("unknown worktree for workspace")
		}
		root = cleanWT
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

func (s *Server) handleWorkspacesList(w http.ResponseWriter, _ *http.Request) {
	snap := s.state.Snapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"workspaces": snap.Workspaces,
		"worktrees":  snap.Worktrees,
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
	if branch == "" {
		branch = "wt/" + time.Now().Format("20060102-150405")
	}
	slug := sanitizeSlug(branch)
	wtDir := filepath.Join(ws.Path, ".wt", slug)
	if err := os.MkdirAll(filepath.Dir(wtDir), 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	args := []string{"worktree", "add", "-b", branch, wtDir}
	if base := strings.TrimSpace(req.BaseBranch); base != "" {
		args = append(args, base)
	}
	if out, err := runGit(r.Context(), ws.Path, args...); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Sprintf("git worktree add failed: %s", strings.TrimSpace(out)))
		return
	}
	link := WorktreeLink{
		WorkspaceID: ws.ID,
		Branch:      branch,
		BaseBranch:  strings.TrimSpace(req.BaseBranch),
		Path:        wtDir,
		CreatedAt:   time.Now().UTC(),
	}
	if err := s.state.RecordWorktree(link); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, link)
}

func (s *Server) handleWorktreeRemove(w http.ResponseWriter, r *http.Request) {
	ws, _, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var req struct {
		Path  string `json:"path"`
		Force bool   `json:"force"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	cleanWT := filepath.Clean(strings.TrimSpace(req.Path))
	known := false
	for _, link := range s.state.Snapshot().Worktrees {
		if link.WorkspaceID == ws.ID && filepath.Clean(link.Path) == cleanWT {
			known = true
			break
		}
	}
	if !known {
		writeError(w, http.StatusBadRequest, "unknown worktree for workspace")
		return
	}
	args := []string{"worktree", "remove"}
	if req.Force {
		args = append(args, "--force")
	}
	args = append(args, cleanWT)
	if out, err := runGit(r.Context(), ws.Path, args...); err != nil {
		writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
		return
	}
	_ = s.state.RemoveWorktreeRecord(cleanWT)
	writeJSON(w, http.StatusOK, map[string]any{"removed": true})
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
		if name == ".git" || name == "node_modules" {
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
			Status: statusMap[relPath],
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
	patchOut, diffErr := runGit(r.Context(), root, "diff", "--no-color", "--unified=3", "HEAD")
	if diffErr != nil {
		// Fallback when repository has no commits yet.
		if fallback, fbErr := runGit(r.Context(), root, "diff", "--no-color", "--unified=3"); fbErr == nil {
			patchOut = fallback
		} else {
			patchOut = ""
		}
	}
	files := splitUnifiedDiff(patchOut, statusMap)
	if files == nil {
		files = []DiffFile{}
	}

	// Append untracked files as added diffs so review catches newly created files.
	for path, st := range statusMap {
		if st != "?" {
			continue
		}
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
			Path:      path,
			Status:    "A",
			Added:     len(lines),
			Patch:     b.String(),
			Untracked: true,
		})
	}
	slices.SortFunc(files, func(a, b DiffFile) int { return strings.Compare(a.Path, b.Path) })
	writeJSON(w, http.StatusOK, map[string]any{
		"isGit":  true,
		"branch": gitBranch(r.Context(), root),
		"files":  files,
	})
}

func (s *Server) handleWorkspaceGitCommit(w http.ResponseWriter, r *http.Request) {
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var req struct {
		Message string   `json:"message"`
		Paths   []string `json:"paths"`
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
	if len(req.Paths) == 0 {
		if out, err := runGit(r.Context(), root, "add", "-A"); err != nil {
			writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
			return
		}
	} else {
		addArgs := append([]string{"add", "--"}, req.Paths...)
		if out, err := runGit(r.Context(), root, addArgs...); err != nil {
			writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
			return
		}
	}
	out, err := runGit(r.Context(), root, "commit", "-m", msg)
	if err != nil {
		writeError(w, http.StatusBadRequest, strings.TrimSpace(out))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"output": strings.TrimSpace(out)})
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

func gitStatusMap(ctx context.Context, root string) map[string]string {
	out, err := runGit(ctx, root, "status", "--porcelain=v1", "-uall")
	res := make(map[string]string)
	if err != nil {
		return res
	}
	for line := range strings.SplitSeq(out, "\n") {
		if len(line) < 4 {
			continue
		}
		code := strings.TrimSpace(line[:2])
		path := strings.TrimSpace(line[3:])
		if idx := strings.Index(path, " -> "); idx >= 0 {
			path = path[idx+4:]
		}
		if code == "??" {
			res[path] = "?"
		} else if len(code) > 0 {
			res[path] = code[:1]
		}
	}
	return res
}

func splitUnifiedDiff(raw string, statusMap map[string]string) []DiffFile {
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
			if st == "" {
				st = "M"
			}
			cur = &DiffFile{Path: path, Status: st}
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
