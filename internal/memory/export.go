package memory

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
)

const maxImportFileBytes = 10 * 1024 * 1024

var markdownSections = []struct {
	kind    Kind
	heading string
}{
	{KindDecision, "Decisions"},
	{KindDeadEnd, "Dead Ends"},
	{KindLesson, "Lessons"},
	{KindFact, "Facts"},
}

// RenderMarkdownExport renders verified memories and their outgoing links as
// OKF v0.3-compatible Markdown with YAML frontmatter.
func RenderMarkdownExport(scopeKey string, mems []Memory, links []MemoryLink, generatedAt time.Time) string {
	if generatedAt.IsZero() {
		generatedAt = time.Now().UTC()
	} else {
		generatedAt = generatedAt.UTC()
	}

	var b strings.Builder
	b.WriteString("---\n")
	if scopeKey == ScopeSystem {
		b.WriteString("type: System Guardrails\n")
	} else {
		b.WriteString("type: Project Guardrails\n")
	}
	fmt.Fprintf(&b, "generated: %s\n", generatedAt.Format(time.RFC3339))
	fmt.Fprintf(&b, "scope: %s\n", scopeKey)
	b.WriteString("source: micropi-memory\n")
	b.WriteString("---\n\n")

	if scopeKey == ScopeSystem {
		b.WriteString("# System Guardrails\n")
	} else {
		b.WriteString("# Project Guardrails\n")
	}

	byKind := make(map[Kind][]Memory, len(markdownSections))
	for _, m := range mems {
		if m.Status != "" && m.Status != StatusVerified {
			continue
		}
		byKind[m.Kind] = append(byKind[m.Kind], m)
	}

	linksByFrom := make(map[string][]MemoryLink, len(links))
	for _, l := range links {
		linksByFrom[l.FromID] = append(linksByFrom[l.FromID], l)
	}
	for id := range linksByFrom {
		sort.Slice(linksByFrom[id], func(i, j int) bool {
			if linksByFrom[id][i].RelType != linksByFrom[id][j].RelType {
				return linksByFrom[id][i].RelType < linksByFrom[id][j].RelType
			}
			return linksByFrom[id][i].ToID < linksByFrom[id][j].ToID
		})
	}

	wroteAny := false
	for _, sec := range markdownSections {
		items := byKind[sec.kind]
		if len(items) == 0 {
			continue
		}
		wroteAny = true
		fmt.Fprintf(&b, "\n## %s\n", sec.heading)
		for _, m := range items {
			subject := collapseNewlines(m.Subject)
			predicate := collapseNewlines(m.Predicate)
			fmt.Fprintf(&b, "\n### %s — %s\n", subject, predicate)
			fmt.Fprintf(&b, "- **ID:** `%s`\n", m.ID)
			fmt.Fprintf(&b, "- **Kind:** `%s`\n", m.Kind)
			if !m.ValidFrom.IsZero() {
				fmt.Fprintf(&b, "- **Valid from:** `%s`\n", m.ValidFrom.UTC().Format("2006-01-02"))
			}
			writeMarkdownField(&b, "Value", m.Value)
			if strings.TrimSpace(m.StaleReason) != "" {
				writeMarkdownField(&b, "Stale", m.StaleReason)
			}
			if outgoing := linksByFrom[m.ID]; len(outgoing) > 0 {
				parts := make([]string, 0, len(outgoing))
				for _, l := range outgoing {
					parts = append(parts, fmt.Sprintf("`%s` `%s`", l.RelType, l.ToID))
				}
				fmt.Fprintf(&b, "- **Links:** %s\n", strings.Join(parts, ", "))
			}
		}
	}
	if !wroteAny {
		b.WriteString("\n_No verified memories._\n")
	}
	return b.String()
}

func collapseNewlines(s string) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	return strings.TrimSpace(s)
}

func writeMarkdownField(b *strings.Builder, label, value string) {
	value = strings.ReplaceAll(value, "\r\n", "\n")
	value = strings.ReplaceAll(value, "\r", "\n")
	if !strings.Contains(value, "\n") {
		fmt.Fprintf(b, "- **%s:** %s\n", label, value)
		return
	}
	fmt.Fprintf(b, "- **%s:**\n", label)
	for _, line := range strings.Split(value, "\n") {
		b.WriteString("  ")
		b.WriteString(line)
		b.WriteByte('\n')
	}
}

