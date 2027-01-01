package daemon

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/Code000-211/microPi-Desktop/internal/memoryhost"
)

const maxIngestFileBytes = 128 * 1024

func (s *Server) ensureMemoryAgentDir() {
	if s.agentDir != "" {
		memoryhost.SetHostAgentDir(s.agentDir)
	}
}

func (s *Server) handleMemorySettingsGet(w http.ResponseWriter, _ *http.Request) {
	s.ensureMemoryAgentDir()
	writeJSON(w, http.StatusOK, memoryhost.LoadHostSettings())
}

func (s *Server) handleMemorySettingsPatch(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	cur := memoryhost.LoadHostSettings()
	var patch struct {
		Enabled               *bool `json:"enabled"`
		AutoRecall            *bool `json:"autoRecall"`
		AutoRecallLimit       *int  `json:"autoRecallLimit"`
		AutoRecallMaxChars    *int  `json:"autoRecallMaxChars"`
		ReviewIntervalDays    *int  `json:"reviewIntervalDays"`
		IncludeSystemInRecall *bool `json:"includeSystemInRecall"`
		CheckFileStaleness    *bool `json:"checkFileStaleness"`
	}
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	if patch.Enabled != nil {
		cur.Enabled = *patch.Enabled
	}
	if patch.AutoRecall != nil {
		cur.AutoRecall = *patch.AutoRecall
	}
	if patch.AutoRecallLimit != nil {
		cur.AutoRecallLimit = *patch.AutoRecallLimit
	}
	if patch.AutoRecallMaxChars != nil {
		cur.AutoRecallMaxChars = *patch.AutoRecallMaxChars
	}
	if patch.ReviewIntervalDays != nil {
		cur.ReviewIntervalDays = *patch.ReviewIntervalDays
	}
	if patch.IncludeSystemInRecall != nil {
		cur.IncludeSystemInRecall = *patch.IncludeSystemInRecall
	}
	if patch.CheckFileStaleness != nil {
		cur.CheckFileStaleness = *patch.CheckFileStaleness
	}
	if err := memoryhost.SaveHostSettings(cur); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, memoryhost.LoadHostSettings())
}

func (s *Server) handleWorkspaceMemoryGet(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryApprove(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	memID := r.PathValue("memId")
	var body struct {
		SupersedesID string `json:"supersedesId"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if err := memoryhost.HostApprove(r.Context(), root, memID, body.SupersedesID); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryConfirm(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	memID := r.PathValue("memId")
	if err := memoryhost.HostConfirmReviewed(r.Context(), root, memID); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryEdit(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	memID := r.PathValue("memId")
	var body struct {
		Value  string `json:"value"`
		Reason string `json:"reason"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	if err := memoryhost.HostEdit(r.Context(), root, memID, body.Value, body.Reason); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryReject(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	memID := r.PathValue("memId")
	var body struct {
		Reason string `json:"reason"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if err := memoryhost.HostReject(r.Context(), root, memID, body.Reason); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryRetract(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	memID := r.PathValue("memId")
	var body struct {
		Reason string `json:"reason"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if err := memoryhost.HostRetract(r.Context(), root, memID, body.Reason); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryDelete(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	memID := r.PathValue("memId")
	reason := strings.TrimSpace(r.URL.Query().Get("reason"))
	if err := memoryhost.HostForget(r.Context(), root, memID, reason); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryUnblock(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	tombID := r.PathValue("tombId")
	reason := strings.TrimSpace(r.URL.Query().Get("reason"))
	if err := memoryhost.HostLiftTombstone(r.Context(), root, tombID, reason); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryRebuild(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	if err := memoryhost.HostRebuild(r.Context(), root); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	snap, err := memoryhost.LoadHostSnapshot(r.Context(), root)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleWorkspaceMemoryIngest(w http.ResponseWriter, r *http.Request) {
	s.ensureMemoryAgentDir()
	_, root, err := s.resolveWorkspaceRoot(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	var body struct {
		Mode     string `json:"mode"`     // "prompt" or "document"
		Target   string `json:"target"`   // "project" or "system"
		Prompt   string `json:"prompt"`   // free-form user prompt (mode=prompt)
		FilePath string `json:"filePath"` // workspace-relative file path (mode=document)
		Content  string `json:"content"`  // optional pasted document content (mode=document)
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	target := strings.ToLower(strings.TrimSpace(body.Target))
	if target != "project" && target != "system" {
		writeError(w, http.StatusBadRequest, `target must be "project" or "system"`)
		return
	}
	mode := strings.ToLower(strings.TrimSpace(body.Mode))
	switch mode {
	case "prompt":
		if strings.TrimSpace(body.Prompt) == "" {
			writeError(w, http.StatusBadRequest, "prompt is required")
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{
			"prompt": memoryhost.BuildDraftPrompt(target, body.Prompt),
		})
	case "document":
		content := strings.TrimSpace(body.Content)
		relPath := strings.TrimSpace(body.FilePath)
		if content == "" {
			if relPath == "" {
				writeError(w, http.StatusBadRequest, "filePath or content is required")
				return
			}
			fullPath, err := safeSubpath(root, relPath)
			if err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			info, err := os.Stat(fullPath)
			if err != nil {
				writeError(w, http.StatusBadRequest, "read file: "+err.Error())
				return
			}
			if info.IsDir() {
				writeError(w, http.StatusBadRequest, "filePath must be a file, not a directory")
				return
			}
			raw, err := os.ReadFile(fullPath)
			if err != nil {
				writeError(w, http.StatusBadRequest, "read file: "+err.Error())
				return
			}
			if len(raw) > maxIngestFileBytes {
				raw = raw[:maxIngestFileBytes]
			}
			content = string(raw)
			relPath = filepath.ToSlash(filepath.Clean(relPath))
		}
		writeJSON(w, http.StatusOK, map[string]string{
			"prompt": memoryhost.BuildDocumentIngestPrompt(target, relPath, content),
		})
	default:
		writeError(w, http.StatusBadRequest, `mode must be "prompt" or "document"`)
	}
}
