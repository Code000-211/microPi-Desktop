import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { formatShortcut, type KeybindingMap } from '../lib/keybindings';
import type { RightTab, SessionSummary } from '../lib/types';
import {
  FileIcon,
  GearIcon,
  PlusIcon,
  PromptIcon,
  SearchIcon,
  ServerIcon,
  SidebarIcon,
  TerminalIcon,
  ThemeIcon,
} from './Icons';
import styles from './CommandPalette.module.css';

export interface PaletteItem {
  id: string;
  section: 'Files' | 'Sessions' | 'Actions';
  title: string;
  subtitle?: string;
  shortcut?: string;
  mono?: boolean;
  icon: React.ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  workspaceId: string | null;
  worktreePath?: string;
  sessions: SessionSummary[];
  bindings: KeybindingMap;
  hasActiveSession: boolean;
  checksEnabled: boolean;
  theme: 'dark' | 'light';
  onClose: () => void;
  onOpenFile: (relPath: string) => void;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onOpenRight: (tab: RightTab) => void;
  onToggleSidebar: () => void;
  onToggleTerminal: () => void;
  onToggleChecks: (enabled: boolean) => void;
  onToggleTheme: () => void;
  onOpenHostModal: () => void;
  onOpenSettings: () => void;
  onCompact: () => void;
}

function matchesQuery(haystack: string, q: string): boolean {
  if (!q) return true;
  const h = haystack.toLowerCase();
  if (h.includes(q)) return true;
  let qi = 0;
  for (let i = 0; i < h.length && qi < q.length; i++) {
    if (h[i] === q[qi]) qi++;
  }
  return qi === q.length;
}

