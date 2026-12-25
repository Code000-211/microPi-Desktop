package daemon

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestParseDiscoveredModelsSkipsLocalAliasAndPopulatesThinkingLevelMap(t *testing.T) {
	body := []byte(`{
		"object": "list",
		"data": [
			{
				"id": "local-current",
				"owned_by": "local-alias"
			},
			{
				"id": "deepseek-v4.1-flash",
				"owned_by": "radiance",
				"max_model_len": 131072
			},
			{
				"id": "llama-3.3-70b-instruct",
				"owned_by": "radiance",
				"max_model_len": 131072
			},
			{
				"id": "qwen4-35b",
				"owned_by": "radiance",
				"max_model_len": 262144,
				"supported_reasoning_efforts": ["none", "low", "high", "xhigh"]
			}
		]
	}`)

	models, ok := parseDiscoveredModels(body, false)
	if !ok {
		t.Fatal("parseDiscoveredModels returned ok=false")
	}
	if len(models) != 3 {
		t.Fatalf("discovered %d models, want 3 (local-current must be skipped): %+v", len(models), models)
	}

	byID := make(map[string]CustomModelConfig, len(models))
	for _, m := range models {
		byID[m.ID] = m
	}
	if _, exists := byID["local-current"]; exists {
		t.Fatal("owned_by=local-alias entry local-current should have been skipped")
	}

	ds, ok := byID["deepseek-v4.1-flash"]
	if !ok {
		t.Fatal("missing deepseek-v4.1-flash")
	}
	if !ds.Reasoning {
		t.Fatal("deepseek-v4.1-flash should be detected as reasoning")
	}
	if ds.ThinkingLevelMap == nil {
		t.Fatal("deepseek-v4.1-flash ThinkingLevelMap is nil")
	}
	for k, want := range map[string]string{"off": "none", "xhigh": "xhigh", "max": "max"} {
		if got := ds.ThinkingLevelMap[k]; got == nil || *got != want {
			t.Fatalf("deepseek-v4.1-flash ThinkingLevelMap[%q] = %v, want %q", k, got, want)
		}
	}

	llama := byID["llama-3.3-70b-instruct"]
	if llama.Reasoning || len(llama.ThinkingLevelMap) != 0 {
		t.Fatalf("non-reasoning llama model mismatch: %+v", llama)
	}

	qwen := byID["qwen4-35b"]
	if !qwen.Reasoning {
		t.Fatal("qwen4-35b with supported_reasoning_efforts should be reasoning")
	}
	if got := qwen.ThinkingLevelMap["off"]; got == nil || *got != "none" {
		t.Fatalf("qwen4-35b ThinkingLevelMap[off] = %v, want \"none\"", got)
	}
	if got := qwen.ThinkingLevelMap["xhigh"]; got == nil || *got != "xhigh" {
		t.Fatalf("qwen4-35b ThinkingLevelMap[xhigh] = %v, want \"xhigh\"", got)
	}
	if got, present := qwen.ThinkingLevelMap["max"]; !present || got != nil {
		t.Fatalf("qwen4-35b ThinkingLevelMap[max] = (%v, %v), want explicit nil", got, present)
	}
}

