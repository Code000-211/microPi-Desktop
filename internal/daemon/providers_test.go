package daemon

import (
	"testing"
)

func TestParseDiscoveredModelsFiltersLocalAlias(t *testing.T) {
	body := []byte(`{
		"data": [
			{"id": "local-current", "owned_by": "local-alias", "context_length": 131072},
			{"id": "deepseek-v4.1-flash", "owned_by": "radiance", "context_length": 262144}
		]
	}`)
	models, ok := parseDiscoveredModels(body, false)
	if !ok {
		t.Fatal("expected parseDiscoveredModels to succeed")
	}
	if len(models) != 1 || models[0].ID != "deepseek-v4.1-flash" {
		t.Fatalf("expected only deepseek-v4.1-flash (local-alias filtered), got %+v", models)
	}
	if !models[0].Reasoning {
		t.Fatalf("expected deepseek-v4.1-flash to have Reasoning=true")
	}
}

func TestDefaultReasoningThinkingLevelMapIncludesXHighAndMax(t *testing.T) {
	m := defaultReasoningThinkingLevelMap()
	if m["off"] != "none" || m["xhigh"] != "xhigh" || m["max"] != "max" {
		t.Fatalf("unexpected defaultReasoningThinkingLevelMap: %+v", m)
	}
}