func writeExportFileForFormat(ctx context.Context, h *ScopedHandle, absPath string, format ExportFormat) error {
	if format == "" {
		format = ExportFormatJSON
	}
	if !format.Valid() {
		return fmt.Errorf("%w: unsupported export format %q", ErrInvalidInput, format)
	}
	mems, err := h.List(ctx, StatusVerified)
	if err != nil {
		return err
	}

	var data []byte
	switch format {
	case ExportFormatJSON:
		if mems == nil {
			mems = []Memory{}
		}
		data, err = json.MarshalIndent(mems, "", "  ")
		if err != nil {
			return err
		}
	case ExportFormatMD:
		links, err := h.queryLinks(ctx, `
			SELECT from_id, to_id, scope_key, rel_type, created_at
			FROM memory_links
			WHERE scope_key = ?
			ORDER BY from_id ASC, rel_type ASC, to_id ASC`, h.scopeKey)
		if err != nil {
			return err
		}
		data = []byte(RenderMarkdownExport(h.scopeKey, mems, links, h.store.now()))
	}
	return atomicWriteExportFile(absPath, data)
}

var reservedExportFilenames = map[string]bool{
	"settings.json":     true,
	"auth.json":         true,
	"oauth.json":        true,
	"models.json":       true,
	"models-store.json": true,
	"keybindings.json":  true,
	"mcp.json":          true,
	"crashes.json":      true,
	"trust.json":        true,
	"memory.json":       true,
	"memory.db":         true,
}

func atomicWriteExportFile(absPath string, data []byte) error {
	if reservedExportFilenames[strings.ToLower(filepath.Base(absPath))] {
		return fmt.Errorf("%w: refusing to overwrite reserved configuration/database file %q", ErrInvalidInput, filepath.Base(absPath))
	}
	if info, err := os.Lstat(absPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: export target %q must not be a symlink", ErrInvalidInput, absPath)
		}
		if info.IsDir() {
			return fmt.Errorf("%w: export target %q is a directory", ErrInvalidInput, absPath)
		}
	}
	dir := filepath.Dir(absPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".memory-export-*.tmp")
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
	if err := f.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, absPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// ExportScopeWithFormat writes all verified memories for this scope to targetPath
// in the requested format. When once is false, the copy is registered in
// export_copies so subsequent mutations keep it synchronized.
func (h *ScopedHandle) ExportScopeWithFormat(ctx context.Context, targetPath string, format ExportFormat, once bool) error {
	if strings.TrimSpace(targetPath) == "" {
		return fmt.Errorf("%w: export target path is required", ErrInvalidInput)
	}
	if format == "" {
		format = ExportFormatJSON
	}
	if !format.Valid() {
		return fmt.Errorf("%w: unsupported export format %q", ErrInvalidInput, format)
	}
	absPath, err := filepath.Abs(targetPath)
	if err != nil {
		return err
	}
	if err := writeExportFileForFormat(ctx, h, absPath, format); err != nil {
		return err
	}
	if !once {
		now := h.store.now()
		conn, err := h.store.beginImmediate(ctx)
		if err != nil {
			return err
		}
		if _, err := conn.ExecContext(ctx, `DELETE FROM export_copies WHERE scope_key = ? AND target_path = ?`, h.scopeKey, absPath); err != nil {
			rollbackConn(conn)
			return err
		}
		if _, err := conn.ExecContext(ctx, `
			INSERT INTO export_copies(id, scope_key, target_path, format, exported_at)
			VALUES (?, ?, ?, ?, ?)`,
			"exp_"+uuid.NewString()[:12], h.scopeKey, absPath, string(format), formatTime(now),
		); err != nil {
			rollbackConn(conn)
			return err
		}
		if err := commitConn(ctx, conn); err != nil {
			return err
		}
	}
	return nil
}

