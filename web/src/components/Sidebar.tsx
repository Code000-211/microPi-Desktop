import React, { memo, useCallback, useMemo, useState } from 'react';
import type { SessionSummary, Workspace, WorktreeLink } from '../lib/types';
import { ChevronDownIcon, FolderIcon, GearIcon, PlusIcon } from './Icons';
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
  hostLabel: string;
  agentDir: string;
  isRemote: boolean;
  onNewSession: () => void;
  onSelectWorkspace: (ws: Workspace) => void;
  onSelectSession: (sess: SessionSummary) => void;
  onOpenHostModal: () => void;
  onOpenSettings: () => void;
}

function relativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'jetzt';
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
  return s.id.slice(0, 8);
}

export const Sidebar: React.FC<SidebarProps> = memo(({
  workspaces,
  worktrees,
  sessions,
  activeSessionId,
  activeWorkspaceId,
  hostLabel,
  agentDir,
  isRemote,
  onNewSession,
  onSelectWorkspace,
  onSelectSession,
  onOpenHostModal,
  onOpenSettings,
}) => {
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(loadCollapsedGroups);

  const toggleGroup = useCallback((groupId: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      saveCollapsedGroups(next);
      return next;
    });
  }, []);

  const grouped = useMemo(() => {
    const wtByPath = new Map<string, string>();
    for (const wt of worktrees) wtByPath.set(wt.path, wt.workspaceId);

    const byWorkspace = new Map<string, SessionSummary[]>();
    const ungrouped: SessionSummary[] = [];

    for (const sess of sessions) {
      let matchedWs = workspaces.find((w) => sess.cwd === w.path || sess.cwd.startsWith(w.path + '/'));
      if (!matchedWs) {
        const wsId = wtByPath.get(sess.cwd);
        if (wsId) matchedWs = workspaces.find((w) => w.id === wsId);
      }
      if (matchedWs) {
        const list = byWorkspace.get(matchedWs.id) ?? [];
        list.push(sess);
        byWorkspace.set(matchedWs.id, list);
      } else {
        ungrouped.push(sess);
      }
    }
    return { byWorkspace, ungrouped };
  }, [workspaces, worktrees, sessions]);

  const shortAgentDir = agentDir ? agentDir.replace(/^\/home\/[^/]+/, '~') : '~/.micropi';
  const ungroupedCollapsed = collapsedGroups.has(UNGROUPED_KEY);
  const ungroupedRunning = grouped.ungrouped.some((s) => s.running);

  return (
    <aside className={styles.sidebar}>
      <div className={styles.sidebarInner}>
        <button type="button" className={styles.newSessionBtn} onClick={onNewSession}>
          <PlusIcon size={13} />
          <span>New session</span>
        </button>

        <div className={`${styles.sessionList} dsh-scroll`}>
          {workspaces.length === 0 && grouped.ungrouped.length === 0 && (
            <div className={styles.emptyHint}>
              Noch kein Repository hinzugefügt.
              <div style={{ marginTop: 8 }}>
                <button type="button" className="dsh-chip" onClick={onOpenHostModal}>
                  <PlusIcon size={12} />
                  <span>Workspace hinzufügen</span>
                </button>
              </div>
            </div>
          )}

          {workspaces.map((ws) => {
            const list = grouped.byWorkspace.get(ws.id) ?? [];
            const collapsed = collapsedGroups.has(ws.id);
            const hasRunning = list.some((s) => s.running);
            const isHighlighted =
              activeWorkspaceId === ws.id || list.some((s) => s.id === activeSessionId);
            return (
              <div key={ws.id} className={styles.group}>
                <div
                  className={styles.projHeader}
                  data-collapsed={String(collapsed)}
                  data-has-action="true"
                >
                  <button
                    type="button"
                    className={styles.projToggle}
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroup(ws.id)}
                    title={collapsed ? `${ws.path} (aufklappen)` : `${ws.path} (zuklappen)`}
                    style={isHighlighted ? { color: 'var(--ink-primary)' } : undefined}
                  >
                    <span className={styles.projIconWrap}>
                      <FolderIcon className={styles.folderIdle} />
                      <ChevronDownIcon className={styles.chevHover} />
                    </span>
                    <span className={styles.projName}>{ws.name}</span>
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
                  <button
                    type="button"
                    className={styles.projNewBtn}
                    title={`Neue Session in ${ws.name}`}
                    aria-label={`Neue Session in ${ws.name}`}
                    onClick={() => onSelectWorkspace(ws)}
                  >
                    <PlusIcon size={12} />
                  </button>
                </div>
                {!collapsed &&
                  list.slice(0, 14).map((sess) => (
                    <button
                      key={sess.id}
                      type="button"
                      className={styles.sessRow}
                      data-selected={String(sess.id === activeSessionId)}
                      onClick={() => onSelectSession(sess)}
                      title={sessionLabel(sess)}
                    >
                      <span className={styles.sessLabel}>{sessionLabel(sess)}</span>
                      {sess.running ? (
                        <span
                          className={`${styles.dot} dot-live`}
                          style={{ background: 'var(--accent)' }}
                        />
                      ) : sess.readOnly ? (
                        <span className={styles.sessMeta}>CLI</span>
                      ) : (
                        <span className={styles.sessMeta}>{relativeTime(sess.modified)}</span>
                      )}
                    </button>
                  ))}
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
                  title={ungroupedCollapsed ? 'Weitere Sessions aufklappen' : 'Weitere Sessions zuklappen'}
                >
                  <span className={styles.projIconWrap}>
                    <FolderIcon className={styles.folderIdle} />
                    <ChevronDownIcon className={styles.chevHover} />
                  </span>
                  <span className={styles.projName}>Weitere Sessions</span>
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
                grouped.ungrouped.slice(0, 12).map((sess) => (
                  <button
                    key={sess.id}
                    type="button"
                    className={styles.sessRow}
                    data-selected={String(sess.id === activeSessionId)}
                    onClick={() => onSelectSession(sess)}
                    title={`${sess.cwd}\n${sessionLabel(sess)}`}
                  >
                    <span className={styles.sessLabel}>{sessionLabel(sess)}</span>
                    <span className={styles.sessMeta}>{relativeTime(sess.modified)}</span>
                  </button>
                ))}
            </div>
          )}
        </div>

        <div className={styles.sidebarFooter}>
          <button
            type="button"
            className={styles.footerHostBtn}
            onClick={onOpenHostModal}
            title={agentDir}
          >
            <span
              className={styles.dot}
              style={{ background: isRemote ? 'var(--accent)' : 'var(--green)' }}
            />
            <span className={styles.footerHostText}>
              {hostLabel} · {shortAgentDir}
            </span>
          </button>
          <button
            type="button"
            className="dsh-icon-btn"
            title="Einstellungen"
            onClick={onOpenSettings}
          >
            <GearIcon size={13.5} />
          </button>
        </div>
      </div>
    </aside>
  );
});
