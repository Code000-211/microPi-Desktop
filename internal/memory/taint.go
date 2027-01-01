package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode"
)

// hasTaintOverlap reports whether two memories share either a normalized file
// path or sufficient meaningful non-stop-word tokens to warrant a retraction
// taint warning.
func hasTaintOverlap(aTokens, bTokens map[string]bool, aFiles, bFiles []string) bool {
	if len(aFiles) > 0 && len(bFiles) > 0 {
		aSet := make(map[string]struct{}, len(aFiles))
		for _, p := range aFiles {
			if norm := normalizeTaintPath(p); norm != "" {
				aSet[norm] = struct{}{}
			}
		}
		for _, p := range bFiles {
			if norm := normalizeTaintPath(p); norm != "" {
				if _, ok := aSet[norm]; ok {
					return true
				}
			}
		}
	}

	if len(aTokens) == 0 || len(bTokens) == 0 {
		return false
	}
	shared := 0
	for tok := range aTokens {
		if bTokens[tok] {
			shared++
		}
	}
	minRequired := 2
	if len(aTokens) <= 3 || len(bTokens) <= 3 {
		minRequired = 1
	}
	return shared >= minRequired
}

func taintContentTokens(s string) map[string]bool {
	normalized := NormalizeText(s)
	out := make(map[string]bool)
	var cur strings.Builder
	flush := func() {
		if cur.Len() == 0 {
			return
		}
		tok := cur.String()
		cur.Reset()
		if len([]rune(tok)) < 2 || isStopWord(tok) {
			return
		}
		out[tok] = true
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

func normalizeTaintPath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.ToSlash(filepath.Clean(trimmed))
	cleaned = strings.TrimPrefix(cleaned, "./")
	if cleaned == "." {
		return ""
	}
	return cleaned
}

func collectMemoryFilesConn(ctx context.Context, conn *sql.Conn, memoryID string, verifiedHashes map[string]string) ([]string, error) {
	seen := make(map[string]struct{})
	add := func(p string) {
		if norm := normalizeTaintPath(p); norm != "" {
			seen[norm] = struct{}{}
		}
	}
	for p := range verifiedHashes {
		add(p)
	}

	rows, err := conn.QueryContext(ctx, `
		SELECT e.file_paths_json, e.file_hashes_json
		FROM evidence e
		JOIN memory_evidence me ON me.evidence_id = e.id
		WHERE me.memory_id = ?`, memoryID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var pathsJSON, hashesJSON string
		if err := rows.Scan(&pathsJSON, &hashesJSON); err != nil {
			return nil, err
		}
		var paths []string
		if err := json.Unmarshal([]byte(pathsJSON), &paths); err == nil {
			for _, p := range paths {
				add(p)
			}
		}
		var hashes map[string]string
		if err := json.Unmarshal([]byte(hashesJSON), &hashes); err == nil {
			for p := range hashes {
				add(p)
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(seen) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out, nil
}

// taintDownstreamConn appends an advisory stale_reason to verified memories
// whose evidence was created in a session after that session recalled the now-
// retracted memory, provided lexical or file-path overlap exists.
// Retracted system memories check retrieval events and verified memories across
// all scopes so downstream project memories are also flagged.
func taintDownstreamConn(ctx context.Context, conn *sql.Conn, retracted Memory, now time.Time) (int, error) {
	retractedFiles, err := collectMemoryFilesConn(ctx, conn, retracted.ID, retracted.VerifiedFileHashes)
	if err != nil {
		return 0, err
	}
	retractedTokens := taintContentTokens(retracted.Subject + " " + retracted.Predicate + " " + retracted.Value)

	// 1. Find earliest recall timestamp per session where retracted.ID was injected.
	likePattern := `%"` + escapeLike(retracted.ID) + `"%`
	evQuery := `
		SELECT session_id, ts, injected_ids_json
		FROM retrieval_events
		WHERE session_id != '' AND injected_ids_json LIKE ? ESCAPE '\'`
	evArgs := []any{likePattern}
	if retracted.ScopeKey != ScopeSystem {
		evQuery += ` AND scope_key = ?`
		evArgs = append(evArgs, retracted.ScopeKey)
	}

	evRows, err := conn.QueryContext(ctx, evQuery, evArgs...)
	if err != nil {
		return 0, err
	}
	earliestTS := make(map[string]time.Time)
	for evRows.Next() {
		var sessionID, tsStr, injectedJSON string
		if err := evRows.Scan(&sessionID, &tsStr, &injectedJSON); err != nil {
			_ = evRows.Close()
			return 0, err
		}
		var injectedIDs []string
		if err := json.Unmarshal([]byte(injectedJSON), &injectedIDs); err != nil {
			continue
		}
		matched := false
		for _, id := range injectedIDs {
			if id == retracted.ID {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		ts := parseTime(tsStr)
		if prev, ok := earliestTS[sessionID]; !ok || ts.Before(prev) {
			earliestTS[sessionID] = ts
		}
	}
	if err := evRows.Err(); err != nil {
		_ = evRows.Close()
		return 0, err
	}
	_ = evRows.Close()

	if len(earliestTS) == 0 {
		return 0, nil
	}

	// 2. Collect verified downstream memories and their linked evidence metadata.
	memQuery := `
		SELECT m.id, m.scope_key, m.subject, m.predicate, m.value, m.stale_reason,
		       m.verified_file_hashes_json, e.session_id, e.created_at,
		       e.file_paths_json, e.file_hashes_json
		FROM memories m
		JOIN memory_evidence me ON me.memory_id = m.id
		JOIN evidence e ON e.id = me.evidence_id
		WHERE m.status = ? AND m.id != ?`
	memArgs := []any{string(StatusVerified), retracted.ID}
	if retracted.ScopeKey != ScopeSystem {
		memQuery += ` AND m.scope_key = ?`
		memArgs = append(memArgs, retracted.ScopeKey)
	}

	memRows, err := conn.QueryContext(ctx, memQuery, memArgs...)
	if err != nil {
		return 0, err
	}
	type candidateAgg struct {
		id          string
		scopeKey    string
		subject     string
		predicate   string
		value       string
		staleReason string
		afterRecall bool
		fileSet     map[string]struct{}
	}
	byID := make(map[string]*candidateAgg)
	var orderedIDs []string
	for memRows.Next() {
		var id, scopeKey, subject, predicate, value, staleReason string
		var verifiedHashesJSON, sessionID, createdAtStr, pathsJSON, hashesJSON string
		if err := memRows.Scan(
			&id, &scopeKey, &subject, &predicate, &value, &staleReason,
			&verifiedHashesJSON, &sessionID, &createdAtStr,
			&pathsJSON, &hashesJSON,
		); err != nil {
			_ = memRows.Close()
			return 0, err
		}
		agg, ok := byID[id]
		if !ok {
			agg = &candidateAgg{
				id:          id,
				scopeKey:    scopeKey,
				subject:     subject,
				predicate:   predicate,
				value:       value,
				staleReason: staleReason,
				fileSet:     make(map[string]struct{}),
			}
			var verifiedHashes map[string]string
			if err := json.Unmarshal([]byte(verifiedHashesJSON), &verifiedHashes); err == nil {
				for p := range verifiedHashes {
					if norm := normalizeTaintPath(p); norm != "" {
						agg.fileSet[norm] = struct{}{}
					}
				}
			}
			byID[id] = agg
			orderedIDs = append(orderedIDs, id)
		}
		var paths []string
		if err := json.Unmarshal([]byte(pathsJSON), &paths); err == nil {
			for _, p := range paths {
				if norm := normalizeTaintPath(p); norm != "" {
					agg.fileSet[norm] = struct{}{}
				}
			}
		}
		var hashes map[string]string
		if err := json.Unmarshal([]byte(hashesJSON), &hashes); err == nil {
			for p := range hashes {
				if norm := normalizeTaintPath(p); norm != "" {
					agg.fileSet[norm] = struct{}{}
				}
			}
		}
		if sessionID != "" {
			if recallTS, seenSession := earliestTS[sessionID]; seenSession {
				if !parseTime(createdAtStr).Before(recallTS) {
					agg.afterRecall = true
				}
			}
		}
	}
	if err := memRows.Err(); err != nil {
		_ = memRows.Close()
		return 0, err
	}
	_ = memRows.Close()

	// 3. Apply advisory stale_reason and audit each tainted downstream memory.
	note := fmt.Sprintf("review: session recalled retracted %s", retracted.ID)
	flagged := 0
	for _, id := range orderedIDs {
		agg := byID[id]
		if !agg.afterRecall {
			continue
		}
		if strings.Contains(agg.staleReason, note) {
			continue
		}
		memFiles := make([]string, 0, len(agg.fileSet))
		for p := range agg.fileSet {
			memFiles = append(memFiles, p)
		}
		memTokens := taintContentTokens(agg.subject + " " + agg.predicate + " " + agg.value)
		if !hasTaintOverlap(retractedTokens, memTokens, retractedFiles, memFiles) {
			continue
		}
		newReason := note
		if agg.staleReason != "" {
			newReason = agg.staleReason + "; " + note
		}
		if _, err := conn.ExecContext(ctx, `
			UPDATE memories SET stale_reason = ? WHERE id = ? AND scope_key = ?`,
			newReason, agg.id, agg.scopeKey,
		); err != nil {
			return flagged, fmt.Errorf("memory: flag tainted %s: %w", agg.id, err)
		}
		beforeJSON, _ := json.Marshal(map[string]string{"stale_reason": agg.staleReason})
		afterJSON, _ := json.Marshal(map[string]string{"stale_reason": newReason})
		if err := appendAuditConn(ctx, conn, now, ActorSystem, "flag_tainted", agg.scopeKey, agg.id, string(beforeJSON), string(afterJSON), note); err != nil {
			return flagged, err
		}
		flagged++
	}
	return flagged, nil
}

// CandidateTaints returns taint warnings for a pending candidate whose session
// recalled a now-retracted memory prior to the candidate's evidence timestamp,
// filtered by lexical or file-path overlap.
func (h *ScopedHandle) CandidateTaints(ctx context.Context, candidateID string) ([]CandidateTaint, error) {
	conn, err := h.store.db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close() }()

	cand, err := getMemoryConn(ctx, conn, h.scopeKey, candidateID)
	if err != nil {
		return nil, err
	}
	candTokens := taintContentTokens(cand.Subject + " " + cand.Predicate + " " + cand.Value)
	candFiles, err := collectMemoryFilesConn(ctx, conn, cand.ID, cand.VerifiedFileHashes)
	if err != nil {
		return nil, err
	}

	// Collect latest evidence created_at per session_id for the candidate.
	evRows, err := conn.QueryContext(ctx, `
		SELECT e.session_id, e.created_at
		FROM evidence e
		JOIN memory_evidence me ON me.evidence_id = e.id
		WHERE me.memory_id = ? AND e.scope_key = ? AND e.session_id != ''`, cand.ID, h.scopeKey)
	if err != nil {
		return nil, err
	}
	maxCreatedBySession := make(map[string]time.Time)
	for evRows.Next() {
		var sessionID, createdAtStr string
		if err := evRows.Scan(&sessionID, &createdAtStr); err != nil {
			_ = evRows.Close()
			return nil, err
		}
		ts := parseTime(createdAtStr)
		if prev, ok := maxCreatedBySession[sessionID]; !ok || ts.After(prev) {
			maxCreatedBySession[sessionID] = ts
		}
	}
	if err := evRows.Err(); err != nil {
		_ = evRows.Close()
		return nil, err
	}
	_ = evRows.Close()

	if len(maxCreatedBySession) == 0 {
		return nil, nil
	}

	sessions := make([]string, 0, len(maxCreatedBySession))
	for s := range maxCreatedBySession {
		sessions = append(sessions, s)
	}
	sort.Strings(sessions)
	sessPlaceholders, sessArgs := scopePlaceholders(sessions)
	retQuery := `
		SELECT session_id, ts, injected_ids_json
		FROM retrieval_events
		WHERE session_id IN (` + sessPlaceholders + `)`
	retArgs := sessArgs
	if h.scopeKey != ScopeSystem {
		retQuery = `
		SELECT session_id, ts, injected_ids_json
		FROM retrieval_events
		WHERE scope_key = ? AND session_id IN (` + sessPlaceholders + `)`
		retArgs = append([]any{h.scopeKey}, sessArgs...)
	}

	retRows, err := conn.QueryContext(ctx, retQuery, retArgs...)
	if err != nil {
		return nil, err
	}
	type recalledRef struct {
		sourceID  string
		sessionID string
	}
	seenRefs := make(map[recalledRef]struct{})
	sourceIDSet := make(map[string]struct{})
	for retRows.Next() {
		var sessionID, tsStr, injectedJSON string
		if err := retRows.Scan(&sessionID, &tsStr, &injectedJSON); err != nil {
			_ = retRows.Close()
			return nil, err
		}
		if parseTime(tsStr).After(maxCreatedBySession[sessionID]) {
			continue
		}
		var injectedIDs []string
		if err := json.Unmarshal([]byte(injectedJSON), &injectedIDs); err != nil {
			continue
		}
		for _, id := range injectedIDs {
			if id == "" || id == candidateID {
				continue
			}
			seenRefs[recalledRef{sourceID: id, sessionID: sessionID}] = struct{}{}
			sourceIDSet[id] = struct{}{}
		}
	}
	if err := retRows.Err(); err != nil {
		_ = retRows.Close()
		return nil, err
	}
	_ = retRows.Close()

	if len(sourceIDSet) == 0 {
		return nil, nil
	}

	sourceIDs := make([]string, 0, len(sourceIDSet))
	for id := range sourceIDSet {
		sourceIDs = append(sourceIDs, id)
	}
	sort.Strings(sourceIDs)
	idPlaceholders, idArgs := scopePlaceholders(sourceIDs)
	srcArgs := append([]any{string(StatusRetracted), h.scopeKey, ScopeSystem}, idArgs...)

	srcRows, err := conn.QueryContext(ctx, `
		SELECT id, subject, predicate, value, verified_file_hashes_json
		FROM memories
		WHERE status = ? AND (scope_key = ? OR scope_key = ?) AND id IN (`+idPlaceholders+`)`, srcArgs...)
	if err != nil {
		return nil, err
	}
	type retractedInfo struct {
		id             string
		tokens         map[string]bool
		verifiedHashes map[string]string
	}
	retractedByID := make(map[string]retractedInfo)
	for srcRows.Next() {
		var id, subject, predicate, value, verifiedHashesJSON string
		if err := srcRows.Scan(&id, &subject, &predicate, &value, &verifiedHashesJSON); err != nil {
			_ = srcRows.Close()
			return nil, err
		}
		var verifiedHashes map[string]string
		_ = json.Unmarshal([]byte(verifiedHashesJSON), &verifiedHashes)
		retractedByID[id] = retractedInfo{
			id:             id,
			tokens:         taintContentTokens(subject + " " + predicate + " " + value),
			verifiedHashes: verifiedHashes,
		}
	}
	if err := srcRows.Err(); err != nil {
		_ = srcRows.Close()
		return nil, err
	}
	_ = srcRows.Close()

	if len(retractedByID) == 0 {
		return nil, nil
	}

	overlapping := make(map[string]bool, len(retractedByID))
	for id, info := range retractedByID {
		srcFiles, err := collectMemoryFilesConn(ctx, conn, id, info.verifiedHashes)
		if err != nil {
			return nil, err
		}
		overlapping[id] = hasTaintOverlap(candTokens, info.tokens, candFiles, srcFiles)
	}

	var out []CandidateTaint
	for ref := range seenRefs {
		if !overlapping[ref.sourceID] {
			continue
		}
		out = append(out, CandidateTaint{
			MemoryID:  candidateID,
			SourceID:  ref.sourceID,
			SessionID: ref.sessionID,
			Reason:    fmt.Sprintf("session recalled retracted %s", ref.sourceID),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].SourceID != out[j].SourceID {
			return out[i].SourceID < out[j].SourceID
		}
		return out[i].SessionID < out[j].SessionID
	})
	return out, nil
}
