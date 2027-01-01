package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// insertLinkConn validates and persists a directed link originating from fromMem.
// memory_links.scope_key is always fromMem.ScopeKey. Same-scope links and
// project -> system links are allowed; system -> project and cross-project links
// return ErrNotFound so foreign-scope IDs are not disclosed.
func insertLinkConn(ctx context.Context, conn *sql.Conn, fromMem Memory, relType LinkType, targetID string, now time.Time) (MemoryLink, error) {
	if !relType.Valid() {
		return MemoryLink{}, fmt.Errorf("%w: invalid link type %q", ErrInvalidInput, relType)
	}
	targetID = strings.TrimSpace(targetID)
	if targetID == "" {
		return MemoryLink{}, fmt.Errorf("%w: link target id is required", ErrInvalidInput)
	}
	if targetID == fromMem.ID {
		return MemoryLink{}, fmt.Errorf("%w: memory cannot link to itself", ErrInvalidInput)
	}

	var targetScope string
	var err error
	if fromMem.ScopeKey == ScopeSystem {
		err = conn.QueryRowContext(ctx,
			`SELECT scope_key FROM memories WHERE id = ? AND scope_key = ?`,
			targetID, ScopeSystem,
		).Scan(&targetScope)
	} else {
		err = conn.QueryRowContext(ctx,
			`SELECT scope_key FROM memories WHERE id = ? AND scope_key IN (?, ?)`,
			targetID, fromMem.ScopeKey, ScopeSystem,
		).Scan(&targetScope)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return MemoryLink{}, ErrNotFound
	}
	if err != nil {
		return MemoryLink{}, err
	}

	createdAt := now.UTC()
	res, err := conn.ExecContext(ctx, `
		INSERT OR IGNORE INTO memory_links(from_id, to_id, scope_key, rel_type, created_at)
		VALUES (?, ?, ?, ?, ?)`,
		fromMem.ID, targetID, fromMem.ScopeKey, string(relType), formatTime(createdAt),
	)
	if err != nil {
		return MemoryLink{}, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return MemoryLink{}, err
	}
	if affected == 0 {
		var existingTS, existingScope string
		if err := conn.QueryRowContext(ctx, `
			SELECT scope_key, created_at FROM memory_links
			WHERE from_id = ? AND to_id = ? AND rel_type = ?`,
			fromMem.ID, targetID, string(relType),
		).Scan(&existingScope, &existingTS); err != nil {
			return MemoryLink{}, err
		}
		return MemoryLink{
			FromID:    fromMem.ID,
			ToID:      targetID,
			ScopeKey:  existingScope,
			RelType:   relType,
			CreatedAt: parseTime(existingTS),
		}, nil
	}

	return MemoryLink{
		FromID:    fromMem.ID,
		ToID:      targetID,
		ScopeKey:  fromMem.ScopeKey,
		RelType:   relType,
		CreatedAt: createdAt,
	}, nil
}

// AddLink creates a directed typed link between two memories. Only human actors
// may add links directly on existing memories.
func (h *ScopedHandle) AddLink(ctx context.Context, actor Actor, fromID string, relType LinkType, toID string) (MemoryLink, error) {
	if actor != ActorHuman {
		return MemoryLink{}, ErrUnauthorizedActor
	}
	fromID = strings.TrimSpace(fromID)
	toID = strings.TrimSpace(toID)
	if fromID == "" || toID == "" {
		return MemoryLink{}, fmt.Errorf("%w: link endpoints are required", ErrInvalidInput)
	}
	if !relType.Valid() {
		return MemoryLink{}, fmt.Errorf("%w: invalid link type %q", ErrInvalidInput, relType)
	}

	now := h.store.now()
	conn, err := h.store.beginImmediate(ctx)
	if err != nil {
		return MemoryLink{}, err
	}
	fromMem, err := getMemoryConn(ctx, conn, h.scopeKey, fromID)
	if err != nil {
		rollbackConn(conn)
		return MemoryLink{}, err
	}
	link, err := insertLinkConn(ctx, conn, fromMem, relType, toID, now)
	if err != nil {
		rollbackConn(conn)
		return MemoryLink{}, err
	}
	afterJSON, _ := json.Marshal(link)
	if err := appendAuditConn(ctx, conn, now, actor, "add_link", h.scopeKey, fromID, "", string(afterJSON), fmt.Sprintf("%s -> %s", relType, toID)); err != nil {
		rollbackConn(conn)
		return MemoryLink{}, err
	}
	if err := commitConn(ctx, conn); err != nil {
		return MemoryLink{}, err
	}
	if err := h.syncExportedCopies(ctx); err != nil {
		return link, err
	}
	return link, nil
}