// ListExportCopies returns all registered export copies for this scope ordered
// by most recently exported first.
func (h *ScopedHandle) ListExportCopies(ctx context.Context) ([]ExportCopy, error) {
	rows, err := h.store.db.QueryContext(ctx, `
		SELECT id, scope_key, target_path, format, exported_at
		FROM export_copies
		WHERE scope_key = ?
		ORDER BY exported_at DESC, id ASC`, h.scopeKey)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var copies []ExportCopy
	for rows.Next() {
		var c ExportCopy
		var format, exportedAt string
		if err := rows.Scan(&c.ID, &c.ScopeKey, &c.TargetPath, &format, &exportedAt); err != nil {
			return nil, err
		}
		if format == "" {
			c.Format = ExportFormatJSON
		} else {
			c.Format = ExportFormat(format)
		}
		c.ExportedAt = parseTime(exportedAt)
		copies = append(copies, c)
	}
	return copies, rows.Err()
}

// RemoveExportCopy unregisters an export copy by ID or path within this scope.
// It does not delete the exported file on disk.
func (h *ScopedHandle) RemoveExportCopy(ctx context.Context, idOrPath string) error {
	idOrPath = strings.TrimSpace(idOrPath)
	if idOrPath == "" {
		return fmt.Errorf("%w: export copy id or path is required", ErrInvalidInput)
	}
	absPath, absErr := filepath.Abs(idOrPath)
	canonPath := canonicalPath(idOrPath)

	conn, err := h.store.beginImmediate(ctx)
	if err != nil {
		return err
	}
	var res interface{ RowsAffected() (int64, error) }
	if absErr == nil {
		res, err = conn.ExecContext(ctx, `
			DELETE FROM export_copies
			WHERE scope_key = ? AND (id = ? OR target_path = ? OR target_path = ?)`,
			h.scopeKey, idOrPath, absPath, canonPath,
		)
	} else {
		res, err = conn.ExecContext(ctx, `
			DELETE FROM export_copies
			WHERE scope_key = ? AND (id = ? OR target_path = ?)`,
			h.scopeKey, idOrPath, canonPath,
		)
	}
	if err != nil {
		rollbackConn(conn)
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		rollbackConn(conn)
		return err
	}
	if affected == 0 {
		rollbackConn(conn)
		return ErrNotFound
	}
	return commitConn(ctx, conn)
}

type importEntry struct {
	Kind               Kind
	Subject            string
	Predicate          string
	Value              string
	SourceKind         SourceKind
	EvidenceBody       string
	FilePaths          []string
	FileHashes         map[string]string
	GitCommit          string
	ValidFrom          time.Time
	ReviewIntervalDays int
}

// ImportFile parses JSON or structured Markdown from path and inserts every
// entry strictly as StatusCandidate via Propose (so tombstone and secret-guard
// checks apply uniformly). Only human actors may import files.
func (h *ScopedHandle) ImportFile(ctx context.Context, actor Actor, path string) (ImportResult, error) {
	if actor != ActorHuman {
		return ImportResult{}, ErrUnauthorizedActor
	}
	path = strings.TrimSpace(path)
	if path == "" {
		return ImportResult{}, fmt.Errorf("%w: import path is required", ErrInvalidInput)
	}
	data, err := readImportFileCapped(path, maxImportFileBytes)
	if err != nil {
		return ImportResult{}, err
	}

	var entries []importEntry
	trimmed := bytes.TrimSpace(data)
	if strings.EqualFold(filepath.Ext(path), ".json") || (len(trimmed) > 0 && (trimmed[0] == '[' || trimmed[0] == '{')) {
		entries, err = parseJSONImport(trimmed)
	} else {
		entries, err = parseMarkdownImport(string(data))
	}
	if err != nil {
		return ImportResult{}, err
	}

	existingKeys, err := h.loadActiveMemoryKeys(ctx)
	if err != nil {
		return ImportResult{}, err
	}

	defaultEvidence := "imported from " + filepath.Base(path)
	var result ImportResult
	for i, entry := range entries {
		if !entry.Kind.Valid() || strings.TrimSpace(entry.Subject) == "" || strings.TrimSpace(entry.Predicate) == "" || strings.TrimSpace(entry.Value) == "" {
			result.Errors = append(result.Errors, fmt.Sprintf("entry %d: missing or invalid kind, subject, predicate, or value", i+1))
			continue
		}
		dupKey := CanonicalKey(entry.Subject, entry.Predicate) + "\x00" + NormalizeText(entry.Value)
		if existingKeys[dupKey] {
			result.SkippedDuplicates++
			continue
		}

		srcKind := entry.SourceKind
		if !srcKind.Valid() {
			srcKind = SourceManual
		}
		evBody := entry.EvidenceBody
		if strings.TrimSpace(evBody) == "" {
			evBody = defaultEvidence
		}

		propRes, err := h.Propose(ctx, ProposalInput{
			Kind:               entry.Kind,
			Subject:            entry.Subject,
			Predicate:          entry.Predicate,
			Value:              entry.Value,
			SourceKind:         srcKind,
			EvidenceBody:       evBody,
			FilePaths:          entry.FilePaths,
			FileHashes:         entry.FileHashes,
			GitCommit:          entry.GitCommit,
			ValidFrom:          entry.ValidFrom,
			ReviewIntervalDays: entry.ReviewIntervalDays,
		})
		if err != nil {
			switch {
			case errors.Is(err, ErrTombstoned):
				result.SkippedTombstoned++
			case errors.Is(err, ErrSecretDetected):
				result.BlockedSecrets++
			default:
				result.Errors = append(result.Errors, fmt.Sprintf("entry %d: %v", i+1, err))
			}
			continue
		}
		existingKeys[dupKey] = true
		result.Imported = append(result.Imported, propRes.Memory)
	}
	return result, nil
}

