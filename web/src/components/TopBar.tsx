import React, { memo } from 'react';
import { formatShortcut, type KeybindingMap } from '../lib/keybindings';
import type { WSConnectionState } from '../lib/types';
import { GearIcon, RefreshIcon, RightPanelIcon, SidebarIcon } from './Icons';
import styles from './AppShell.module.css';

interface TopBarProps {
  sidebarHidden: boolean;
  rightOpen: boolean;
  workspaceName: string;
  branch: string;
  hostLabel: string;
  isRemote: boolean;
  runningJobs: number;
  wsState?: WSConnectionState;
  bindings: KeybindingMap;
  onToggleSidebar: () => void;
  onOpenHostModal: () => void;
  onOpenJobs: () => void;
  onReconnectWS?: () => void;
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
  wsState = 'idle',
  bindings,
  onToggleSidebar,
  onOpenHostModal,
  onOpenJobs,
  onReconnectWS,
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
      {(wsState === 'reconnecting' || wsState === 'offline') && (
        <button
          type="button"
          className={`dsh-icon-btn ${styles.jobsBtn}`}
          style={{ color: wsState === 'offline' ? 'var(--red)' : 'var(--amber)' }}
          onClick={onReconnectWS}
          title="WebSocket-Verbindung jetzt neu aufbauen"
        >
          <RefreshIcon size={11.5} />
          <span>{wsState === 'offline' ? 'Offline' : 'Verbinde neu…'}</span>
        </button>
      )}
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
