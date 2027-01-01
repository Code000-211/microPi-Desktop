package memory

import (
	"context"
	"database/sql"
	"math"
	"sort"
	"strings"
	"time"
	"unicode"
)

const maxSimilarResults = 5

// ComputeTextSimilarity computes a deterministic [0, 1] similarity score
// between two strings using a weighted blend of token Jaccard (0.6) and
// character 3-gram Jaccard (0.4) after NormalizeText.
func ComputeTextSimilarity(a, b string) float64 {
	na := NormalizeText(a)
	nb := NormalizeText(b)
	if na == "" || nb == "" {
		return 0
	}
	if na == nb {
		return 1.0
	}
	tokSim := jaccardSets(whitespaceTokens(na), whitespaceTokens(nb))
	triSim := jaccardSets(charTrigrams(na), charTrigrams(nb))
	score := 0.6*tokSim + 0.4*triSim
	return clamp01(score)
}

func computeContentSimilarity(a, b string) float64 {
	na := NormalizeText(a)
	nb := NormalizeText(b)
	if na == "" || nb == "" {
		return 0
	}
	if na == nb {
		return 1.0
	}
	toksA := identifierContentTokens(na)
	toksB := identifierContentTokens(nb)
	if len(toksA) == 0 || len(toksB) == 0 {
		return ComputeTextSimilarity(na, nb)
	}
	tokSim := jaccardSets(toksA, toksB)
	triSim := jaccardSets(charTrigrams(joinSortedSet(toksA)), charTrigrams(joinSortedSet(toksB)))
	return clamp01(0.6*tokSim + 0.4*triSim)
}