func readImportFileCapped(path string, maxBytes int64) ([]byte, error) {
	linfo, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !linfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: import path %q must be a regular file", ErrInvalidInput, path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	finfo, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(linfo, finfo) || !finfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: import path %q must be a regular file", ErrInvalidInput, path)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%w: import file exceeds %d bytes", ErrInvalidInput, maxBytes)
	}
	return data, nil
}

func (h *ScopedHandle) loadActiveMemoryKeys(ctx context.Context) (map[string]bool, error) {
	rows, err := h.store.db.QueryContext(ctx, `
		SELECT canonical_key, value FROM memories
		WHERE scope_key = ? AND status IN (?, ?)`,
		h.scopeKey, string(StatusVerified), string(StatusCandidate),
	)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	keys := make(map[string]bool)
	for rows.Next() {
		var canonicalKey, val string
		if err := rows.Scan(&canonicalKey, &val); err != nil {
			return nil, err
		}
		keys[canonicalKey+"\x00"+NormalizeText(val)] = true
	}
	return keys, rows.Err()
}

type jsonImportItem struct {
	Kind               Kind              `json:"kind"`
	Subject            string            `json:"subject"`
	Predicate          string            `json:"predicate"`
	Value              string            `json:"value"`
	SourceKind         SourceKind        `json:"source_kind"`
	EvidenceBody       string            `json:"evidence_body"`
	Evidence           string            `json:"evidence"`
	FilePaths          []string          `json:"file_paths"`
	FileHashes         map[string]string `json:"file_hashes"`
	GitCommit          string            `json:"git_commit"`
	ValidFrom          string            `json:"valid_from"`
	ReviewIntervalDays int               `json:"review_interval_days"`
}

func (it jsonImportItem) toEntry() importEntry {
	evBody := it.EvidenceBody
	if strings.TrimSpace(evBody) == "" {
		evBody = it.Evidence
	}
	return importEntry{
		Kind:               it.Kind,
		Subject:            it.Subject,
		Predicate:          it.Predicate,
		Value:              it.Value,
		SourceKind:         it.SourceKind,
		EvidenceBody:       evBody,
		FilePaths:          it.FilePaths,
		FileHashes:         it.FileHashes,
		GitCommit:          it.GitCommit,
		ValidFrom:          parseImportDate(it.ValidFrom),
		ReviewIntervalDays: it.ReviewIntervalDays,
	}
}

