package memory

import (
	"math"
	"regexp"
	"sort"
	"strings"
)

const (
	// minHighEntropyBits is the minimum Shannon entropy (bits per character)
	// required for context-gated high_entropy_secret matches. Pure hex strings
	// (including SHA-256 digests) are mathematically bounded at 4.0 bits/char.
	minHighEntropyBits = 4.2

	// minHighEntropyClasses requires mixed character classes (lower, upper,
	// digit, symbol) so single-class strings, placeholders, and hex hashes do
	// not trigger the high-entropy detector.
	minHighEntropyClasses = 3
)

// SecretMatch identifies a secret or PII rule hit and the field name where it
// occurred. The matched secret text is never stored or returned.
type SecretMatch struct {
	RuleID string
	Field  string
}

type secretRule struct {
	id         string
	pattern    *regexp.Regexp
	groupIndex int // 0 replaces the full match; >0 replaces only that capture group.
	validate   func(text string, start, end int) bool
}

type matchedSpan struct {
	start  int
	end    int
	ruleID string
}

var (
	redactedTokenRE = regexp.MustCompile(`^\[REDACTED:[a-z0-9_]+\]$`)
	sshHostNameRE   = regexp.MustCompile(`(?i)^HostName\s+(\S+)$`)

	// Ordered from most specific to most general so higher-priority rules
	// claim overlapping spans before broader patterns run.
	secretRules = []secretRule{
		{
			id:      "pem_private_key",
			pattern: regexp.MustCompile(`-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----(?:[\s\S]*?-----END (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|(?:\r?\n[+-]?[A-Za-z0-9+/= :_-]{16,})+)?`),
		},
		{
			id:      "aws_access_key",
			pattern: regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`),
		},
		{
			id:      "gcp_api_key",
			pattern: regexp.MustCompile(`AIza[0-9A-Za-z_-]{35}`),
		},
		{
			id:      "azure_storage_key",
			pattern: regexp.MustCompile(`AccountKey=[A-Za-z0-9+/=]{40,}`),
		},
		{
			id:      "anthropic_api_key",
			pattern: regexp.MustCompile(`sk-ant-[A-Za-z0-9_-]{20,}`),
		},
		{
			id:      "openai_api_key",
			pattern: regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{20,}`),
			validate: func(text string, start, end int) bool {
				return !strings.HasPrefix(text[start:end], "sk-ant-")
			},
		},
		{
			id:      "github_pat",
			pattern: regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b`),
		},
		{
			id:      "gitlab_pat",
			pattern: regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{20,}`),
		},
		{
			id:      "jwt_token",
			pattern: regexp.MustCompile(`eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`),
		},
		{
			id:      "bearer_token",
			pattern: regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{20,}`),
		},
		{
			id:      "uri_credential",
			pattern: regexp.MustCompile(`[a-zA-Z][a-zA-Z0-9+.-]*://[^\s:@/]+:[^\s@/]+@[^\s/"')\]>,;]+`),
		},
		{
			id:         "high_entropy_secret",
			pattern:    regexp.MustCompile(`(?i)(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret)\s*[:=]\s*["']?([A-Za-z0-9+/=_-]{20,})["']?`),
			groupIndex: 1,
			validate:   isHighEntropySecret,
		},
	}

	// PII rules are opt-in and only evaluated when includePII is true.
	// pii_ssh_host runs before pii_email and pii_private_ipv4 so "ssh user@host"
	// is classified as a single SSH host hit.
	piiRules = []secretRule{
		{
			id:      "pii_ssh_host",
			pattern: regexp.MustCompile(`(?i)(?:\bssh\s+(?:(?:-[A-Za-z]\s+\S+|-[A-Za-z]+)\s+)*[^\s@]+@[^\s]+|\bHostName\s+\S+)`),
			validate: func(text string, start, end int) bool {
				match := text[start:end]
				if sub := sshHostNameRE.FindStringSubmatch(match); sub != nil {
					if redactedTokenRE.MatchString(sub[1]) {
						return false
					}
				}
				return true
			},
		},
		{
			id:      "pii_email",
			pattern: regexp.MustCompile(`\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b`),
			validate: func(text string, start, _ int) bool {
				return start < 3 || text[start-3:start] != "://"
			},
		},
		{
			id:      "pii_private_ipv4",
			pattern: regexp.MustCompile(`\b(?:10(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}|192\.168(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2})\b`),
			validate: func(text string, start, end int) bool {
				if start > 0 && text[start-1] == '.' {
					return false
				}
				if end < len(text) && text[end] == '.' {
					return false
				}
				return true
			},
		},
		{
			id:      "pii_private_ipv6",
			pattern: regexp.MustCompile(`(?i)\b(?:f[cd][0-9a-f]{2}|fe80):[0-9a-f:]*[0-9a-f](?:%[A-Za-z0-9_.-]+)?\b`),
		},
	}

	placeholderSubstrings = []string{
		"your_api_key",
		"your_secret",
		"your_token",
		"your_password",
		"placeholder",
		"changeme",
		"replace_me",
		"replaceme",
		"example_key",
		"example_token",
		"example_secret",
		"dummy_",
		"sample_",
		"todo_",
		"xxxx",
		"redacted",
	}
)

