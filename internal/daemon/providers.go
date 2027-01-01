package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	defaultCustomAPI           = "openai-completions"
	defaultCustomContextWindow = 32768
	defaultCustomMaxTokens     = 8192
)

// CustomModelConfig represents one model entry under a custom/local provider in models.json.
type CustomModelConfig struct {
	ID               string             `json:"id"`
	Name             string             `json:"name"`
	Reasoning        bool               `json:"reasoning"`
	ThinkingLevelMap map[string]*string `json:"thinkingLevelMap,omitempty"`
	ContextWindow    int                `json:"contextWindow"`
	MaxTokens        int                `json:"maxTokens"`
}

// CustomProviderSummary describes a configured provider from ~/.micropi/agent/models.json
// without ever returning literal API keys.
type CustomProviderSummary struct {
	ID         string              `json:"id"`
	BaseURL    string              `json:"baseUrl"`
	API        string              `json:"api"`
	HasAPIKey  bool                `json:"hasApiKey"`
	APIKeyHint string              `json:"apiKeyHint,omitempty"`
	IsLocal    bool                `json:"isLocal"`
	Models     []CustomModelConfig `json:"models"`
}

// DiscoveredLocalServer describes a reachable local LLM server found by GET /api/providers/discover.
type DiscoveredLocalServer struct {
	PresetID          string              `json:"presetId"`
	Label             string              `json:"label"`
	BaseURL           string              `json:"baseUrl"`
	API               string              `json:"api"`
	AlreadyConfigured bool                `json:"alreadyConfigured"`
	Models            []CustomModelConfig `json:"models"`
}

type localServerPreset struct {
	ID      string
	Label   string
	BaseURL string
	API     string
}

func defaultLocalServerPresets() []localServerPreset {
	return []localServerPreset{
		{ID: "ollama", Label: "Ollama", BaseURL: "http://127.0.0.1:11434/v1", API: defaultCustomAPI},
		{ID: "lm-studio", Label: "LM Studio", BaseURL: "http://127.0.0.1:1234/v1", API: defaultCustomAPI},
		{ID: "llama-cpp", Label: "llama.cpp / llama-swap", BaseURL: "http://127.0.0.1:8080/v1", API: defaultCustomAPI},
		{ID: "llama-router", Label: "llama.cpp Router", BaseURL: "http://127.0.0.1:9931/v1", API: defaultCustomAPI},
		{ID: "vllm", Label: "vLLM / SGLang", BaseURL: "http://127.0.0.1:8000/v1", API: defaultCustomAPI},
	}
}

func (s *Server) modelsJSONPath() string {
	return filepath.Join(s.agentDir, "models.json")
}

func isValidProviderID(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			continue
		}
		return false
	}
	return id != "." && id != ".."
}

func normalizeProviderAPI(raw string) (string, error) {
	api := strings.TrimSpace(raw)
	if api == "" {
		return defaultCustomAPI, nil
	}
	switch api {
	case "openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai":
		return api, nil
	default:
		return "", fmt.Errorf("unsupported api %q", api)
	}
}

func validateBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("baseUrl is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", errors.New("baseUrl must be a valid http:// or https:// URL")
	}
	return strings.TrimRight(trimmed, "/"), nil
}

func isLocalBaseURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "0.0.0.0" ||
		strings.HasPrefix(host, "192.168.") || strings.HasPrefix(host, "10.") || strings.HasSuffix(host, ".local")
}

func maskAPIKeyHint(providerID, rawKey string) string {
	key := strings.TrimSpace(rawKey)
	if key == "" {
		return ""
	}
	if strings.HasPrefix(key, "$") || strings.HasPrefix(key, "!") {
		return key
	}
	lower := strings.ToLower(key)
	if lower == strings.ToLower(providerID) || lower == "ollama" || lower == "lm-studio" ||
		lower == "llama" || lower == "llama-swap" || lower == "vllm" || lower == "local" || lower == "none" {
		return "local"
	}
	return "configured"
}

