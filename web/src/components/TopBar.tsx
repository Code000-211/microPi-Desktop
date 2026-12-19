import React, { memo } from 'react';
import { formatShortcut, type KeybindingMap } from '../lib/keybindings';
import type { AppUpdateStatus, WSConnectionState } from '../lib/types';
import { GearIcon, RefreshIcon, RightPanelIcon, SearchIcon, SidebarIcon, TerminalIcon } from './Icons';
import styles from './AppShell.module.css';

interface TopBarProps {
  sidebarHidden: boolean;
  rightOpen: boolean;
  terminalOpen?: boolean;
  workspaceName: string;
  branch: string;
  hostLabel: string;
  isRemote: boolean;
  runningJobs: number;
  wsState?: WSConnectionState;
  appUpdate?: AppUpdateStatus | null;
  bindings: KeybindingMap;
  onToggleSidebar: () => void;
  onOpenCommandPalette?: () => void;
  onOpenHostModal: () => void;
  onOpenJobs: () => void;
  onOpenAppUpdate?: () => void;
  onReconnectWS?: () => void;
  onToggleTerminal?: () => void;
  onToggleRight: () => void;
  onOpenSettings: () => void;
}

export const TopBar: React.FC<TopBarProps> = memo(({
  sidebarHidden,
  rightOpen,
  terminalOpen = false,
  workspaceName,
  branch,
  hostLabel,
  isRemote,
  runningJobs,
  wsState = 'idle',
  appUpdate = null,
  bindings,
  onToggleSidebar,
  onOpenCommandPalette,
  onOpenHostModal,
  onOpenJobs,
  onOpenAppUpdate,
  onReconnectWS,
  onToggleTerminal,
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
      {onOpenCommandPalette && (
        <button
          type="button"
          className={styles.quickOpenBtn}
          title={`Command palette / Quick open (${formatShortcut(bindings.commandPalette)})`}
          onClick={onOpenCommandPalette}
        >
          <SearchIcon size={12} />
          <span className={styles.quickOpenKbd}>{formatShortcut(bindings.commandPalette)}</span>
        </button>
      )}
    </div>

    <button
      type="button"
      className={styles.hostPill}
      title={`Host & Worktree (${formatShortcut(bindings.openHostModal)})`}
      onClick={onOpenHostModal}
    >
      <span className={styles.hostWorkspace}>{workspaceName || 'No workspace'}</span>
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
      <span className={styles.hostLabel}>{hostLabel}</span>
    </button>

    <div className={styles.topRight}>
      {(wsState === 'reconnecting' || wsState === 'offline') && (
        <button
          type="button"
          className={`dsh-icon-btn ${styles.jobsBtn}`}
          style={{ color: wsState === 'offline' ? 'var(--red)' : 'var(--amber)' }}
          onClick={onReconnectWS}
          title="Reconnect WebSocket now"
        >
          <RefreshIcon size={11.5} />
          <span>{wsState === 'offline' ? 'Offline' : 'Reconnecting…'}</span>
        </button>
      )}
      {(appUpdate?.restartRequired || appUpdate?.updateAvailable) && onOpenAppUpdate && (
        <button
          type="button"
          className={`dsh-icon-btn ${styles.jobsBtn}`}
          style={{ color: appUpdate.restartRequired ? 'var(--green)' : 'var(--accent)' }}
          onClick={onOpenAppUpdate}
          title={
            appUpdate.restartRequired
              ? `Updated to ${appUpdate.installedVersion || appUpdate.latestVersion} — restart microPi-Desktop to apply`
              : `Update microPi-Desktop to ${appUpdate.latestVersion}`
          }
        >
          <span
            className={styles.dot}
            style={{ background: appUpdate.restartRequired ? 'var(--green)' : 'var(--accent)' }}
          />
          <span>
            {appUpdate.restartRequired
              ? `Restart (${appUpdate.installedVersion || appUpdate.latestVersion})`
              : `Update ${appUpdate.latestVersion}`}
          </span>
        </button>
      )}
      {runningJobs > 0 && (
        <button
          type="button"
          className={`dsh-icon-btn ${styles.jobsBtn}`}
          onClick={onOpenJobs}
          title="Show background jobs"
        >
          <span className={`${styles.dot} dot-live`} style={{ background: 'var(--accent)' }} />
          <span>{runningJobs === 1 ? '1 Job' : `${runningJobs} Jobs`}</span>
        </button>
      )}
      {onToggleTerminal && (
        <button
          type="button"
          className="dsh-icon-btn"
          data-active={String(terminalOpen)}
          title={`Bottom terminal (${formatShortcut(bindings.toggleTerminal)})`}
          aria-label="Toggle bottom terminal"
          onClick={onToggleTerminal}
        >
          <TerminalIcon size={13.5} />
        </button>
      )}
      <button
        type="button"
        className="dsh-icon-btn"
        data-active={String(rightOpen)}
        title={`Right panel (${formatShortcut(bindings.toggleRightPanel)})`}
        onClick={onToggleRight}
      >
        <RightPanelIcon />
      </button>
      <button
        type="button"
        className="dsh-icon-btn"
        title={`Settings (${formatShortcut(bindings.openSettings)})`}
        onClick={onOpenSettings}
      >
        <GearIcon />
      </button>
    </div>
  </header>
));
