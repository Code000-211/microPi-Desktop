import React, { memo } from 'react';
import { formatShortcut, type KeybindingMap } from '../lib/keybindings';
import { GearIcon, PlusIcon, RightPanelIcon, SidebarIcon } from './Icons';
import styles from './AppShell.module.css';

interface TopBarProps {
  sidebarHidden: boolean;
  rightOpen: boolean;
  workspaceName: string;
  branch: string;
  hostLabel: string;
  isRemote: boolean;
  runningJobs: number;
  bindings: KeybindingMap;
  onToggleSidebar: () => void;
  onNewSession: () => void;
  onOpenHostModal: () => void;
  onOpenJobs: () => void;
  onToggleRight: () => void;
  onOpenSettings: () => void;
}

export const TopBar: React.FC<TopBarProps> = memo(({
  sidebarHidden,
  rightOpen,
  workspaceName,
  branch,
  hostLabel,
  isRemote,
  runningJobs,
  bindings,
  onToggleSidebar,
  onNewSession,
  onOpenHostModal,
  onOpenJobs,
  onToggleRight,
  onOpenSettings,
}) => (
  <header className={styles.topBar}>
    <div className={styles.topLeft}>
      <button
        type="button"
        className="dsh-icon-btn"
        data-active={String(!sidebarHidden)}
        title={`Sidebar (${formatShortcut(bindings.toggleSidebar)})`}
        onClick={onToggleSidebar}
      >
        <SidebarIcon />
      </button>
      <button
        type="button"
        className="dsh-icon-btn"
        title={`Neue Session (${formatShortcut(bindings.newSession)})`}
        onClick={onNewSession}
      >
        <PlusIcon />
      </button>
      <div className={styles.brand}>
        <span className={styles.brandBadge}>µ</span>
        <span className={styles.brandTitle}>microPi</span>
      </div>
    </div>

    <button
      type="button"
      className={styles.hostPill}
      title={`Host & Worktree (${formatShortcut(bindings.openHostModal)})`}
      onClick={onOpenHostModal}
    >
      <span className={styles.hostWorkspace}>{workspaceName || 'Kein Workspace'}</span>
      {branch && (
        <>
          <span className={styles.sep}>/</span>
          <span className={styles.hostBranch} title={branch}>{branch}</span>
        </>
      )}
      <span className={styles.sep}>·</span>
      <span
        className={styles.dot}
        style={{ background: isRemote ? 'var(--accent)' : 'var(--green)' }}
      />
      <span>{hostLabel}</span>
    </button>

    <div className={styles.topRight}>
      {runningJobs > 0 && (
        <button
          type="button"
          className={`dsh-icon-btn ${styles.jobsBtn}`}
          onClick={onOpenJobs}
          title="Hintergrund-Jobs anzeigen"
        >
          <span className={`${styles.dot} dot-live`} style={{ background: 'var(--accent)' }} />
          <span>{runningJobs === 1 ? '1 Job' : `${runningJobs} Jobs`}</span>
        </button>
      )}
      <button
        type="button"
        className="dsh-icon-btn"
        data-active={String(rightOpen)}
        title={`Rechtes Panel (${formatShortcut(bindings.toggleRightPanel)})`}
        onClick={onToggleRight}
      >
        <RightPanelIcon />
      </button>
      <button
        type="button"
        className="dsh-icon-btn"
        title={`Einstellungen (${formatShortcut(bindings.openSettings)})`}
        onClick={onOpenSettings}
      >
        <GearIcon />
      </button>
    </div>
  </header>
));
