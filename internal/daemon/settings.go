package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/MichaelKinsy/PiG/ai"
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
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(obj, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".settings-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := f.Name()
	if _, err := f.Write(append(raw, '\n')); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Chmod(mode); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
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
			deepMergeMap(cp, subPatch)
			dst[k] = cp
			continue
		}
		dst[k] = v
	}
}

func validateCompactionPatch(patch map[string]any) error {
	rawComp, ok := patch["compaction"]
	if !ok || rawComp == nil {
		return nil
	}
	comp, ok := rawComp.(map[string]any)
	if !ok {
		return errors.New("compaction must be an object")
	}
	checkInt := func(key string, minVal float64) error {
		val, exists := comp[key]
		if !exists || val == nil {
			return nil
		}
		num, ok := val.(float64)
		if !ok || math.IsNaN(num) || math.IsInf(num, 0) || math.Trunc(num) != num || num < minVal || num > (1<<53-1) {
			return fmt.Errorf("invalid compaction.%s: expected an integer >= %.0f", key, minVal)
		}
		return nil
	}
	if err := checkInt("maxContextTokens", 1); err != nil {
		return err
	}
	if val, exists := comp["maxContextPercent"]; exists && val != nil {
		num, ok := val.(float64)
		if !ok || math.IsNaN(num) || math.IsInf(num, 0) || math.Trunc(num) != num || num < 1 || num > 100 {
			return errors.New("invalid compaction.maxContextPercent: expected an integer from 1 to 100")
		}
	}
	if err := checkInt("reserveTokens", 0); err != nil {
		return err
	}
	return checkInt("keepRecentTokens", 0)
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
		if err := validateCompactionPatch(req.Settings); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		path, err := s.settingsFilePath(scope, cwd)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.settingsMu.Lock()
		cur, err := readJSONObject(path)
		if err == nil {
			deepMergeMap(cur, req.Settings)
			err = writeJSONObject(path, cur, 0o600)
		}
		s.settingsMu.Unlock()
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		updatedSettings = cur
		scopeCWD := ""
		if scope == "project" && strings.TrimSpace(cwd) != "" {
			scopeCWD = cwd
		}
		if enabled, ok := extractChecksEnabled(req.Settings); ok {
			s.hub.SetChecksEnabledForCWD(scopeCWD, enabled)
		}
		s.hub.ReloadSettingsForCWD(scopeCWD)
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
			switch req.Prefs.ChatWidth {
			case "compact", "wide", "xwide", "full":
				p.ChatWidth = req.Prefs.ChatWidth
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
			if req.Prefs.RightPanelWidth > 0 {
				p.RightPanelWidth = req.Prefs.RightPanelWidth
			}
			if req.Prefs.TerminalOpen != nil {
				p.TerminalOpen = req.Prefs.TerminalOpen
			}
			if req.Prefs.TerminalHeight > 0 {
				p.TerminalHeight = req.Prefs.TerminalHeight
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

// ProviderAuthStatus reports whether a cloud provider has stored or env credentials
// without ever exposing secret values.
type ProviderAuthStatus struct {
	Provider       string `json:"provider"`
	Name           string `json:"name,omitempty"`
	Configured     bool   `json:"configured"`
	Kind           string `json:"kind,omitempty"`
	Source         string `json:"source,omitempty"`
	EnvConfigured  bool   `json:"envConfigured,omitempty"`
	OAuthSupported bool   `json:"oauthSupported,omitempty"`
}

var wellKnownCloudProviders = []string{
	"anthropic",
	"deepseek",
	"google",
	"groq",
	"mistral",
	"ollama-cloud",
	"openai",
	"openrouter",
	"xai",
}

func (s *Server) listAuthProviders(ctx context.Context) ([]ProviderAuthStatus, error) {
	authPath := filepath.Join(s.agentDir, "auth.json")
	store, err := ai.NewAuthStorage(authPath)
	if err != nil {
		return nil, err
	}
	stored, err := store.List(ctx)
	if err != nil {
		return nil, err
	}
	oauthProviders := ai.GetOAuthProviders()
	oauthByID := make(map[string]ai.OAuthProviderInterface, len(oauthProviders))
	for _, op := range oauthProviders {
		if op != nil && strings.TrimSpace(op.ID()) != "" {
			oauthByID[op.ID()] = op
		}
	}

	storedByID := make(map[string]ai.CredentialType, len(stored))
	seen := make(map[string]bool, len(wellKnownCloudProviders)+len(oauthByID)+len(stored))
	ids := make([]string, 0, len(wellKnownCloudProviders)+len(oauthByID)+len(stored))
	for _, id := range wellKnownCloudProviders {
		seen[id] = true
		ids = append(ids, id)
	}
	for id := range oauthByID {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	for _, info := range stored {
		storedByID[info.ProviderID] = info.Type
		if !seen[info.ProviderID] {
			seen[info.ProviderID] = true
			ids = append(ids, info.ProviderID)
		}
	}
	out := make([]ProviderAuthStatus, 0, len(ids))
	for _, id := range ids {
		op := oauthByID[id]
		oauthSupported := op != nil
		name := ""
		if op != nil {
			name = strings.TrimSpace(op.Name())
		}
		envConfigured := ai.GetEnvAPIKey(id, nil) != ""
		if !envConfigured && id == "ollama-cloud" {
			envConfigured = strings.TrimSpace(os.Getenv("OLLAMA_API_KEY")) != ""
		}
		if credType, ok := storedByID[id]; ok {
			kind := string(credType)
			if kind == "" {
				kind = string(ai.CredentialAPIKey)
			}
			out = append(out, ProviderAuthStatus{
				Provider:       id,
				Name:           name,
				Configured:     true,
				Kind:           kind,
				Source:         string(ai.AuthSourceStored),
				EnvConfigured:  envConfigured,
				OAuthSupported: oauthSupported,
			})
			continue
		}
		if envConfigured {
			out = append(out, ProviderAuthStatus{
				Provider:       id,
				Name:           name,
				Configured:     true,
				Kind:           "env",
				Source:         string(ai.AuthSourceEnvironment),
				EnvConfigured:  true,
				OAuthSupported: oauthSupported,
			})
			continue
		}
		out = append(out, ProviderAuthStatus{
			Provider:       id,
			Name:           name,
			Configured:     false,
			OAuthSupported: oauthSupported,
		})
	}
	slices.SortFunc(out, func(a, b ProviderAuthStatus) int { return strings.Compare(a.Provider, b.Provider) })
	return out, nil
}

func (s *Server) handleAuthProvidersGet(w http.ResponseWriter, r *http.Request) {
	list, err := s.listAuthProviders(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"providers": list})
}

func (s *Server) handleAuthProviderPut(w http.ResponseWriter, r *http.Request) {
	provider := strings.TrimSpace(r.PathValue("provider"))
	if !isValidProviderID(provider) {
		writeError(w, http.StatusBadRequest, "invalid provider id")
		return
	}
	var req struct {
		APIKey string `json:"apiKey"`
		Env    string `json:"env"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	apiKey := strings.TrimSpace(req.APIKey)
	if apiKey == "" {
		writeError(w, http.StatusBadRequest, "apiKey is required")
		return
	}
	store, err := ai.NewAuthStorage(filepath.Join(s.agentDir, "auth.json"))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	cred := ai.Credential{
		Type: ai.CredentialAPIKey,
		Key:  apiKey,
	}
	if err := store.Set(provider, cred); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.hub.RefreshModels(r.Context())
	list, err := s.listAuthProviders(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"providers": list})
}

func (s *Server) handleAuthProviderDelete(w http.ResponseWriter, r *http.Request) {
	provider := strings.TrimSpace(r.PathValue("provider"))
	if !isValidProviderID(provider) {
		writeError(w, http.StatusBadRequest, "invalid provider id")
		return
	}
	store, err := ai.NewAuthStorage(filepath.Join(s.agentDir, "auth.json"))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := store.Delete(r.Context(), provider); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.hub.RefreshModels(r.Context())
	list, err := s.listAuthProviders(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"providers": list})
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
	s.settingsMu.Lock()
	cur, err := readJSONObject(path)
	if err != nil {
		s.settingsMu.Unlock()
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	deepMergeMap(cur, req)
	err = writeJSONObject(path, cur, 0o600)
	s.settingsMu.Unlock()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"saved": true, "keybindings": cur})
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
