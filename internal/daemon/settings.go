package daemon

import (
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/MichaelKinsy/PiG/coding"
)

func (s *Server) settingsFilePath(scope, cwd string) (string, error) {
	if scope == "project" {
		if strings.TrimSpace(cwd) == "" {
			return "", errors.New("cwd is required for project scope")
		}
		return filepath.Join(coding.ProjectConfigDir(cwd), "settings.json"), nil
	}
	return filepath.Join(s.agentDir, "settings.json"), nil
}

func (s *Server) promptBaseDir(scope, cwd string) (string, error) {
	if scope == "project" {
		if strings.TrimSpace(cwd) == "" {
			return "", errors.New("cwd is required for project scope")
		}
		return coding.ProjectConfigDir(cwd), nil
	}
	return s.agentDir, nil
}

func readJSONObject(path string) (map[string]any, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[string]any{}, nil
		}
		return nil, err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return map[string]any{}, nil
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	if out == nil {
		out = map[string]any{}
	}
	return out, nil
}

func writeJSONObject(path string, obj map[string]any, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(obj, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func deepMergeMap(dst, patch map[string]any) {
	for k, v := range patch {
		if v == nil {
			delete(dst, k)
			continue
		}
		if subPatch, ok := v.(map[string]any); ok {
			if existing, ok := dst[k].(map[string]any); ok {
				deepMergeMap(existing, subPatch)
				continue
			}
			cp := make(map[string]any, len(subPatch))
			maps.Copy(cp, subPatch)
			dst[k] = cp
			continue
		}
		dst[k] = v
	}
}

func (s *Server) handleSettingsGet(w http.ResponseWriter, r *http.Request) {
	scope := r.URL.Query().Get("scope")
	cwd := r.URL.Query().Get("cwd")
	path, err := s.settingsFilePath(scope, cwd)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	obj, err := readJSONObject(path)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scope":    scopeOrGlobal(scope),
		"path":     path,
		"settings": obj,
		"prefs":    s.state.Snapshot().Prefs,
	})
}

func (s *Server) handleSettingsPatch(w http.ResponseWriter, r *http.Request) {
	scope := r.URL.Query().Get("scope")
	cwd := r.URL.Query().Get("cwd")
	var req struct {
		Settings map[string]any `json:"settings"`
		Prefs    *UIPrefs       `json:"prefs"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}

	var updatedSettings map[string]any
	if req.Settings != nil {
		path, err := s.settingsFilePath(scope, cwd)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		cur, err := readJSONObject(path)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		deepMergeMap(cur, req.Settings)
		if err := writeJSONObject(path, cur, 0o600); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		updatedSettings = cur
	}

	prefs := s.state.Snapshot().Prefs
	if req.Prefs != nil {
		var err error
		prefs, err = s.state.UpdatePrefs(func(p *UIPrefs) {
			if req.Prefs.Theme != "" {
				p.Theme = req.Prefs.Theme
			}
			if req.Prefs.FontSize > 0 {
				p.FontSize = req.Prefs.FontSize
			}
			if req.Prefs.Notifications != nil {
				p.Notifications = req.Prefs.Notifications
			}
			if req.Prefs.SidebarHidden != nil {
				p.SidebarHidden = req.Prefs.SidebarHidden
			}
			if req.Prefs.RightPanelOpen != nil {
				p.RightPanelOpen = req.Prefs.RightPanelOpen
			}
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"scope":    scopeOrGlobal(scope),
		"settings": updatedSettings,
		"prefs":    prefs,
	})
}

func (s *Server) handlePromptsGet(w http.ResponseWriter, r *http.Request) {
	scope := r.URL.Query().Get("scope")
	cwd := r.URL.Query().Get("cwd")
	baseDir, err := s.promptBaseDir(scope, cwd)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	sysPath := filepath.Join(baseDir, "SYSTEM.md")
	appPath := filepath.Join(baseDir, "APPEND_SYSTEM.md")
	sysRaw, _ := os.ReadFile(sysPath)
	appRaw, _ := os.ReadFile(appPath)

	var contextFiles []string
	if cwd != "" {
		for _, name := range []string{"AGENTS.md", "CLAUDE.md"} {
			p := filepath.Join(cwd, name)
			if _, err := os.Stat(p); err == nil {
				contextFiles = append(contextFiles, p)
			}
		}
	}
	if contextFiles == nil {
		contextFiles = []string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scope":        scopeOrGlobal(scope),
		"systemPath":   sysPath,
		"system":       string(sysRaw),
		"appendPath":   appPath,
		"append":       string(appRaw),
		"contextFiles": contextFiles,
	})
}

func (s *Server) handlePromptsPut(w http.ResponseWriter, r *http.Request) {
	scope := r.URL.Query().Get("scope")
	cwd := r.URL.Query().Get("cwd")
	baseDir, err := s.promptBaseDir(scope, cwd)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var req struct {
		System *string `json:"system"`
		Append *string `json:"append"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	writeOrRemove := func(path string, val *string) error {
		if val == nil {
			return nil
		}
		if strings.TrimSpace(*val) == "" {
			if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return err
		}
		return os.WriteFile(path, []byte(*val), 0o600)
	}
	if err := writeOrRemove(filepath.Join(baseDir, "SYSTEM.md"), req.System); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := writeOrRemove(filepath.Join(baseDir, "APPEND_SYSTEM.md"), req.Append); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"saved": true})
}