func parseJSONImport(data []byte) ([]importEntry, error) {
	if len(data) == 0 {
		return nil, nil
	}
	var items []jsonImportItem
	if data[0] == '[' {
		if err := json.Unmarshal(data, &items); err != nil {
			return nil, fmt.Errorf("%w: invalid json import array: %w", ErrInvalidInput, err)
		}
	} else {
		var wrapper struct {
			Memories []jsonImportItem `json:"memories"`
		}
		if err := json.Unmarshal(data, &wrapper); err == nil && wrapper.Memories != nil {
			items = wrapper.Memories
		} else {
			var single jsonImportItem
			if err := json.Unmarshal(data, &single); err != nil {
				return nil, fmt.Errorf("%w: invalid json import object: %w", ErrInvalidInput, err)
			}
			items = []jsonImportItem{single}
		}
	}
	entries := make([]importEntry, 0, len(items))
	for _, it := range items {
		entries = append(entries, it.toEntry())
	}
	return entries, nil
}

func parseMarkdownImport(content string) ([]importEntry, error) {
	content = strings.ReplaceAll(content, "\r\n", "\n")
	content = strings.ReplaceAll(content, "\r", "\n")
	lines := strings.Split(content, "\n")

	// Skip optional YAML frontmatter.
	idx := 0
	if len(lines) > 0 && strings.TrimSpace(lines[0]) == "---" {
		for i := 1; i < len(lines); i++ {
			if strings.TrimSpace(lines[i]) == "---" {
				idx = i + 1
				break
			}
		}
	}

	var (
		entries   []importEntry
		cur       *importEntry
		curField  string
		multiLine []string
	)
	flushField := func() {
		if cur == nil || curField == "" {
			return
		}
		for len(multiLine) > 0 && multiLine[len(multiLine)-1] == "" {
			multiLine = multiLine[:len(multiLine)-1]
		}
		val := strings.Join(multiLine, "\n")
		switch curField {
		case "value":
			cur.Value = val
		case "evidence":
			cur.EvidenceBody = val
		}
		curField = ""
		multiLine = nil
	}
	flushEntry := func() {
		flushField()
		if cur != nil {
			entries = append(entries, *cur)
			cur = nil
		}
	}

	for ; idx < len(lines); idx++ {
		line := lines[idx]
		if strings.HasPrefix(line, "### ") {
			flushEntry()
			subject, predicate := splitHeadingSubjectPredicate(strings.TrimPrefix(line, "### "))
			cur = &importEntry{Subject: subject, Predicate: predicate}
			continue
		}
		if strings.HasPrefix(line, "## ") || strings.HasPrefix(line, "# ") {
			flushEntry()
			continue
		}
		if cur == nil {
			continue
		}
		if strings.HasPrefix(line, "- **") {
			flushField()
			rest := strings.TrimPrefix(line, "- **")
			label, val, ok := strings.Cut(rest, ":**")
			if !ok {
				continue
			}
			label = strings.ToLower(strings.TrimSpace(label))
			val = strings.TrimPrefix(val, " ")
			switch label {
			case "kind":
				cur.Kind = Kind(strings.ToLower(stripBackticks(strings.TrimSpace(val))))
			case "valid from":
				cur.ValidFrom = parseImportDate(stripBackticks(strings.TrimSpace(val)))
			case "value":
				if val == "" {
					curField = "value"
					multiLine = nil
				} else {
					cur.Value = val
				}
			case "evidence":
				if val == "" {
					curField = "evidence"
					multiLine = nil
				} else {
					cur.EvidenceBody = val
				}
			}
			continue
		}
		if curField != "" {
			if strings.HasPrefix(line, "  ") {
				multiLine = append(multiLine, strings.TrimPrefix(line, "  "))
			} else if strings.TrimSpace(line) == "" {
				multiLine = append(multiLine, "")
			} else {
				flushField()
			}
		}
	}
	flushEntry()
	return entries, nil
}

func splitHeadingSubjectPredicate(heading string) (subject, predicate string) {
	heading = strings.TrimSpace(heading)
	if i := strings.LastIndex(heading, " — "); i >= 0 {
		return strings.TrimSpace(heading[:i]), strings.TrimSpace(heading[i+len(" — "):])
	}
	if i := strings.LastIndex(heading, " - "); i >= 0 {
		return strings.TrimSpace(heading[:i]), strings.TrimSpace(heading[i+len(" - "):])
	}
	return heading, ""
}

func stripBackticks(s string) string {
	return strings.Trim(s, "`")
}

func parseImportDate(s string) time.Time {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC()
	}
	if t, err := time.Parse("2006-01-02", s); err == nil {
		return t.UTC()
	}
	return time.Time{}
}