func TestHandleCustomProviderPutWritesDefaultAndPreservesUserThinkingLevelMap(t *testing.T) {
	agentDir := t.TempDir()
	srv := &Server{
		agentDir:   agentDir,
		hub:        &SessionHub{},
		httpClient: http.DefaultClient,
	}

	// 1. Saving a reasoning model without thinkingLevelMap populates the default map.
	putBody := `{
		"baseUrl": "http://127.0.0.1:8000/v1",
		"api": "openai-completions",
		"models": [
			{"id": "deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash", "reasoning": true, "contextWindow": 131072, "maxTokens": 32768},
			{"id": "llama-3.3-70b", "name": "Llama 3.3 70B", "reasoning": false, "contextWindow": 131072, "maxTokens": 8192}
		]
	}`
	req := httptest.NewRequest(http.MethodPut, "/api/providers/custom/radiance", bytes.NewBufferString(putBody))
	req.SetPathValue("id", "radiance")
	rec := httptest.NewRecorder()
	srv.handleCustomProviderPut(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("first PUT status = %d, body = %s", rec.Code, rec.Body.String())
	}

	readProviderModels := func() map[string]map[string]any {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(agentDir, "models.json"))
		if err != nil {
			t.Fatalf("read models.json: %v", err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("unmarshal models.json: %v", err)
		}
		provs := doc["providers"].(map[string]any)
		rad := provs["radiance"].(map[string]any)
		list := rad["models"].([]any)
		out := make(map[string]map[string]any, len(list))
		for _, item := range list {
			mm := item.(map[string]any)
			out[mm["id"].(string)] = mm
		}
		return out
	}

	models := readProviderModels()
	tlm, ok := models["deepseek-v4.1-flash"]["thinkingLevelMap"].(map[string]any)
	if !ok {
		t.Fatalf("expected thinkingLevelMap on deepseek-v4.1-flash, got %#v", models["deepseek-v4.1-flash"])
	}
	if tlm["off"] != "none" || tlm["xhigh"] != "xhigh" || tlm["max"] != "max" {
		t.Fatalf("unexpected default thinkingLevelMap: %#v", tlm)
	}
	compat, ok := models["deepseek-v4.1-flash"]["compat"].(map[string]any)
	if !ok || compat["requiresReasoningContentOnAssistantMessages"] != true {
		t.Fatalf("expected requiresReasoningContentOnAssistantMessages=true on deepseek-v4.1-flash, got %#v", models["deepseek-v4.1-flash"]["compat"])
	}
	if _, hasTLM := models["llama-3.3-70b"]["thinkingLevelMap"]; hasTLM {
		t.Fatalf("non-reasoning model should not get thinkingLevelMap: %#v", models["llama-3.3-70b"])
	}

	// 2. Hand-edit thinkingLevelMap in models.json, then re-save provider: user map must survive.
	customModelsJSON := `{
  "providers": {
    "radiance": {
      "baseUrl": "http://127.0.0.1:8000/v1",
      "api": "openai-completions",
      "apiKey": "radiance",
      "models": [
        {
          "id": "deepseek-v4.1-flash",
          "name": "DeepSeek V4.1 Flash",
          "reasoning": true,
          "contextWindow": 131072,
          "maxTokens": 32768,
          "thinkingLevelMap": {"off": "none", "medium": null, "max": "max"}
        }
      ]
    }
  }
}`
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(customModelsJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	resaveBody := `{
		"baseUrl": "http://127.0.0.1:8000/v1",
		"api": "openai-completions",
		"models": [
			{
				"id": "deepseek-v4.1-flash",
				"name": "DeepSeek V4.1 Flash Renamed",
				"reasoning": true,
				"thinkingLevelMap": {"off": "none", "xhigh": "xhigh", "max": "max"},
				"contextWindow": 262144,
				"maxTokens": 65536
			}
		]
	}`
	req2 := httptest.NewRequest(http.MethodPut, "/api/providers/custom/radiance", bytes.NewBufferString(resaveBody))
	req2.SetPathValue("id", "radiance")
	rec2 := httptest.NewRecorder()
	srv.handleCustomProviderPut(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("second PUT status = %d, body = %s", rec2.Code, rec2.Body.String())
	}

	modelsAfter := readProviderModels()
	tlmAfter, ok := modelsAfter["deepseek-v4.1-flash"]["thinkingLevelMap"].(map[string]any)
	if !ok {
		t.Fatalf("thinkingLevelMap missing after re-save: %#v", modelsAfter["deepseek-v4.1-flash"])
	}
	if _, hasMedium := tlmAfter["medium"]; !hasMedium || tlmAfter["medium"] != nil {
		t.Fatalf("user-configured null medium entry lost on re-save: %#v", tlmAfter)
	}
	if _, hasXHigh := tlmAfter["xhigh"]; hasXHigh {
		t.Fatalf("user-configured thinkingLevelMap was overwritten with default xhigh: %#v", tlmAfter)
	}
}