func (s *Server) handleAuthProvidersGet(w http.ResponseWriter, _ *http.Request) {
	// Read provider keys from ~/.micropi/agent/auth.json without ever returning secret values.
	authPath := filepath.Join(s.agentDir, "auth.json")
	obj, err := readJSONObject(authPath)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	type providerStatus struct {
		Provider   string `json:"provider"`
		Configured bool   `json:"configured"`
		Kind       string `json:"kind,omitempty"`
	}
	out := make([]providerStatus, 0, len(obj))
	for name, raw := range obj {
		kind := "api_key"
		if m, ok := raw.(map[string]any); ok {
			if t, ok := m["type"].(string); ok && t != "" {
				kind = t
			}
		}
		out = append(out, providerStatus{Provider: name, Configured: true, Kind: kind})
	}
	slices.SortFunc(out, func(a, b providerStatus) int { return strings.Compare(a.Provider, b.Provider) })
	writeJSON(w, http.StatusOK, map[string]any{"providers": out})
}

func (s *Server) handleModelsGet(w http.ResponseWriter, r *http.Request) {
	cwd := r.URL.Query().Get("cwd")
	svcs, err := coding.CreateAgentSessionServices(coding.CreateAgentSessionServicesOptions{
		CWD:      cwd,
		AgentDir: s.agentDir,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer svcs.Close()

	reg := svcs.Registry()
	availSet := make(map[string]bool)
	for _, m := range reg.GetAvailable() {
		availSet[m.ProviderID()+"/"+m.ID] = true
	}

	type modelSummary struct {
		Provider      string `json:"provider"`
		ID            string `json:"id"`
		Name          string `json:"name"`
		Available     bool   `json:"available"`
		Reasoning     bool   `json:"reasoning"`
		ContextWindow int    `json:"contextWindow,omitempty"`
	}
	all := reg.GetAll()
	models := make([]modelSummary, 0, len(all))
	for _, m := range all {
		name := m.DisplayName
		if name == "" {
			name = m.ID
		}
		pid := m.ProviderID()
		models = append(models, modelSummary{
			Provider:      pid,
			ID:            m.ID,
			Name:          name,
			Available:     availSet[pid+"/"+m.ID],
			Reasoning:     m.Capabilities.MaxThinking != "" && m.Capabilities.MaxThinking != "off",
			ContextWindow: m.Capabilities.ContextWindow,
		})
	}
	slices.SortFunc(models, func(a, b modelSummary) int {
		if c := strings.Compare(a.Provider, b.Provider); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

func (s *Server) handleKeybindingsGet(w http.ResponseWriter, _ *http.Request) {
	path := filepath.Join(s.agentDir, "keybindings.json")
	obj, err := readJSONObject(path)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": path, "keybindings": obj})
}

func (s *Server) handleKeybindingsPut(w http.ResponseWriter, r *http.Request) {
	var req map[string]any
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	path := filepath.Join(s.agentDir, "keybindings.json")
	if err := writeJSONObject(path, req, 0o600); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"saved": true})
}

func (s *Server) defaultShellPath(cwd string) string {
	for _, scope := range []string{"project", "global"} {
		if scope == "project" && cwd == "" {
			continue
		}
		if p, err := s.settingsFilePath(scope, cwd); err == nil {
			if obj, err := readJSONObject(p); err == nil {
				if sh, ok := obj["shellPath"].(string); ok && strings.TrimSpace(sh) != "" {
					return strings.TrimSpace(sh)
				}
			}
		}
	}
	return ""
}

func scopeOrGlobal(scope string) string {
	if scope == "project" {
		return "project"
	}
	return "global"
}