func intFromAny(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	default:
		return 0
	}
}

func inferReasoningFromModelID(id string) bool {
	lower := strings.ToLower(id)
	for _, token := range []string{
		"deepseek-r1",
		"deepseek-v4",
		"deepseek-v4p1",
		"deepseek-flash",
		"deepseek-v3.2",
		"-r1",
		":r1",
		"qwq",
		"qwen3",
		"kimi-k2",
		"kimi-k3",
		"glm-5",
		"thinking",
		"reasoner",
		"reasoning",
		"gpt-oss",
		"magistral",
		"o1-",
		"o3-",
		"o4-mini",
	} {
		if strings.Contains(lower, token) {
			return true
		}
	}
	return false
}

func isDeepSeekV4ModelID(id string) bool {
	lower := strings.ToLower(id)
	return strings.Contains(lower, "deepseek-v4") ||
		strings.Contains(lower, "deepseek-v4p1") ||
		strings.Contains(lower, "deepseek-flash")
}

func defaultCustomThinkingLevelMap() map[string]*string {
	return map[string]*string{
		"off":   new("none"),
		"xhigh": new("xhigh"),
		"max":   new("max"),
	}
}

func cloneThinkingLevelMap(in map[string]*string) map[string]*string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]*string, len(in))
	for k, v := range in {
		if v != nil {
			out[k] = new(*v)
		} else {
			out[k] = nil
		}
	}
	return out
}

