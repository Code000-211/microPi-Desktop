import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CONFIRM_BYPASS_HINT, shiftBypassesConfirm } from '../lib/confirm';
import type { SessionSummary, Workspace, WorktreeLink } from '../lib/types';
import {
  ArchiveIcon,
  ChevronDownIcon,
  CloseIcon,
  EditIcon,
  FolderIcon,
  GearIcon,
  MoreVerticalIcon,
  PackageIcon,
  PinIcon,
  PlusIcon,
  PromptIcon,
  SearchIcon,
  ServerIcon,
  TrashIcon,
} from './Icons';
import styles from './AppShell.module.css';

const COLLAPSED_STORAGE_KEY = 'micropi.sidebar.collapsed';
const UNGROUPED_KEY = '__ungrouped__';

function loadCollapsedGroups(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is string => typeof item === 'string'));
    }
  } catch {
    // Ignore storage errors (private mode / corrupted data)
  }
  return new Set();
}

function saveCollapsedGroups(groups: Set<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...groups]));
  } catch {
    // Ignore storage quota / access errors
  }
}

interface SidebarProps {
  workspaces: Workspace[];
  worktrees: WorktreeLink[];
  sessions: SessionSummary[];
  activeSessionId: string | null;
  activeWorkspaceId: string | null;
  activeWorkspaceDirtyCount?: number;
  activeCheckErrors?: number;
  agentDir: string;
  creatingSession?: boolean;
  onNewSession: () => void;
  onNewSessionInWorkspace: (ws: Workspace) => void;
  onSelectSession: (sess: SessionSummary) => void;
  onUpdateWorkspace: (
    id: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean },
  ) => void | Promise<void>;
  onRemoveWorkspace: (id: string) => void | Promise<void>;
  onOpenWorkspaceHost: (ws: Workspace) => void;
  onOpenWorkspaceSettings: (ws: Workspace, tab: 'prompt' | 'extensions') => void;
  onUpdateSessionMeta: (
    id: string,
    patch: { pinned?: boolean; archived?: boolean },
  ) => void | Promise<void>;
  onRenameSession: (id: string, name: string) => void | Promise<void>;
  onDeleteSession: (id: string) => void | Promise<void>;
  onOpenHostModal: () => void;
  onOpenSettings: () => void;
}

type OpenMenu =
  | { kind: 'workspace'; id: string; top: number; left: number }
  | { kind: 'session'; id: string; top: number; left: number };

type EditingTarget = { kind: 'workspace' | 'session'; id: string };

function relativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH}h`;
  return `${Math.floor(diffH / 24)}d`;
}

function sessionLabel(s: SessionSummary): string {
  if (s.name && s.name.trim()) return s.name.trim();
  if (s.firstMessage && s.firstMessage !== '(no messages)') {
    return s.firstMessage.slice(0, 64);
  }
  return s.messageCount === 0 ? 'New session' : s.id.slice(0, 8);
}

function sortSessions(list: SessionSummary[]): SessionSummary[] {
  return [...list].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const tb = Date.parse(b.modified) || 0;
    const ta = Date.parse(a.modified) || 0;
    return tb - ta;
  });
}

function computeMenuPos(anchor: HTMLElement, estHeight: number): { top: number; left: number } {
  const rect = anchor.getBoundingClientRect();
  const menuW = 204;
  const pad = 8;
  let left = rect.right - menuW;
  if (left < pad) left = rect.left;
  if (left + menuW > window.innerWidth - pad) left = window.innerWidth - menuW - pad;

  let top = rect.bottom + 4;
  if (top + estHeight > window.innerHeight - pad) {
    top = Math.max(pad, rect.top - estHeight - 4);
  }
  return { top, left };
}

export const Sidebar: React.FC<SidebarProps> = memo(({
  workspaces,
  worktrees,
  sessions,
  activeSessionId,
  activeWorkspaceId,
  activeWorkspaceDirtyCount = 0,
  activeCheckErrors = 0,
  agentDir,
  creatingSession,
  onNewSession,
  onNewSessionInWorkspace,
  onSelectSession,
  onUpdateWorkspace,
  onRemoveWorkspace,
  onOpenWorkspaceHost,
  onOpenWorkspaceSettings,
  onUpdateSessionMeta,
  onRenameSession,
  onDeleteSession,
  onOpenHostModal,
  onOpenSettings,
}) => {
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(loadCollapsedGroups);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditingTarget | null>(null);
  const [editValue, setEditValue] = useState('');
  const menuRef = useRef<HTMLDivElement | null>(null);
  const cancelEditRef = useRef(false);

  const toggleGroup = useCallback((groupId: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      saveCollapsedGroups(next);
      return next;
    });
  }, []);

  const expandGroup = useCallback((groupId: string) => {
    setCollapsedGroups((prev) => {
      if (!prev.has(groupId)) return prev;
      const next = new Set(prev);
      next.delete(groupId);
      saveCollapsedGroups(next);
      return next;
    });
  }, []);

  useEffect(() => {
    setConfirmDeleteId(null);
    if (!openMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (menuRef.current?.contains(target)) return;
      if (target?.closest('[data-menu-trigger="true"]')) return;
      setOpenMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpenMenu(null);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  const startRename = useCallback((kind: 'workspace' | 'session', id: string, currentName: string) => {
    cancelEditRef.current = false;
    setOpenMenu(null);
    setEditing({ kind, id });
    setEditValue(currentName);
  }, []);

  const commitRename = useCallback(() => {
    if (!editing) return;
    if (cancelEditRef.current) {
      cancelEditRef.current = false;
      setEditing(null);
      return;
    }
    const target = editing;
    const trimmed = editValue.trim();
    setEditing(null);
    if (!trimmed) return;
    if (target.kind === 'workspace') {
      void onUpdateWorkspace(target.id, { name: trimmed });
    } else {
      void onRenameSession(target.id, trimmed);
    }
  }, [editing, editValue, onRenameSession, onUpdateWorkspace]);

  const handleOpenMenu = useCallback(
    (kind: 'workspace' | 'session', id: string, e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      setConfirmDeleteId(null);
      setOpenMenu((prev) => {
        if (prev && prev.kind === kind && prev.id === id) return null;
        const estHeight = kind === 'workspace' ? 256 : 168;
        const pos = computeMenuPos(e.currentTarget, estHeight);
        return { kind, id, ...pos };
      });
    },
    [],
  );

  const normalizedFilter = filterQuery.trim().toLowerCase();
  const isFiltering = normalizedFilter.length > 0;

  const grouped = useMemo(() => {
    const wtByPath = new Map<string, string>();
    for (const wt of worktrees) wtByPath.set(wt.path, wt.workspaceId);

    const sessionMatches = (s: SessionSummary): boolean => {
      if (!normalizedFilter) return true;
      return (
        sessionLabel(s).toLowerCase().includes(normalizedFilter) ||
        (s.firstMessage ?? '').toLowerCase().includes(normalizedFilter) ||
        s.cwd.toLowerCase().includes(normalizedFilter) ||
        s.id.toLowerCase().includes(normalizedFilter)
      );
    };

    const workspaceMatches = (w: Workspace): boolean => {
      if (!normalizedFilter) return true;
      return (
        w.name.toLowerCase().includes(normalizedFilter) ||
        w.path.toLowerCase().includes(normalizedFilter)
      );
    };

    const byWorkspace = new Map<string, SessionSummary[]>();
    const ungrouped: SessionSummary[] = [];
    const archivedSessions: SessionSummary[] = [];

    for (const sess of sessions) {
      if (sess.archived) {
        if (sessionMatches(sess)) archivedSessions.push(sess);
        continue;
      }
      let matchedWs = workspaces.find((w) => sess.cwd === w.path || sess.cwd.startsWith(w.path + '/'));
      if (!matchedWs) {
        const wsId = wtByPath.get(sess.cwd);
        if (wsId) matchedWs = workspaces.find((w) => w.id === wsId);
      }
      if (matchedWs) {
        if (!normalizedFilter || sessionMatches(sess) || workspaceMatches(matchedWs)) {
          const list = byWorkspace.get(matchedWs.id) ?? [];
          list.push(sess);
          byWorkspace.set(matchedWs.id, list);
        }
      } else if (sessionMatches(sess)) {
        ungrouped.push(sess);
      }
    }

    for (const [wsId, list] of byWorkspace.entries()) {
      byWorkspace.set(wsId, sortSessions(list));
    }

    const activeWorkspaces = [...workspaces]
      .filter((w) => {
        if (w.archived) return false;
        if (!normalizedFilter) return true;
        return workspaceMatches(w) || (byWorkspace.get(w.id)?.length ?? 0) > 0;
      })
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));

    const archivedWorkspaces = workspaces.filter((w) => {
      if (!w.archived) return false;
      if (!normalizedFilter) return true;
      return workspaceMatches(w);
    });

    return {
      activeWorkspaces,
      archivedWorkspaces,
      byWorkspace,
      ungrouped: sortSessions(ungrouped),
      archivedSessions: sortSessions(archivedSessions),
    };
  }, [workspaces, worktrees, sessions, normalizedFilter]);

  const shortAgentDir = agentDir ? agentDir.replace(/^\/home\/[^/]+/, '~') : '~/.micropi';
  const ungroupedCollapsed = !isFiltering && collapsedGroups.has(UNGROUPED_KEY);
  const ungroupedRunning = grouped.ungrouped.some((s) => s.running);
  const archiveTotal = grouped.archivedWorkspaces.length + grouped.archivedSessions.length;
  const effectiveArchiveOpen = archiveOpen || (isFiltering && archiveTotal > 0);

  const menuWorkspace =
    openMenu?.kind === 'workspace' ? workspaces.find((w) => w.id === openMenu.id) ?? null : null;
  const menuSession =
    openMenu?.kind === 'session' ? sessions.find((s) => s.id === openMenu.id) ?? null : null;

  const renderSessionRow = (sess: SessionSummary, opts?: { showCwdTitle?: boolean; archived?: boolean }) => {
    const label = sessionLabel(sess);
    const isMenuOpen = openMenu?.kind === 'session' && openMenu.id === sess.id;
    const isEditing = editing?.kind === 'session' && editing.id === sess.id;
    const isSelected = sess.id === activeSessionId;

    return (
      <div
        key={sess.id}
        className={`${styles.sessRowWrap} ${opts?.archived ? styles.archivedRow : ''}`}
        data-selected={String(isSelected)}
        data-menu-open={String(isMenuOpen)}
      >
        {isEditing ? (
          <div className={`${styles.inlineRenameWrap} ${styles.inlineRenameWrapSession}`}>
            <input
              type="text"
              className={styles.inlineRenameInput}
              value={editValue}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setEditValue(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelEditRef.current = true;
                  setEditing(null);
                }
              }}
            />
          </div>
        ) : (
          <>
            <button
              type="button"
              className={styles.sessRow}
              onClick={() => onSelectSession(sess)}
              title={opts?.showCwdTitle ? `${sess.cwd}\n${label}` : label}
            >
              {sess.pinned && !opts?.archived && (
                <span className={styles.pinBadge} title="Pinned">
                  <PinIcon size={10.5} filled />
                </span>
              )}
              <span className={styles.sessLabel}>{label}</span>
              {sess.running ? (
                <span
                  className={`${styles.dot} ${styles.sessLiveDot} dot-live`}
                  style={{ background: 'var(--accent)' }}
                />
              ) : sess.readOnly ? (
                <span className={styles.sessMeta}>CLI</span>
              ) : (
                <span className={styles.sessMeta}>{relativeTime(sess.modified)}</span>
              )}
            </button>
            <div className={styles.sessActions}>
              <button
                type="button"
                className={styles.rowActionBtn}
                title={sess.archived ? 'Unarchive' : 'Archive'}
                aria-label={sess.archived ? 'Unarchive' : 'Archive'}
                onClick={(e) => {
                  e.stopPropagation();
                  void onUpdateSessionMeta(sess.id, { archived: !sess.archived });
                }}
              >
                <ArchiveIcon size={12.5} />
              </button>
              <button
                type="button"
                className={styles.rowActionBtn}
                data-pinned={String(Boolean(sess.pinned))}
                title={sess.pinned ? 'Unpin' : 'Pin'}
                aria-label={sess.pinned ? 'Unpin' : 'Pin'}
                onClick={(e) => {
                  e.stopPropagation();
                  void onUpdateSessionMeta(sess.id, { pinned: !sess.pinned });
                }}
              >
                <PinIcon size={12.5} filled={Boolean(sess.pinned)} />
              </button>
              <button
                type="button"
                className={styles.rowActionBtn}
                data-round="true"
                data-active={String(isMenuOpen)}
                data-menu-trigger="true"
                aria-haspopup="menu"
                aria-expanded={isMenuOpen}
                title="Session options"
                aria-label="Session options"
                onClick={(e) => handleOpenMenu('session', sess.id, e)}
              >
                <MoreVerticalIcon size={13} />
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <aside className={styles.sidebar}>
      <div className={styles.sidebarInner}>
        <button type="button" className={styles.newSessionBtn} onClick={onNewSession}>
          <PlusIcon size={13} />
          <span>New session</span>
        </button>

        <div className={styles.sidebarFilter}>
          <SearchIcon size={12.5} />
          <input
            type="text"
            className={styles.sidebarFilterInput}
            placeholder="Filter sessions…"
            aria-label="Filter sessions"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filterQuery) {
                e.stopPropagation();
                setFilterQuery('');
              }
            }}
          />
          {filterQuery && (
            <button
              type="button"
              className={styles.sidebarFilterClear}
              title="Clear filter"
              aria-label="Clear filter"
              onClick={() => setFilterQuery('')}
            >
              <CloseIcon size={10.5} />
            </button>
          )}
        </div>

        <div
          className={`${styles.sessionList} dsh-scroll`}
          onScroll={() => {
            if (openMenu) setOpenMenu(null);
          }}
        >
          {grouped.activeWorkspaces.length === 0 &&
            grouped.ungrouped.length === 0 &&
            archiveTotal === 0 && (
              <div className={styles.emptyHint}>
                {isFiltering ? (
                  <>No matches for "{filterQuery.trim()}".</>
                ) : (
                  <>
                    No workspace added yet.
                    <div style={{ marginTop: 8 }}>
                      <button type="button" className="dsh-chip" onClick={onOpenHostModal}>
                        <PlusIcon size={12} />
                        <span>Add workspace</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

          {grouped.activeWorkspaces.map((ws) => {
            const list = grouped.byWorkspace.get(ws.id) ?? [];
            const collapsed = !isFiltering && collapsedGroups.has(ws.id);
            const hasRunning = list.some((s) => s.running);
            const isHighlighted =
              activeWorkspaceId === ws.id || list.some((s) => s.id === activeSessionId);
            const isMenuOpen = openMenu?.kind === 'workspace' && openMenu.id === ws.id;
            const isEditing = editing?.kind === 'workspace' && editing.id === ws.id;

            return (
              <div key={ws.id} className={styles.group}>
                <div
                  className={styles.projHeader}
                  data-collapsed={String(collapsed)}
                  data-has-action="true"
                  data-menu-open={String(isMenuOpen)}
                >
                  {isEditing ? (
                    <div className={styles.inlineRenameWrap}>
                      <input
                        type="text"
                        className={styles.inlineRenameInput}
                        value={editValue}
                        autoFocus
                        onFocus={(e) => e.currentTarget.select()}
                        onChange={(e) => setEditValue(e.target.value)}
                        onBlur={commitRename}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitRename();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelEditRef.current = true;
                            setEditing(null);
                          }
                        }}
                      />
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={styles.projToggle}
                        aria-expanded={!collapsed}
                        onClick={() => toggleGroup(ws.id)}
                        title={collapsed ? `${ws.path} (expand)` : `${ws.path} (collapse)`}
                        style={isHighlighted ? { color: 'var(--ink-primary)' } : undefined}
                      >
                        <span className={styles.projIconWrap}>
                          <FolderIcon className={styles.folderIdle} />
                          <ChevronDownIcon className={styles.chevHover} />
                        </span>
                        <span className={styles.projName}>{ws.name}</span>
                        {isHighlighted && (activeCheckErrors > 0 || activeWorkspaceDirtyCount > 0) && (
                          <span
                            className={`${styles.projStatusDot} ${styles.pinBadge}`}
                            style={{
                              background: activeCheckErrors > 0 ? 'var(--red)' : 'var(--amber)',
                            }}
                            title={
                              activeCheckErrors > 0
                                ? `${activeCheckErrors} check ${activeCheckErrors === 1 ? 'error' : 'errors'}`
                                : `${activeWorkspaceDirtyCount} uncommitted ${activeWorkspaceDirtyCount === 1 ? 'change' : 'changes'}`
                            }
                          />
                        )}
                        {ws.pinned && (
                          <span className={styles.pinBadge} title="Pinned">
                            <PinIcon size={10.5} filled />
                          </span>
                        )}
                        {collapsed && hasRunning && (
                          <span
                            className={`${styles.dot} dot-live`}
                            style={{ background: 'var(--accent)' }}
                          />
                        )}
                        {collapsed && list.length > 0 && (
                          <span className={styles.projCount}>{list.length}</span>
                        )}
                      </button>
                      <div className={styles.projActions}>
                        <button
                          type="button"
                          className={styles.rowActionBtn}
                          disabled={creatingSession}
                          title={`New session in ${ws.name}`}
                          aria-label={`New session in ${ws.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            expandGroup(ws.id);
                            onNewSessionInWorkspace(ws);
                          }}
                        >
                          <PlusIcon size={12.5} />
                        </button>
                        <button
                          type="button"
                          className={styles.rowActionBtn}
                          data-round="true"
                          data-active={String(isMenuOpen)}
                          data-menu-trigger="true"
                          aria-haspopup="menu"
                          aria-expanded={isMenuOpen}
                          title={`Project options (${ws.name})`}
                          aria-label={`Project options (${ws.name})`}
                          onClick={(e) => handleOpenMenu('workspace', ws.id, e)}
                        >
                          <MoreVerticalIcon size={13} />
                        </button>
                      </div>
                    </>
                  )}
                </div>
                {!collapsed && list.slice(0, 20).map((sess) => renderSessionRow(sess))}
              </div>
            );
          })}

          {grouped.ungrouped.length > 0 && (
            <div className={styles.group}>
              <div className={styles.projHeader} data-collapsed={String(ungroupedCollapsed)}>
                <button
                  type="button"
                  className={styles.projToggle}
                  aria-expanded={!ungroupedCollapsed}
                  onClick={() => toggleGroup(UNGROUPED_KEY)}
                  title={
                    ungroupedCollapsed
                      ? 'Expand other sessions'
                      : 'Collapse other sessions'
                  }
                >
                  <span className={styles.projIconWrap}>
                    <FolderIcon className={styles.folderIdle} />
                    <ChevronDownIcon className={styles.chevHover} />
                  </span>
                  <span className={styles.projName}>Other sessions</span>
                  {ungroupedCollapsed && ungroupedRunning && (
                    <span
                      className={`${styles.dot} dot-live`}
                      style={{ background: 'var(--accent)' }}
                    />
                  )}
                  {ungroupedCollapsed && (
                    <span className={styles.projCount}>{grouped.ungrouped.length}</span>
                  )}
                </button>
              </div>
              {!ungroupedCollapsed &&
                grouped.ungrouped
                  .slice(0, 16)
                  .map((sess) => renderSessionRow(sess, { showCwdTitle: true }))}
            </div>
          )}

          {archiveTotal > 0 && (
            <div className={styles.archiveSection}>
              <div className={styles.projHeader} data-collapsed={String(!effectiveArchiveOpen)}>
                <button
                  type="button"
                  className={styles.projToggle}
                  aria-expanded={effectiveArchiveOpen}
                  onClick={() => setArchiveOpen((v) => !v)}
                  title={effectiveArchiveOpen ? 'Collapse archive' : 'Expand archive'}
                >
                  <span className={styles.projIconWrap}>
                    <ArchiveIcon size={12.5} className={styles.folderIdle} />
                    <ChevronDownIcon className={styles.chevHover} />
                  </span>
                  <span className={styles.projName}>Archive</span>
                  <span className={styles.projCount}>{archiveTotal}</span>
                </button>
              </div>

              {effectiveArchiveOpen && (
                <>
                  {grouped.archivedWorkspaces.length > 0 && (
                    <>
                      <div className={styles.archiveSubLabel}>Projects</div>
                      {grouped.archivedWorkspaces.map((ws) => {
                        const list = grouped.byWorkspace.get(ws.id) ?? [];
                        const isMenuOpen =
                          openMenu?.kind === 'workspace' && openMenu.id === ws.id;
                        return (
                          <div
                            key={ws.id}
                            className={`${styles.projHeader} ${styles.archivedRow}`}
                            data-has-action="true"
                            data-menu-open={String(isMenuOpen)}
                          >
                            <button
                              type="button"
                              className={styles.projToggle}
                              onClick={() => void onUpdateWorkspace(ws.id, { archived: false })}
                              title={`${ws.path} — click to restore`}
                            >
                              <span className={styles.projIconWrap}>
                                <FolderIcon size={12.5} />
                              </span>
                              <span className={styles.projName}>{ws.name}</span>
                              {list.length > 0 && (
                                <span className={styles.projCount}>{list.length}</span>
                              )}
                            </button>
                            <div className={styles.projActions}>
                              <button
                                type="button"
                                className={styles.rowActionBtn}
                                title="Unarchive"
                                aria-label="Unarchive"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void onUpdateWorkspace(ws.id, { archived: false });
                                }}
                              >
                                <ArchiveIcon size={12.5} />
                              </button>
                              <button
                                type="button"
                                className={styles.rowActionBtn}
                                data-round="true"
                                data-active={String(isMenuOpen)}
                                data-menu-trigger="true"
                                aria-haspopup="menu"
                                aria-expanded={isMenuOpen}
                                title={`Project options (${ws.name})`}
                                aria-label={`Project options (${ws.name})`}
                                onClick={(e) => handleOpenMenu('workspace', ws.id, e)}
                              >
                                <MoreVerticalIcon size={13} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </>
                  )}

                  {grouped.archivedSessions.length > 0 && (
                    <>
                      {grouped.archivedWorkspaces.length > 0 && (
                        <div className={styles.archiveSubLabel}>Sessions</div>
                      )}
                      {grouped.archivedSessions.map((sess) =>
                        renderSessionRow(sess, { showCwdTitle: true, archived: true }),
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        <div className={styles.sidebarFooter}>
          <button
            type="button"
            className={styles.footerHostBtn}
            onClick={onOpenHostModal}
            title={`Agent directory: ${agentDir}`}
          >
            <FolderIcon size={12.5} />
            <span className={styles.footerHostText}>{shortAgentDir}</span>
          </button>
          <button
            type="button"
            className="dsh-icon-btn"
            title="Settings"
            onClick={onOpenSettings}
          >
            <GearIcon size={13.5} />
          </button>
        </div>
      </div>

      {openMenu && menuWorkspace && (
        <div
          ref={menuRef}
          role="menu"
          className={styles.contextMenu}
          style={{ top: openMenu.top, left: openMenu.left }}
        >
          <div className={styles.contextMenuHeader} title={menuWorkspace.path}>
            {menuWorkspace.name}
          </div>
          {!menuWorkspace.archived && (
            <button
              type="button"
              role="menuitem"
              className={styles.contextMenuItem}
              onClick={() => {
                setOpenMenu(null);
                expandGroup(menuWorkspace.id);
                onNewSessionInWorkspace(menuWorkspace);
              }}
            >
              <span className={styles.contextMenuItemIcon}>
                <PlusIcon size={13} />
              </span>
              <span>New session</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              setOpenMenu(null);
              void onUpdateWorkspace(menuWorkspace.id, { pinned: !menuWorkspace.pinned });
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <PinIcon size={13} filled={Boolean(menuWorkspace.pinned)} />
            </span>
            <span>{menuWorkspace.pinned ? 'Unpin' : 'Pin'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => startRename('workspace', menuWorkspace.id, menuWorkspace.name)}
          >
            <span className={styles.contextMenuItemIcon}>
              <EditIcon size={13} />
            </span>
            <span>Rename</span>
          </button>

          <div className={styles.contextMenuSep} />

          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              setOpenMenu(null);
              onOpenWorkspaceHost(menuWorkspace);
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <ServerIcon size={13} />
            </span>
            <span>Worktrees &amp; Host…</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              setOpenMenu(null);
              onOpenWorkspaceSettings(menuWorkspace, 'prompt');
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <PromptIcon size={13} />
            </span>
            <span>Project prompt…</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              setOpenMenu(null);
              onOpenWorkspaceSettings(menuWorkspace, 'extensions');
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <PackageIcon size={13} />
            </span>
            <span>Project extensions…</span>
          </button>

          <div className={styles.contextMenuSep} />

          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              setOpenMenu(null);
              void onUpdateWorkspace(menuWorkspace.id, { archived: !menuWorkspace.archived });
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <ArchiveIcon size={13} />
            </span>
            <span>{menuWorkspace.archived ? 'Unarchive' : 'Archive'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={`${styles.contextMenuItem} ${styles.contextMenuDanger}`}
            onClick={() => {
              setOpenMenu(null);
              void onRemoveWorkspace(menuWorkspace.id);
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <TrashIcon size={13} />
            </span>
            <span>Remove from list</span>
          </button>
        </div>
      )}

      {openMenu && menuSession && (
        <div
          ref={menuRef}
          role="menu"
          className={styles.contextMenu}
          style={{ top: openMenu.top, left: openMenu.left }}
        >
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => startRename('session', menuSession.id, sessionLabel(menuSession))}
          >
            <span className={styles.contextMenuItemIcon}>
              <EditIcon size={13} />
            </span>
            <span>Rename</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              setOpenMenu(null);
              void onUpdateSessionMeta(menuSession.id, { pinned: !menuSession.pinned });
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <PinIcon size={13} filled={Boolean(menuSession.pinned)} />
            </span>
            <span>{menuSession.pinned ? 'Unpin' : 'Pin'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.contextMenuItem}
            onClick={() => {
              setOpenMenu(null);
              void onUpdateSessionMeta(menuSession.id, { archived: !menuSession.archived });
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <ArchiveIcon size={13} />
            </span>
            <span>{menuSession.archived ? 'Unarchive' : 'Archive'}</span>
          </button>

          <div className={styles.contextMenuSep} />

          <button
            type="button"
            role="menuitem"
            disabled={menuSession.readOnly}
            title={
              menuSession.readOnly
                ? 'Active in upi CLI — take over or close CLI first'
                : confirmDeleteId === menuSession.id
                  ? `Click again to permanently delete · ${CONFIRM_BYPASS_HINT}`
                  : `Permanently delete session · ${CONFIRM_BYPASS_HINT}`
            }
            className={`${styles.contextMenuItem} ${styles.contextMenuDanger}`}
            style={menuSession.readOnly ? { opacity: 0.45, cursor: 'default' } : undefined}
            onClick={(e) => {
              if (menuSession.readOnly) return;
              if (confirmDeleteId !== menuSession.id && !shiftBypassesConfirm(e)) {
                setConfirmDeleteId(menuSession.id);
                return;
              }
              setConfirmDeleteId(null);
              setOpenMenu(null);
              void onDeleteSession(menuSession.id);
            }}
          >
            <span className={styles.contextMenuItemIcon}>
              <TrashIcon size={13} />
            </span>
            <span>{confirmDeleteId === menuSession.id ? 'Confirm delete?' : 'Delete'}</span>
          </button>
        </div>
      )}
    </aside>
  );
});