func joinSortedSet(s map[string]struct{}) string {
	keys := make([]string, 0, len(s))
	for k := range s {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return strings.Join(keys, " ")
}

func similarityScoreForClaim(queryFull, queryVal, candFull, candVal string) float64 {
	fullSim := ComputeTextSimilarity(queryFull, candFull)
	contentSim := computeContentSimilarity(queryFull, candFull)
	best := math.Max(fullSim, contentSim)
	if len(identifierContentTokens(NormalizeText(queryVal))) >= 3 && len(identifierContentTokens(NormalizeText(candVal))) >= 3 {
		valSim := math.Max(ComputeTextSimilarity(queryVal, candVal), computeContentSimilarity(queryVal, candVal))
		best = math.Max(best, 0.85*valSim)
	}
	return clamp01(best)
}

// FindSimilar returns near-duplicate verified memories and paraphrased active
// tombstones in the bound scope (and ScopeSystem when includeSystem is true).
func (h *ScopedHandle) FindSimilar(ctx context.Context, subject, predicate, value, excludeID string, includeSystem bool, threshold float64) (verified []SimilarMatch, tombstones []SimilarMatch, err error) {
	conn, err := h.store.db.Conn(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = conn.Close() }()
	return findSimilarAtConn(ctx, conn, h.scopeKey, subject, predicate, value, excludeID, includeSystem, threshold, h.store.now())
}

// FindSimilarForMemory returns near-duplicate verified memories and paraphrased
// active tombstones relative to an existing memory in the bound scope.
func (h *ScopedHandle) FindSimilarForMemory(ctx context.Context, memoryID string, includeSystem bool, threshold float64) (verified []SimilarMatch, tombstones []SimilarMatch, err error) {
	conn, err := h.store.db.Conn(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = conn.Close() }()

	mem, err := getMemoryConn(ctx, conn, h.scopeKey, memoryID)
	if err != nil {
		return nil, nil, err
	}
	return findSimilarAtConn(ctx, conn, h.scopeKey, mem.Subject, mem.Predicate, mem.Value, mem.ID, includeSystem, threshold, h.store.now())
}

func findSimilarConn(ctx context.Context, conn *sql.Conn, scopeKey, subject, predicate, value, excludeID string, includeSystem bool, threshold float64) (verified []SimilarMatch, tombstones []SimilarMatch, err error) {
	return findSimilarAtConn(ctx, conn, scopeKey, subject, predicate, value, excludeID, includeSystem, threshold, time.Now().UTC())
}

func findSimilarAtConn(ctx context.Context, conn *sql.Conn, scopeKey, subject, predicate, value, excludeID string, includeSystem bool, threshold float64, now time.Time) (verified []SimilarMatch, tombstones []SimilarMatch, err error) {
	if threshold <= 0 || math.IsNaN(threshold) || math.IsInf(threshold, 0) {
		threshold = DefaultSimilarityThreshold
	}
	queryFull := strings.TrimSpace(subject + " " + predicate + " " + value)
	if NormalizeText(queryFull) == "" {
		return nil, nil, nil
	}

	scopes := []string{scopeKey}
	if includeSystem && scopeKey != ScopeSystem {
		scopes = append(scopes, ScopeSystem)
	}
	placeholders, scopeArgs := scopePlaceholders(scopes)

	// 1. Scan verified memories in allowed scopes.
	memArgs := append([]any{string(StatusVerified)}, scopeArgs...)
	memQuery := `
		SELECT id, scope_key, kind, subject, predicate, value
		FROM memories
		WHERE status = ? AND scope_key IN (` + placeholders + `)`
	if excludeID != "" {
		memQuery += ` AND id != ?`
		memArgs = append(memArgs, excludeID)
	}

	memRows, err := conn.QueryContext(ctx, memQuery, memArgs...)
	if err != nil {
		return nil, nil, err
	}
	type memCandidate struct {
		id, scopeKey, kind, subject, predicate, value string
	}
	var memCandidates []memCandidate
	for memRows.Next() {
		var c memCandidate
		if err := memRows.Scan(&c.id, &c.scopeKey, &c.kind, &c.subject, &c.predicate, &c.value); err != nil {
			_ = memRows.Close()
			return nil, nil, err
		}
		memCandidates = append(memCandidates, c)
	}
	if err := memRows.Err(); err != nil {
		_ = memRows.Close()
		return nil, nil, err
	}
	_ = memRows.Close()

	for _, c := range memCandidates {
		candFull := strings.TrimSpace(c.subject + " " + c.predicate + " " + c.value)
		score := similarityScoreForClaim(queryFull, value, candFull, c.value)
		if score >= threshold {
			verified = append(verified, SimilarMatch{
				ID:        c.id,
				ScopeKey:  c.scopeKey,
				Subject:   c.subject,
				Predicate: c.predicate,
				Value:     c.value,
				Kind:      c.kind,
				Score:     score,
			})
		}
	}
	verified = sortAndCapSimilar(verified)

	// 2. Scan active tombstones in allowed scopes.
	rvArgs := append(append([]any{}, scopeArgs...), formatTime(now))
	rvQuery := `
		SELECT id, scope_key, canonical_key, normalized_value, reason
		FROM rejected_values
		WHERE scope_key IN (` + placeholders + `)
		  AND (expires_at IS NULL OR expires_at = '' OR expires_at > ?)`
	rvRows, err := conn.QueryContext(ctx, rvQuery, rvArgs...)
	if err != nil {
		return nil, nil, err
	}
	type rvCandidate struct {
		id, scopeKey, canonicalKey, normalizedValue, reason string
	}
	var rvCandidates []rvCandidate
	for rvRows.Next() {
		var c rvCandidate
		if err := rvRows.Scan(&c.id, &c.scopeKey, &c.canonicalKey, &c.normalizedValue, &c.reason); err != nil {
			_ = rvRows.Close()
			return nil, nil, err
		}
		rvCandidates = append(rvCandidates, c)
	}
	if err := rvRows.Err(); err != nil {
		_ = rvRows.Close()
		return nil, nil, err
	}
	_ = rvRows.Close()

	for _, c := range rvCandidates {
		subj, pred, _ := strings.Cut(c.canonicalKey, "::")
		candFull := strings.TrimSpace(strings.ReplaceAll(c.canonicalKey, "::", " ") + " " + c.normalizedValue)
		score := similarityScoreForClaim(queryFull, value, candFull, c.normalizedValue)
		if score >= threshold {
			tombstones = append(tombstones, SimilarMatch{
				ID:        c.id,
				ScopeKey:  c.scopeKey,
				Subject:   subj,
				Predicate: pred,
				Value:     c.normalizedValue,
				Kind:      "tombstone",
				Reason:    c.reason,
				Score:     score,
			})
		}
	}
	tombstones = sortAndCapSimilar(tombstones)

	return verified, tombstones, nil
}

func sortAndCapSimilar(matches []SimilarMatch) []SimilarMatch {
	if len(matches) == 0 {
		return nil
	}
	sort.Slice(matches, func(i, j int) bool {
		if matches[i].Score != matches[j].Score {
			return matches[i].Score > matches[j].Score
		}
		return matches[i].ID < matches[j].ID
	})
	if len(matches) > maxSimilarResults {
		return matches[:maxSimilarResults]
	}
	return matches
}

func scopePlaceholders(scopes []string) (string, []any) {
	placeholders := make([]string, len(scopes))
	args := make([]any, len(scopes))
	for i, s := range scopes {
		placeholders[i] = "?"
		args[i] = s
	}
	return strings.Join(placeholders, ", "), args
}

func whitespaceTokens(normalized string) map[string]struct{} {
	out := make(map[string]struct{})
	for _, raw := range strings.Fields(normalized) {
		tok := strings.TrimFunc(raw, func(r rune) bool {
			return !unicode.IsLetter(r) && !unicode.IsDigit(r)
		})
		if tok != "" {
			out[tok] = struct{}{}
		}
	}
	return out
}

// identifierContentTokens splits identifiers on '_', '-', '=', '/', ':', and
// punctuation and drops stop words via isStopWord so paraphrased claims sharing
// technical terms (e.g. sqlite-build vs sqlite_cgo) are matched reliably.
func identifierContentTokens(normalized string) map[string]struct{} {
	out := make(map[string]struct{})
	var cur strings.Builder
	flush := func() {
		if cur.Len() == 0 {
			return
		}
		tok := cur.String()
		cur.Reset()
		if !isStopWord(tok) {
			out[tok] = struct{}{}
		}
	}
	for _, r := range normalized {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur.WriteRune(r)
		} else {
			flush()
		}
	}
	flush()
	return out
}

func charTrigrams(normalized string) map[string]struct{} {
	out := make(map[string]struct{})
	runes := []rune(normalized)
	if len(runes) == 0 {
		return out
	}
	if len(runes) < 3 {
		out[normalized] = struct{}{}
		return out
	}
	for i := 0; i <= len(runes)-3; i++ {
		out[string(runes[i:i+3])] = struct{}{}
	}
	return out
}

func jaccardSets(a, b map[string]struct{}) float64 {
	if len(a) == 0 && len(b) == 0 {
		return 0
	}
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	if len(a) > len(b) {
		a, b = b, a
	}
	inter := 0
	for k := range a {
		if _, ok := b[k]; ok {
			inter++
		}
	}
	union := len(a) + len(b) - inter
	if union == 0 {
		return 0
	}
	return float64(inter) / float64(union)
}

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