// RemoveLink deletes a directed typed link owned by this scope. Only human
// actors may remove links.
func (h *ScopedHandle) RemoveLink(ctx context.Context, actor Actor, fromID string, relType LinkType, toID string) error {
	if actor != ActorHuman {
		return ErrUnauthorizedActor
	}
	fromID = strings.TrimSpace(fromID)
	toID = strings.TrimSpace(toID)
	if fromID == "" || toID == "" {
		return fmt.Errorf("%w: link endpoints are required", ErrInvalidInput)
	}
	if !relType.Valid() {
		return fmt.Errorf("%w: invalid link type %q", ErrInvalidInput, relType)
	}

	now := h.store.now()
	conn, err := h.store.beginImmediate(ctx)
	if err != nil {
		return err
	}
	res, err := conn.ExecContext(ctx, `
		DELETE FROM memory_links
		WHERE from_id = ? AND to_id = ? AND rel_type = ? AND scope_key = ?`,
		fromID, toID, string(relType), h.scopeKey,
	)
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
	beforeJSON, _ := json.Marshal(MemoryLink{
		FromID:   fromID,
		ToID:     toID,
		ScopeKey: h.scopeKey,
		RelType:  relType,
	})
	if err := appendAuditConn(ctx, conn, now, actor, "remove_link", h.scopeKey, fromID, string(beforeJSON), "", fmt.Sprintf("%s -> %s", relType, toID)); err != nil {
		rollbackConn(conn)
		return err
	}
	if err := commitConn(ctx, conn); err != nil {
		return err
	}
	return h.syncExportedCopies(ctx)
}

// LinksFor returns outgoing and incoming links for memoryID within this handle's
// scope so other projects' links are never disclosed.
func (h *ScopedHandle) LinksFor(ctx context.Context, memoryID string) (outgoing []MemoryLink, incoming []MemoryLink, err error) {
	memoryID = strings.TrimSpace(memoryID)
	if memoryID == "" {
		return nil, nil, fmt.Errorf("%w: memory id is required", ErrInvalidInput)
	}
	outgoing, err = h.queryLinks(ctx, `
		SELECT from_id, to_id, scope_key, rel_type, created_at
		FROM memory_links
		WHERE from_id = ? AND scope_key = ?
		ORDER BY created_at ASC, rel_type ASC, to_id ASC`, memoryID, h.scopeKey)
	if err != nil {
		return nil, nil, err
	}
	incoming, err = h.queryLinks(ctx, `
		SELECT from_id, to_id, scope_key, rel_type, created_at
		FROM memory_links
		WHERE to_id = ? AND scope_key = ?
		ORDER BY created_at ASC, rel_type ASC, from_id ASC`, memoryID, h.scopeKey)
	if err != nil {
		return nil, nil, err
	}
	return outgoing, incoming, nil
}

func (h *ScopedHandle) queryLinks(ctx context.Context, query string, args ...any) ([]MemoryLink, error) {
	rows, err := h.store.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var links []MemoryLink
	for rows.Next() {
		var l MemoryLink
		var rel, createdAt string
		if err := rows.Scan(&l.FromID, &l.ToID, &l.ScopeKey, &rel, &createdAt); err != nil {
			return nil, err
		}
		l.RelType = LinkType(rel)
		l.CreatedAt = parseTime(createdAt)
		links = append(links, l)
	}
	return links, rows.Err()
}

// cascadeDependsOnStaleConn appends an advisory stale_reason to verified memories
// that declare depends_on -> target.ID without altering their status. When target
// lives in ScopeSystem, project-scoped dependents are included.
func cascadeDependsOnStaleConn(ctx context.Context, conn *sql.Conn, target Memory, action string, now time.Time) (int, error) {
	type dependent struct {
		id          string
		scopeKey    string
		staleReason string
	}

	var (
		rows *sql.Rows
		err  error
	)
	if target.ScopeKey == ScopeSystem {
		rows, err = conn.QueryContext(ctx, `
			SELECT m.id, m.scope_key, m.stale_reason
			FROM memory_links ml
			JOIN memories m ON m.id = ml.from_id
			WHERE ml.to_id = ? AND ml.rel_type = ? AND m.status = ?
			ORDER BY m.id ASC`,
			target.ID, string(LinkDependsOn), string(StatusVerified),
		)
	} else {
		rows, err = conn.QueryContext(ctx, `
			SELECT m.id, m.scope_key, m.stale_reason
			FROM memory_links ml
			JOIN memories m ON m.id = ml.from_id
			WHERE ml.to_id = ? AND ml.rel_type = ? AND ml.scope_key = ? AND m.status = ?
			ORDER BY m.id ASC`,
			target.ID, string(LinkDependsOn), target.ScopeKey, string(StatusVerified),
		)
	}
	if err != nil {
		return 0, err
	}

	var deps []dependent
	for rows.Next() {
		var d dependent
		if err := rows.Scan(&d.id, &d.scopeKey, &d.staleReason); err != nil {
			_ = rows.Close()
			return 0, err
		}
		deps = append(deps, d)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	_ = rows.Close()

	note := fmt.Sprintf("review: dependency %s %s", target.ID, action)
	flagged := 0
	for _, d := range deps {
		if strings.Contains(d.staleReason, note) {
			continue
		}
		nextReason := note
		if strings.TrimSpace(d.staleReason) != "" {
			nextReason = d.staleReason + "; " + note
		}
		if _, err := conn.ExecContext(ctx,
			`UPDATE memories SET stale_reason = ? WHERE id = ? AND scope_key = ?`,
			nextReason, d.id, d.scopeKey,
		); err != nil {
			return flagged, err
		}
		beforeJSON, _ := json.Marshal(map[string]string{"stale_reason": d.staleReason})
		afterJSON, _ := json.Marshal(map[string]string{"stale_reason": nextReason})
		if err := appendAuditConn(ctx, conn, now, ActorSystem, "flag_stale_dependent", d.scopeKey, d.id, string(beforeJSON), string(afterJSON), note); err != nil {
			return flagged, err
		}
		flagged++
	}
	return flagged, nil
}