// ScanSecrets inspects each field value for secret patterns (and opt-in PII
// patterns when includePII is true), skipping rule IDs present in allowlist.
// Map keys are iterated in sorted order so returned matches are deterministic.
// Matched secret text is never included in the returned slice.
func ScanSecrets(fields map[string]string, includePII bool, allowlist []string) []SecretMatch {
	if len(fields) == 0 {
		return nil
	}
	allowSet := buildAllowSet(allowlist)
	keys := sortedMapKeys(fields)
	var matches []SecretMatch
	for _, field := range keys {
		_, ruleIDs := findSecretSpans(fields[field], includePII, allowSet)
		for _, ruleID := range ruleIDs {
			matches = append(matches, SecretMatch{
				RuleID: ruleID,
				Field:  field,
			})
		}
	}
	return matches
}

// RedactSecrets replaces every detected secret (and PII when includePII is true)
// with [REDACTED:<rule_id>], skipping rule IDs in allowlist and already-redacted
// tokens. It returns the sanitized text and the sorted unique rule IDs triggered.
func RedactSecrets(text string, includePII bool, allowlist []string) (redacted string, ruleIDs []string) {
	return redactWithAllowSet(text, includePII, buildAllowSet(allowlist))
}

// ApplySecretGuard enforces the configured secret guard mode across fields.
//   - "off": returns inputs unchanged, nil, nil, false.
//   - "redact": replaces matches with [REDACTED:<rule_id>], returning a sanitized
//     copy, sorted unique rule IDs, sorted unique matched field names, and false.
//   - "block" (or empty/default): detects matches without modifying input,
//     returning nil, sorted unique rule IDs, sorted unique matched field names,
//     and len(ruleIDs) > 0.
func ApplySecretGuard(fields map[string]string, mode string, includePII bool, allowlist []string) (sanitized map[string]string, ruleIDs []string, matchFields []string, blocked bool) {
	normalizedMode := strings.ToLower(strings.TrimSpace(mode))
	if normalizedMode == "off" {
		return fields, nil, nil, false
	}
	if len(fields) == 0 {
		if normalizedMode == "redact" {
			return map[string]string{}, nil, nil, false
		}
		return nil, nil, nil, false
	}

	allowSet := buildAllowSet(allowlist)
	keys := sortedMapKeys(fields)
	ruleSet := make(map[string]struct{})
	var fieldsMatched []string

	if normalizedMode == "redact" {
		sanitized = make(map[string]string, len(fields))
		for _, field := range keys {
			redacted, ids := redactWithAllowSet(fields[field], includePII, allowSet)
			sanitized[field] = redacted
			if len(ids) > 0 {
				fieldsMatched = append(fieldsMatched, field)
				for _, id := range ids {
					ruleSet[id] = struct{}{}
				}
			}
		}
		return sanitized, sortedSetKeys(ruleSet), fieldsMatched, false
	}

	// Default/empty or "block" fails closed.
	for _, field := range keys {
		_, ids := findSecretSpans(fields[field], includePII, allowSet)
		if len(ids) > 0 {
			fieldsMatched = append(fieldsMatched, field)
			for _, id := range ids {
				ruleSet[id] = struct{}{}
			}
		}
	}
	ruleIDs = sortedSetKeys(ruleSet)
	return nil, ruleIDs, fieldsMatched, len(ruleIDs) > 0
}