export const CommandPalette: React.FC<CommandPaletteProps> = memo(({
  workspaceId,
  worktreePath,
  sessions,
  bindings,
  hasActiveSession,
  checksEnabled,
  theme,
  onClose,
  onOpenFile,
  onSelectSession,
  onNewSession,
  onOpenRight,
  onToggleSidebar,
  onToggleTerminal,
  onToggleChecks,
  onToggleTheme,
  onOpenHostModal,
  onOpenSettings,
  onCompact,
}) => {
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<string[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!workspaceId) {
      setFiles([]);
      return;
    }
    let cancelled = false;
    const trimmed = query.trim();
    const delay = trimmed ? 90 : 0;
    const timer = window.setTimeout(() => {
      api
        .workspaceFiles(workspaceId, trimmed, worktreePath, 30)
        .then((res) => {
          if (!cancelled) setFiles(res.files ?? []);
        })
        .catch(() => {
          if (!cancelled) setFiles([]);
        });
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [workspaceId, worktreePath, query]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PaletteItem[] = [];

    // 1. Workspace files
    const maxFiles = q ? 12 : 6;
    for (const f of files.slice(0, maxFiles)) {
      const idx = f.lastIndexOf('/');
      const name = idx >= 0 ? f.slice(idx + 1) : f;
      const dir = idx >= 0 ? f.slice(0, idx) : '';
      out.push({
        id: `file:${f}`,
        section: 'Files',
        title: name,
        subtitle: dir,
        mono: true,
        icon: <FileIcon size={13} />,
        run: () => {
          onOpenFile(f);
          onClose();
        },
      });
    }

    // 2. Sessions
    const matchingSessions = sessions
      .filter((s) => !s.archived)
      .filter((s) => {
        const label = s.name || s.firstMessage || 'New session';
        return matchesQuery(`${label} ${s.cwd}`, q);
      })
      .slice(0, q ? 8 : 5);
    for (const s of matchingSessions) {
      const label = (s.name || s.firstMessage || 'New session').trim();
      out.push({
        id: `session:${s.id}`,
        section: 'Sessions',
        title: label,
        subtitle: s.cwd.split('/').pop() || s.cwd,
        icon: <PromptIcon size={13} />,
        run: () => {
          onSelectSession(s.id);
          onClose();
        },
      });
    }

    // 3. Actions
    const actions: PaletteItem[] = [
      {
        id: 'act:new-session',
        section: 'Actions',
        title: 'New session',
        shortcut: formatShortcut(bindings.newSession),
        icon: <PlusIcon size={13} />,
        run: () => {
          onNewSession();
          onClose();
        },
      },
      {
        id: 'act:toggle-terminal',
        section: 'Actions',
        title: 'Toggle bottom terminal',
        shortcut: formatShortcut(bindings.toggleTerminal),
        icon: <TerminalIcon size={13} />,
        run: () => {
          onToggleTerminal();
          onClose();
        },
      },
      {
        id: 'act:toggle-sidebar',
        section: 'Actions',
        title: 'Toggle sidebar',
        shortcut: formatShortcut(bindings.toggleSidebar),
        icon: <SidebarIcon size={13} />,
        run: () => {
          onToggleSidebar();
          onClose();
        },
      },
      {
        id: 'act:host',
        section: 'Actions',
        title: 'Switch host, workspace, or worktree',
        shortcut: formatShortcut(bindings.openHostModal),
        icon: <ServerIcon size={13} />,
        run: () => {
          onOpenHostModal();
        },
      },
      {
        id: 'act:theme',
        section: 'Actions',
        title: theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme',
        icon: <ThemeIcon size={13} />,
        run: () => {
          onToggleTheme();
          onClose();
        },
      },
      {
        id: 'act:settings',
        section: 'Actions',
        title: 'Open Settings',
        shortcut: formatShortcut(bindings.openSettings),
        icon: <GearIcon size={13} />,
        run: () => {
          onOpenSettings();
        },
      },
    ];

    if (hasActiveSession) {
      actions.splice(
        2,
        0,
        {
          id: 'act:toggle-checks',
          section: 'Actions',
          title: checksEnabled ? 'Disable background checks / linter' : 'Enable background checks / linter',
          icon: <TerminalIcon size={13} />,
          run: () => {
            onToggleChecks(!checksEnabled);
            onClose();
          },
        },
        {
          id: 'act:diff',
          section: 'Actions',
          title: 'Open Diff & Git panel',
          icon: <FileIcon size={13} />,
          run: () => {
            onOpenRight('diff');
            onClose();
          },
        },
        {
          id: 'act:hub',
          section: 'Actions',
          title: 'Open Hub (Checks, Subagents, Jobs)',
          icon: <ServerIcon size={13} />,
          run: () => {
            onOpenRight('jobs');
            onClose();
          },
        },
        {
          id: 'act:compact',
          section: 'Actions',
          title: 'Compact conversation context',
          icon: <PromptIcon size={13} />,
          run: () => {
            onCompact();
            onClose();
          },
        },
      );
    }

    for (const act of actions) {
      if (matchesQuery(act.title, q)) {
        out.push(act);
      }
    }

    return out;
  }, [
    query,
    files,
    sessions,
    bindings,
    hasActiveSession,
    checksEnabled,
    theme,
    onOpenFile,
    onSelectSession,
    onNewSession,
    onOpenRight,
    onToggleSidebar,
    onToggleTerminal,
    onToggleChecks,
    onToggleTheme,
    onOpenHostModal,
    onOpenSettings,
    onCompact,
    onClose,
  ]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, items.length]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (items.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + items.length) % items.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = items[activeIdx] ?? items[0];
      target?.run();
    }
  };

  let lastSection = '';

  return (
    <div
      className={styles.backdrop}
      role="dialog"
      aria-label="Command palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.dialog} onKeyDown={handleKeyDown}>
        <div className={styles.inputRow}>
          <SearchIcon size={14} />
          <input
            ref={inputRef}
            type="text"
            className={styles.input}
            placeholder="Jump to file, session, or command…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className={styles.kbdHint}>Esc</span>
        </div>

        <div ref={listRef} className={`${styles.list} dsh-scroll`}>
          {items.length === 0 ? (
            <div className={styles.empty}>No matching files, sessions, or commands.</div>
          ) : (
            items.map((item, idx) => {
              const showHeader = item.section !== lastSection;
              lastSection = item.section;
              return (
                <React.Fragment key={item.id}>
                  {showHeader && <div className={styles.sectionLabel}>{item.section}</div>}
                  <button
                    type="button"
                    className={styles.item}
                    data-active={String(idx === activeIdx)}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => item.run()}
                  >
                    <span className={styles.itemIcon}>{item.icon}</span>
                    <span className={styles.itemMain}>
                      <span className={`${styles.itemTitle} ${item.mono ? 'mono' : ''}`}>
                        {item.title}
                      </span>
                      {item.subtitle && (
                        <span className={`${styles.itemSub} ${item.mono ? 'mono' : ''}`}>
                          {item.subtitle}
                        </span>
                      )}
                    </span>
                    {item.shortcut && <span className={styles.kbdHint}>{item.shortcut}</span>}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className={styles.footer}>
          <span>↑↓ Navigate · Enter Open</span>
          <span>{formatShortcut(bindings.commandPalette)}</span>
        </div>
      </div>
    </div>
  );
});
