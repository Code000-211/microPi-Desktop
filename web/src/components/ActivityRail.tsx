import React, { memo } from 'react';
import { BookIcon, GearIcon, GitBranchIcon, InboxIcon, TerminalIcon } from './Icons';
import styles from './AppShell.module.css';

export type RailView = 'workspace' | 'inbox';

interface ActivityRailProps {
  activeView: RailView;
  needsCount: number;
  terminalOpen: boolean;
  onSelectView: (view: RailView) => void;
  onOpenMemory: () => void;
  onToggleTerminal: () => void;
  onOpenSettings: () => void;
}

export const ActivityRail: React.FC<ActivityRailProps> = memo(({
  activeView,
  needsCount,
  terminalOpen,
  onSelectView,
  onOpenMemory,
  onToggleTerminal,
  onOpenSettings,
}) => (
  <nav className={styles.activityRail} aria-label="Workspace navigation">
    <button
      type="button"
      className="dsh-icon-btn"
      data-active={String(activeView === 'workspace')}
      title="Worktrees"
      aria-label="Worktrees"
      onClick={() => onSelectView('workspace')}
    >
      <GitBranchIcon size={15} />
    </button>

    <button
      type="button"
      className={`dsh-icon-btn ${styles.railInboxBtn}`}
      data-active={String(activeView === 'inbox')}
      title={needsCount > 0 ? `Inbox (${needsCount} active)` : 'Inbox'}
      aria-label="Inbox"
      onClick={() => onSelectView('inbox')}
    >
      <InboxIcon size={15} />
      {needsCount > 0 && <span className={styles.railBadgeDot} />}
    </button>

    <button
      type="button"
      className="dsh-icon-btn"
      title="Memory & Skills"
      aria-label="Memory & Skills"
      onClick={onOpenMemory}
    >
      <BookIcon size={15} />
    </button>

    <button
      type="button"
      className="dsh-icon-btn"
      data-active={String(terminalOpen)}
      title="Terminal"
      aria-label="Terminal"
      onClick={onToggleTerminal}
    >
      <TerminalIcon size={15} />
    </button>

    <div className={styles.railSpacer} />

    <button
      type="button"
      className="dsh-icon-btn"
      title="Settings"
      aria-label="Settings"
      onClick={onOpenSettings}
    >
      <GearIcon size={15} />
    </button>
  </nav>
));
