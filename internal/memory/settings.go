package memory

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
)

const (
	// SecretGuardBlock rejects writes containing detected secrets or opt-in PII.
	SecretGuardBlock = "block"
	// SecretGuardRedact replaces detected secrets or opt-in PII with redaction placeholders.
	SecretGuardRedact = "redact"
	// SecretGuardOff disables secret and PII scanning on the write gateway.
	SecretGuardOff = "off"

	// DefaultAutoRecallMinScore is the default weighted BM25 floor for turn-start auto-recall.
	// Set to 0.0 so small corpora (N < 21, where FTS5 IDF yields low/zero BM25 scores even on
	// exact subject matches) still recall cleanly; users with large corpora can raise it.
	DefaultAutoRecallMinScore = 0.0
	// DefaultSimilarityThreshold is the default near-duplicate/paraphrased-tombstone score threshold.
	DefaultSimilarityThreshold = 0.55
)

// Settings holds persistent memory configuration in ~/.micropi/agent/memory.json.
// Memory is strictly opt-in: Enabled defaults to false.
type Settings struct {
	// Enabled turns the memory subsystem on. Defaults to false (opt-in).
	Enabled bool `json:"enabled"`
	// AutoRecall injects bounded verified memories at turn start when Enabled is true.
	AutoRecall bool `json:"autoRecall"`
	// AutoRecallLimit caps the number of memories injected on auto-recall.
	AutoRecallLimit int `json:"autoRecallLimit"`
	// AutoRecallMaxChars caps the total characters injected on auto-recall.
	AutoRecallMaxChars int `json:"autoRecallMaxChars"`
	// AutoRecallMinScore sets the minimum weighted BM25 score required for turn-start auto-recall hits.
	AutoRecallMinScore float64 `json:"autoRecallMinScore"`
	// ReviewIntervalDays controls after how many days a verified memory becomes due for human re-review (0 disables periodic review).
	ReviewIntervalDays int `json:"reviewIntervalDays"`
	// IncludeSystemInRecall fans project recall out to include system-wide facts (ScopeSystem).
	IncludeSystemInRecall bool `json:"includeSystemInRecall"`
	// CheckFileStaleness checks stored evidence file hashes against the repo on recall.
	CheckFileStaleness bool `json:"checkFileStaleness"`
	// SecretGuard selects secret/PII handling on writes: "block", "redact", or "off".
	SecretGuard string `json:"secretGuard"`
	// SecretGuardPII enables opt-in PII patterns (emails, private IPs, SSH hostnames) in the secret guard.
	SecretGuardPII bool `json:"secretGuardPII"`
	// SecretGuardAllowlist lists secret-guard rule IDs exempt from enforcement.
	SecretGuardAllowlist []string `json:"secretGuardAllowlist,omitempty"`
	// SimilarityThreshold sets the dynamic overlap score threshold for near-duplicate and tombstone warnings.
	SimilarityThreshold float64 `json:"similarityThreshold"`
}

// DefaultSettings returns the opt-in defaults (memory disabled until explicitly enabled).
func DefaultSettings() Settings {
	return Settings{
		Enabled:               false,
		AutoRecall:            true,
		AutoRecallLimit:       5,
		AutoRecallMaxChars:    2000,
		AutoRecallMinScore:    DefaultAutoRecallMinScore,
		ReviewIntervalDays:    DefaultReviewIntervalDays,
		IncludeSystemInRecall: true,
		CheckFileStaleness:    true,
		SecretGuard:           SecretGuardBlock,
		SecretGuardPII:        false,
		SecretGuardAllowlist:  nil,
		SimilarityThreshold:   DefaultSimilarityThreshold,
	}
}

func normalizeSettings(s *Settings) {
	defs := DefaultSettings()
	if s.AutoRecallLimit <= 0 {
		s.AutoRecallLimit = defs.AutoRecallLimit
	}
	if s.AutoRecallMaxChars <= 0 {
		s.AutoRecallMaxChars = defs.AutoRecallMaxChars
	}
	if s.AutoRecallMinScore < 0 || math.IsNaN(s.AutoRecallMinScore) || math.IsInf(s.AutoRecallMinScore, 0) {
		s.AutoRecallMinScore = 0
	}
	if s.ReviewIntervalDays < 0 {
		s.ReviewIntervalDays = DefaultReviewIntervalDays
	}
	switch strings.ToLower(strings.TrimSpace(s.SecretGuard)) {
	case SecretGuardBlock:
		s.SecretGuard = SecretGuardBlock
	case SecretGuardRedact:
		s.SecretGuard = SecretGuardRedact
	case SecretGuardOff:
		s.SecretGuard = SecretGuardOff
	default:
		s.SecretGuard = SecretGuardBlock
	}
	if s.SimilarityThreshold <= 0 || s.SimilarityThreshold > 1 || math.IsNaN(s.SimilarityThreshold) {
		s.SimilarityThreshold = DefaultSimilarityThreshold
	}
}

var agentDirFunc atomic.Pointer[func() (string, error)]

// SetAgentDir configures the callback that resolves the µPi agent config directory.
func SetAgentDir(fn func() (string, error)) { agentDirFunc.Store(&fn) }

// SettingsPath returns the path to memory.json inside the µPi agent directory.
func SettingsPath() string {
	if fn := agentDirFunc.Load(); fn != nil {
		if resolved, err := (*fn)(); err == nil && resolved != "" {
			return filepath.Join(resolved, "memory.json")
		}
	}
	if dir := os.Getenv("MICROPI_CODING_AGENT_DIR"); dir != "" {
		return filepath.Join(dir, "memory.json")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(".", ".micropi", "agent", "memory.json")
	}
	return filepath.Join(home, ".micropi", "agent", "memory.json")
}

// LoadSettings reads memory.json over DefaultSettings. A missing or invalid file returns defaults.
func LoadSettings() Settings {
	s := DefaultSettings()
	data, err := os.ReadFile(SettingsPath())
	if err != nil {
		return s
	}
	if json.Unmarshal(data, &s) != nil {
		return DefaultSettings()
	}
	normalizeSettings(&s)
	return s
}

// IsEnabled reports whether persistent memory has been explicitly opted into via MICROPI_MEMORY
// or memory.json. Explicit env values ("off"/"0"/"false" vs "on"/"1"/"true") take precedence.
func IsEnabled() bool {
	if v := strings.TrimSpace(strings.ToLower(os.Getenv("MICROPI_MEMORY"))); v != "" {
		switch v {
		case "1", "on", "true", "yes":
			return true
		case "0", "off", "false", "no":
			return false
		}
	}
	return LoadSettings().Enabled
}

// SaveSettings atomically persists s to memory.json.
func SaveSettings(s Settings) error {
	normalizeSettings(&s)
	path := SettingsPath()
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	f, err := os.CreateTemp(dir, ".memory-*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	cleanup := func() {
		_ = f.Close()
		_ = os.Remove(tmp)
	}
	if err := f.Chmod(0o600); err != nil {
		cleanup()
		return err
	}
	if _, err := f.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// SaveEnabled updates the enabled flag in memory.json while preserving other settings.
func SaveEnabled(enabled bool) error {
	s := LoadSettings()
	s.Enabled = enabled
	return SaveSettings(s)
}