func redactWithAllowSet(text string, includePII bool, allowSet map[string]bool) (string, []string) {
	spans, ruleIDs := findSecretSpans(text, includePII, allowSet)
	if len(spans) == 0 {
		return text, nil
	}
	sort.Slice(spans, func(i, j int) bool {
		return spans[i].start < spans[j].start
	})
	var b strings.Builder
	cursor := 0
	for _, sp := range spans {
		if sp.start < cursor {
			continue
		}
		b.WriteString(text[cursor:sp.start])
		b.WriteString("[REDACTED:")
		b.WriteString(sp.ruleID)
		b.WriteByte(']')
		cursor = sp.end
	}
	b.WriteString(text[cursor:])
	return b.String(), ruleIDs
}

func findSecretSpans(text string, includePII bool, allowSet map[string]bool) ([]matchedSpan, []string) {
	if text == "" {
		return nil, nil
	}
	var claimed []matchedSpan
	ruleSet := make(map[string]struct{})

	runRules := func(rules []secretRule) {
		for _, rule := range rules {
			if allowSet[strings.ToLower(rule.id)] {
				continue
			}
			indices := rule.pattern.FindAllStringSubmatchIndex(text, -1)
			for _, idx := range indices {
				slot := rule.groupIndex * 2
				if slot+1 >= len(idx) || idx[slot] < 0 || idx[slot+1] < 0 {
					continue
				}
				start, end := idx[slot], idx[slot+1]
				if redactedTokenRE.MatchString(text[start:end]) {
					continue
				}
				if rule.validate != nil && !rule.validate(text, start, end) {
					continue
				}
				if overlapsAny(claimed, start, end) {
					continue
				}
				claimed = append(claimed, matchedSpan{
					start:  start,
					end:    end,
					ruleID: rule.id,
				})
				ruleSet[rule.id] = struct{}{}
			}
		}
	}

	runRules(secretRules)
	if includePII {
		runRules(piiRules)
	}
	if len(claimed) == 0 {
		return nil, nil
	}
	return claimed, sortedSetKeys(ruleSet)
}

func overlapsAny(spans []matchedSpan, start, end int) bool {
	for _, sp := range spans {
		if start < sp.end && end > sp.start {
			return true
		}
	}
	return false
}

func isHighEntropySecret(text string, start, end int) bool {
	candidate := text[start:end]
	if len(candidate) < 20 {
		return false
	}
	if isLikelyFilePath(candidate) {
		return false
	}
	if isPlaceholderValue(candidate) {
		return false
	}
	if countCharClasses(candidate) < minHighEntropyClasses {
		return false
	}
	return shannonEntropy(candidate) >= minHighEntropyBits
}

func isLikelyFilePath(s string) bool {
	if strings.HasPrefix(s, "./") || strings.HasPrefix(s, "../") || strings.HasPrefix(s, "~/") {
		return true
	}
	if strings.HasPrefix(s, "/") && strings.Count(s, "/") >= 2 && !strings.ContainsAny(s, "+=") {
		return true
	}
	return false
}

func isPlaceholderValue(s string) bool {
	lower := strings.ToLower(s)
	for _, p := range placeholderSubstrings {
		if strings.Contains(lower, p) {
			return true
		}
	}
	return false
}

func countCharClasses(s string) int {
	var hasLower, hasUpper, hasDigit, hasSymbol bool
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z':
			hasLower = true
		case c >= 'A' && c <= 'Z':
			hasUpper = true
		case c >= '0' && c <= '9':
			hasDigit = true
		default:
			hasSymbol = true
		}
	}
	classes := 0
	if hasLower {
		classes++
	}
	if hasUpper {
		classes++
	}
	if hasDigit {
		classes++
	}
	if hasSymbol {
		classes++
	}
	return classes
}

func shannonEntropy(s string) float64 {
	if len(s) == 0 {
		return 0
	}
	var counts [256]int
	for i := 0; i < len(s); i++ {
		counts[s[i]]++
	}
	length := float64(len(s))
	var entropy float64
	for _, count := range counts {
		if count == 0 {
			continue
		}
		p := float64(count) / length
		entropy -= p * math.Log2(p)
	}
	return entropy
}

func buildAllowSet(allowlist []string) map[string]bool {
	if len(allowlist) == 0 {
		return nil
	}
	set := make(map[string]bool, len(allowlist))
	for _, item := range allowlist {
		normalized := strings.ToLower(strings.TrimSpace(item))
		if normalized != "" {
			set[normalized] = true
		}
	}
	return set
}

func sortedMapKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func sortedSetKeys(m map[string]struct{}) []string {
	if len(m) == 0 {
		return nil
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