func parseThinkingLevelMapAny(raw any) map[string]*string {
	m, ok := raw.(map[string]any)
	if !ok || len(m) == 0 {
		return nil
	}
	out := make(map[string]*string, len(m))
	for k, v := range m {
		if v == nil {
			out[k] = nil
			continue
		}
		if s, ok := v.(string); ok {
			out[k] = new(s)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func stringSliceFromAny(raw any) ([]string, bool) {
	items, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out, true
}

func thinkingLevelMapFromEfforts(efforts []string) (map[string]*string, bool) {
	allowed := make(map[string]string, len(efforts))
	for _, raw := range efforts {
		wire := strings.ToLower(strings.TrimSpace(raw))
		switch wire {
		case "none", "off":
			if _, exists := allowed["off"]; !exists {
				allowed["off"] = wire
			}
		case "minimal", "low", "medium", "high", "xhigh", "max":
			allowed[wire] = wire
		}
	}
	if len(allowed) == 0 {
		return nil, false
	}
	levels := []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}
	tlm := make(map[string]*string, len(levels))
	hasReasoning := false
	for _, lvl := range levels {
		if wire, ok := allowed[lvl]; ok {
			tlm[lvl] = new(wire)
			if lvl != "off" {
				hasReasoning = true
			}
		} else {
			tlm[lvl] = nil
		}
	}
	return tlm, hasReasoning
}

func extractReasoningAndThinkingMap(mm map[string]any, id string) (bool, map[string]*string) {
	for _, key := range []string{"supported_reasoning_efforts", "reasoning_efforts", "thinking_levels"} {
		if efforts, present := stringSliceFromAny(mm[key]); present {
			if len(efforts) == 0 {
				return false, nil
			}
			if tlm, hasReasoning := thinkingLevelMapFromEfforts(efforts); len(tlm) > 0 {
				return hasReasoning, tlm
			}
		}
	}
	for _, key := range []string{"reasoning", "supports_reasoning"} {
		if flag, ok := mm[key].(bool); ok {
			if flag {
				return true, defaultCustomThinkingLevelMap()
			}
			return false, nil
		}
	}
	if caps, ok := mm["capabilities"].(map[string]any); ok {
		for _, key := range []string{"reasoning", "thinking"} {
			if flag, ok := caps[key].(bool); ok {
				if flag {
					return true, defaultCustomThinkingLevelMap()
				}
				return false, nil
			}
		}
	} else if capsList, ok := stringSliceFromAny(mm["capabilities"]); ok {
		for _, c := range capsList {
			lc := strings.ToLower(strings.TrimSpace(c))
			if lc == "thinking" || lc == "reasoning" {
				return true, defaultCustomThinkingLevelMap()
			}
		}
	}
	if inferReasoningFromModelID(id) {
		return true, defaultCustomThinkingLevelMap()
	}
	return false, nil
}

func sanitizeCustomModels(in []CustomModelConfig) ([]CustomModelConfig, error) {
	out := make([]CustomModelConfig, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, m := range in {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		name := strings.TrimSpace(m.Name)
		if name == "" {
			name = id
		}
		ctxWin := m.ContextWindow
		if ctxWin <= 0 {
			ctxWin = defaultCustomContextWindow
		}
		maxTok := m.MaxTokens
		if maxTok <= 0 {
			maxTok = defaultCustomMaxTokens
		}
		if maxTok > ctxWin {
			maxTok = ctxWin
		}
		out = append(out, CustomModelConfig{
			ID:               id,
			Name:             name,
			Reasoning:        m.Reasoning,
			ThinkingLevelMap: cloneThinkingLevelMap(m.ThinkingLevelMap),
			ContextWindow:    ctxWin,
			MaxTokens:        maxTok,
		})
	}
	if len(out) == 0 {
		return nil, errors.New("at least one model is required")
	}
	return out, nil
}

func (s *Server) listCustomProvidersLocked() ([]CustomProviderSummary, error) {
	root, err := readJSONObject(s.modelsJSONPath())
	if err != nil {
		return nil, err
	}
	rawProviders, _ := root["providers"].(map[string]any)
	out := make([]CustomProviderSummary, 0, len(rawProviders))
	for id, val := range rawProviders {
		pm, ok := val.(map[string]any)
		if !ok {
			continue
		}
		baseURL, _ := pm["baseUrl"].(string)
		api, _ := pm["api"].(string)
		apiKey, _ := pm["apiKey"].(string)
		rawModels, _ := pm["models"].([]any)
		// Skip pure built-in override entries that define neither a baseUrl nor custom models.
		if strings.TrimSpace(baseURL) == "" && len(rawModels) == 0 {
			continue
		}
		models := make([]CustomModelConfig, 0, len(rawModels))
		for _, item := range rawModels {
			mm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			mid, _ := mm["id"].(string)
			mid = strings.TrimSpace(mid)
			if mid == "" {
				continue
			}
			name, _ := mm["name"].(string)
			if strings.TrimSpace(name) == "" {
				name = mid
			}
			reasoning, _ := mm["reasoning"].(bool)
			ctxWin := intFromAny(mm["contextWindow"])
			if ctxWin <= 0 {
				ctxWin = defaultCustomContextWindow
			}
			maxTok := intFromAny(mm["maxTokens"])
			if maxTok <= 0 {
				maxTok = defaultCustomMaxTokens
			}
			models = append(models, CustomModelConfig{
				ID:               mid,
				Name:             name,
				Reasoning:        reasoning,
				ThinkingLevelMap: parseThinkingLevelMapAny(mm["thinkingLevelMap"]),
				ContextWindow:    ctxWin,
				MaxTokens:        maxTok,
			})
		}
		if api == "" {
			api = defaultCustomAPI
		}
		out = append(out, CustomProviderSummary{
			ID:         id,
			BaseURL:    strings.TrimSpace(baseURL),
			API:        api,
			HasAPIKey:  strings.TrimSpace(apiKey) != "",
			APIKeyHint: maskAPIKeyHint(id, apiKey),
			IsLocal:    isLocalBaseURL(baseURL),
			Models:     models,
		})
	}
	slices.SortFunc(out, func(a, b CustomProviderSummary) int {
		if a.IsLocal != b.IsLocal {
			if a.IsLocal {
				return -1
			}
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out, nil
}

func (s *Server) handleCustomProvidersList(w http.ResponseWriter, _ *http.Request) {
	s.providersMu.Lock()
	list, err := s.listCustomProvidersLocked()
	s.providersMu.Unlock()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":      s.modelsJSONPath(),
		"providers": list,
	})
}

func (s *Server) handleCustomProviderPut(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if !isValidProviderID(id) {
		writeError(w, http.StatusBadRequest, "provider id must use letters, digits, '.', '_' or '-'")
		return
	}
	var req struct {
		BaseURL string              `json:"baseUrl"`
		API     string              `json:"api"`
		APIKey  string              `json:"apiKey"`
		Models  []CustomModelConfig `json:"models"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	baseURL, err := validateBaseURL(req.BaseURL)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	apiType, err := normalizeProviderAPI(req.API)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	models, err := sanitizeCustomModels(req.Models)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	s.providersMu.Lock()
	root, err := readJSONObject(s.modelsJSONPath())
	if err != nil {
		s.providersMu.Unlock()
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	providersMap, ok := root["providers"].(map[string]any)
	if !ok || providersMap == nil {
		providersMap = map[string]any{}
		root["providers"] = providersMap
	}

	entry, _ := providersMap[id].(map[string]any)
	if entry == nil {
		entry = map[string]any{}
	}

	// Index existing model objects by ID so advanced per-model fields (compat, samplingParams, headers) survive edits.
	existingModels := make(map[string]map[string]any)
	if prevList, ok := entry["models"].([]any); ok {
		for _, item := range prevList {
			if mm, ok := item.(map[string]any); ok {
				if mid, ok := mm["id"].(string); ok && mid != "" {
					existingModels[mid] = mm
				}
			}
		}
	}

	serializedModels := make([]any, 0, len(models))
	for _, m := range models {
		mm := map[string]any{}
		hasExistingThinkingMap := false
		if prev, ok := existingModels[m.ID]; ok {
			for k, v := range prev {
				mm[k] = v
			}
			_, hasExistingThinkingMap = prev["thinkingLevelMap"]
		}
		mm["id"] = m.ID
		mm["name"] = m.Name
		mm["reasoning"] = m.Reasoning
		mm["contextWindow"] = m.ContextWindow
		mm["maxTokens"] = m.MaxTokens
		if !hasExistingThinkingMap {
			if len(m.ThinkingLevelMap) > 0 {
				mm["thinkingLevelMap"] = m.ThinkingLevelMap
			} else if m.Reasoning {
				mm["thinkingLevelMap"] = defaultCustomThinkingLevelMap()
			}
		}
		if m.Reasoning && isDeepSeekV4ModelID(m.ID) {
			compat := map[string]any{}
			if prevCompat, ok := mm["compat"].(map[string]any); ok {
				for k, v := range prevCompat {
					compat[k] = v
				}
			}
			if _, exists := compat["requiresReasoningContentOnAssistantMessages"]; !exists {
				compat["requiresReasoningContentOnAssistantMessages"] = true
			}
			mm["compat"] = compat
		}
		serializedModels = append(serializedModels, mm)
	}

	entry["baseUrl"] = baseURL
	entry["api"] = apiType
	entry["models"] = serializedModels

	newKey := strings.TrimSpace(req.APIKey)
	if newKey != "" {
		entry["apiKey"] = newKey
	} else if existingKey, _ := entry["apiKey"].(string); strings.TrimSpace(existingKey) == "" {
		// microPi requires a non-empty apiKey on custom models.json providers for availability checks.
		entry["apiKey"] = id
	}
	providersMap[id] = entry

	if err := writeJSONObject(s.modelsJSONPath(), root, 0o600); err != nil {
		s.providersMu.Unlock()
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	list, listErr := s.listCustomProvidersLocked()
	s.providersMu.Unlock()
	if listErr != nil {
		writeError(w, http.StatusInternalServerError, listErr.Error())
		return
	}

	s.hub.RefreshModels(r.Context())

	var saved *CustomProviderSummary
	for i := range list {
		if list[i].ID == id {
			saved = &list[i]
			break
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"provider":  saved,
		"providers": list,
	})
}

func (s *Server) handleCustomProviderDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if !isValidProviderID(id) {
		writeError(w, http.StatusBadRequest, "invalid provider id")
		return
	}

	s.providersMu.Lock()
	root, err := readJSONObject(s.modelsJSONPath())
	if err != nil {
		s.providersMu.Unlock()
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	providersMap, _ := root["providers"].(map[string]any)
	removed := false
	if providersMap != nil {
		if _, exists := providersMap[id]; exists {
			delete(providersMap, id)
			removed = true
			if err := writeJSONObject(s.modelsJSONPath(), root, 0o600); err != nil {
				s.providersMu.Unlock()
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
		}
	}
	list, listErr := s.listCustomProvidersLocked()
	s.providersMu.Unlock()
	if listErr != nil {
		writeError(w, http.StatusInternalServerError, listErr.Error())
		return
	}

	if removed {
		s.hub.RefreshModels(r.Context())
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"removed":   removed,
		"providers": list,
	})
}

type probeResult struct {
	Reachable         bool                `json:"reachable"`
	NormalizedBaseURL string              `json:"normalizedBaseUrl"`
	DetectedAPI       string              `json:"detectedApi"`
	Models            []CustomModelConfig `json:"models"`
	Error             string              `json:"error,omitempty"`
}

func (s *Server) handleProviderProbe(w http.ResponseWriter, r *http.Request) {
	var req struct {
		BaseURL string `json:"baseUrl"`
		API     string `json:"api"`
		APIKey  string `json:"apiKey"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json body")
		return
	}
	baseURL, err := validateBaseURL(req.BaseURL)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	apiType, err := normalizeProviderAPI(req.API)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	res := s.probeEndpoint(ctx, baseURL, apiType, strings.TrimSpace(req.APIKey))
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleProvidersDiscover(w http.ResponseWriter, r *http.Request) {
	presets := s.localPresets
	if len(presets) == 0 {
		presets = defaultLocalServerPresets()
	}

	s.providersMu.Lock()
	existing, _ := s.listCustomProvidersLocked()
	s.providersMu.Unlock()

	configuredIDs := make(map[string]bool, len(existing))
	configuredURLs := make(map[string]bool, len(existing))
	for _, p := range existing {
		configuredIDs[p.ID] = true
		configuredURLs[strings.TrimRight(strings.ToLower(p.BaseURL), "/")] = true
	}

	ctx, cancel := context.WithTimeout(r.Context(), 900*time.Millisecond)
	defer cancel()

	type indexedResult struct {
		idx    int
		server *DiscoveredLocalServer
	}
	results := make(chan indexedResult, len(presets))
	var wg sync.WaitGroup
	for i, preset := range presets {
		wg.Add(1)
		go func(idx int, p localServerPreset) {
			defer wg.Done()
			res := s.probeEndpoint(ctx, p.BaseURL, p.API, "")
			if !res.Reachable {
				return
			}
			norm := strings.TrimRight(strings.ToLower(res.NormalizedBaseURL), "/")
			results <- indexedResult{
				idx: idx,
				server: &DiscoveredLocalServer{
					PresetID:          p.ID,
					Label:             p.Label,
					BaseURL:           res.NormalizedBaseURL,
					API:               res.DetectedAPI,
					AlreadyConfigured: configuredIDs[p.ID] || configuredURLs[norm],
					Models:            res.Models,
				},
			}
		}(i, preset)
	}
	wg.Wait()
	close(results)

	found := make([]indexedResult, 0, len(presets))
	for item := range results {
		found = append(found, item)
	}
	slices.SortFunc(found, func(a, b indexedResult) int { return a.idx - b.idx })

	out := make([]DiscoveredLocalServer, 0, len(found))
	for _, item := range found {
		out = append(out, *item.server)
	}
	writeJSON(w, http.StatusOK, map[string]any{"servers": out})
}

func (s *Server) probeEndpoint(ctx context.Context, baseURL, apiType, apiKey string) probeResult {
	base := strings.TrimRight(baseURL, "/")
	u, err := url.Parse(base)
	if err != nil {
		return probeResult{Reachable: false, NormalizedBaseURL: base, DetectedAPI: apiType, Models: []CustomModelConfig{}, Error: err.Error()}
	}
	origin := u.Scheme + "://" + u.Host
	hasV1Suffix := strings.HasSuffix(u.Path, "/v1") || strings.HasSuffix(u.Path, "/v1beta")

	type probeTarget struct {
		url        string
		normalized string
		ollamaTags bool
	}
	var targets []probeTarget
	if hasV1Suffix {
		targets = append(targets, probeTarget{url: base + "/models", normalized: base})
		targets = append(targets, probeTarget{url: origin + "/api/tags", normalized: base, ollamaTags: true})
	} else {
		targets = append(targets, probeTarget{url: base + "/v1/models", normalized: base + "/v1"})
		targets = append(targets, probeTarget{url: base + "/models", normalized: base + "/v1"})
		targets = append(targets, probeTarget{url: origin + "/api/tags", normalized: base + "/v1", ollamaTags: true})
	}

	var lastErr string
	for _, target := range targets {
		models, reachable, probeErr := s.fetchModelsFromURL(ctx, target.url, apiType, apiKey, target.ollamaTags)
		if reachable {
			if target.ollamaTags || strings.Contains(u.Host, ":11434") {
				s.enrichOllamaContextWindows(ctx, origin, models)
			}
			return probeResult{
				Reachable:         true,
				NormalizedBaseURL: target.normalized,
				DetectedAPI:       apiType,
				Models:            models,
			}
		}
		if probeErr != "" && lastErr == "" {
			lastErr = probeErr
		}
	}
	if lastErr == "" {
		lastErr = "Server unreachable"
	}
	return probeResult{
		Reachable:         false,
		NormalizedBaseURL: base,
		DetectedAPI:       apiType,
		Models:            []CustomModelConfig{},
		Error:             lastErr,
	}
}

func (s *Server) fetchModelsFromURL(ctx context.Context, targetURL, apiType, apiKey string, ollamaTags bool) ([]CustomModelConfig, bool, string) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, false, err.Error()
	}
	req.Header.Set("Accept", "application/json")
	if apiKey != "" {
		if apiType == "anthropic-messages" {
			req.Header.Set("x-api-key", apiKey)
			req.Header.Set("anthropic-version", "2023-06-01")
		} else {
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
	}
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, false, err.Error()
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, false, fmt.Sprintf("HTTP %d from %s", resp.StatusCode, targetURL)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return nil, false, err.Error()
	}
	models, ok := parseDiscoveredModels(body, ollamaTags)
	if !ok {
		return nil, false, "unexpected response (not /models JSON)"
	}
	return models, true, ""
}

func parseDiscoveredModels(body []byte, ollamaTags bool) ([]CustomModelConfig, bool) {
	var raw map[string]any
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return nil, false
	}
	var items []any
	if data, ok := raw["data"].([]any); ok {
		items = data
	} else if models, ok := raw["models"].([]any); ok {
		items = models
	} else if ollamaTags {
		return nil, false
	} else {
		return nil, false
	}

	out := make([]CustomModelConfig, 0, len(items))
	seen := make(map[string]bool, len(items))
	for _, entry := range items {
		mm, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		// Filter out synthetic local alias entries such as Radiance's "local-current" (owned_by: "local-alias").
		if ownedBy, _ := mm["owned_by"].(string); strings.EqualFold(strings.TrimSpace(ownedBy), "local-alias") {
			continue
		}
		id, _ := mm["id"].(string)
		if strings.TrimSpace(id) == "" {
			id, _ = mm["name"].(string)
		}
		if strings.TrimSpace(id) == "" {
			id, _ = mm["model"].(string)
		}
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true

		name, _ := mm["display_name"].(string)
		if strings.TrimSpace(name) == "" {
			name, _ = mm["name"].(string)
		}
		if strings.TrimSpace(name) == "" {
			name = id
		}

		ctxWin := extractContextWindow(mm)
		if ctxWin <= 0 {
			ctxWin = defaultCustomContextWindow
		}
		maxTok := intFromAny(mm["max_tokens"])
		if maxTok <= 0 {
			maxTok = defaultCustomMaxTokens
		}
		if maxTok > ctxWin {
			maxTok = ctxWin
		}
		reasoning, thinkingMap := extractReasoningAndThinkingMap(mm, id)
		out = append(out, CustomModelConfig{
			ID:               id,
			Name:             name,
			Reasoning:        reasoning,
			ThinkingLevelMap: thinkingMap,
			ContextWindow:    ctxWin,
			MaxTokens:        maxTok,
		})
	}
	slices.SortFunc(out, func(a, b CustomModelConfig) int {
		return strings.Compare(a.ID, b.ID)
	})
	return out, true
}

func extractContextWindow(mm map[string]any) int {
	for _, key := range []string{"context_length", "max_model_len", "contextWindow", "context_window", "n_ctx_train", "max_context_length"} {
		if v := intFromAny(mm[key]); v > 0 {
			return v
		}
	}
	if meta, ok := mm["meta"].(map[string]any); ok {
		for _, key := range []string{"n_ctx_train", "context_length"} {
			if v := intFromAny(meta[key]); v > 0 {
				return v
			}
		}
	}
	return 0
}

func (s *Server) enrichOllamaContextWindows(ctx context.Context, origin string, models []CustomModelConfig) {
	if len(models) == 0 {
		return
	}
	limit := min(len(models), 8)
	showCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()

	var wg sync.WaitGroup
	for i := 0; i < limit; i++ {
		if models[i].ContextWindow != defaultCustomContextWindow {
			continue
		}
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload, _ := json.Marshal(map[string]string{"name": models[idx].ID})
			req, err := http.NewRequestWithContext(showCtx, http.MethodPost, origin+"/api/show", bytes.NewReader(payload))
			if err != nil {
				return
			}
			req.Header.Set("Content-Type", "application/json")
			resp, err := s.httpClient.Do(req)
			if err != nil {
				return
			}
			defer func() { _ = resp.Body.Close() }()
			if resp.StatusCode != http.StatusOK {
				return
			}
			var info map[string]any
			if json.NewDecoder(io.LimitReader(resp.Body, 512<<10)).Decode(&info) != nil {
				return
			}
			if modelInfo, ok := info["model_info"].(map[string]any); ok {
				for k, v := range modelInfo {
					if strings.HasSuffix(k, ".context_length") {
						if n := intFromAny(v); n > 0 {
							models[idx].ContextWindow = n
							if models[idx].MaxTokens > n {
								models[idx].MaxTokens = n
							}
							break
						}
					}
				}
			}
			if caps, ok := info["capabilities"].([]any); ok {
				for _, c := range caps {
					if s, ok := c.(string); ok && strings.EqualFold(s, "thinking") {
						models[idx].Reasoning = true
						if len(models[idx].ThinkingLevelMap) == 0 {
							models[idx].ThinkingLevelMap = defaultCustomThinkingLevelMap()
						}
					}
				}
			}
		}(i)
	}
	wg.Wait()
}
