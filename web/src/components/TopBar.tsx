import React, { memo } from 'react';
import { formatShortcut, type KeybindingMap } from '../lib/keybindings';
import type { AppUpdateStatus, WSConnectionState } from '../lib/types';
import {
  GearIcon,
  MoonIcon,
  RefreshIcon,
  RightPanelIcon,
  SearchIcon,
  SidebarIcon,
  SunIcon,
  TerminalIcon,
} from './Icons';
import styles from './AppShell.module.css';

interface TopBarProps {
  sidebarHidden: boolean;
  rightOpen: boolean;
  terminalOpen?: boolean;
  theme?: 'light' | 'dark';
  workspaceName: string;
  branch: string;
  hostLabel: string;
  isRemote: boolean;
  runningJobs: number;
  needsCount?: number;
  wsState?: WSConnectionState;
  appUpdate?: AppUpdateStatus | null;
  bindings: KeybindingMap;
  onToggleSidebar: () => void;
  onOpenCommandPalette?: () => void;
  onOpenHostModal: () => void;
  onOpenInbox?: () => void;
  onOpenJobs: () => void;
  onOpenAppUpdate?: () => void;
  onReconnectWS?: () => void;
  onToggleTheme?: () => void;
  onToggleTerminal?: () => void;
  onToggleRight: () => void;
  onOpenSettings: () => void;
}

export const TopBar: React.FC<TopBarProps> = memo(({
  sidebarHidden,
  rightOpen,
  terminalOpen = false,
  theme = 'dark',
  workspaceName,
  branch,
  hostLabel,
  isRemote,
  runningJobs,
  needsCount = 0,
  wsState = 'idle',
  appUpdate = null,
  bindings,
  onToggleSidebar,
  onOpenCommandPalette,
  onOpenHostModal,
  onOpenInbox,
  onOpenJobs,
  onOpenAppUpdate,
  onReconnectWS,
  onToggleTheme,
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

      <button
        type="button"
        className={styles.hostPill}
        title={`Host & Worktree (${formatShortcut(bindings.openHostModal)})`}
        onClick={onOpenHostModal}
      >
        <span className={styles.hostBrand}>µPi</span>
        <span className={styles.sep}>/</span>
        <span className={styles.hostWorkspace}>{workspaceName || 'No workspace'}</span>
        {branch && (
          <>
            <span className={styles.sep}>/</span>
            <span className={styles.hostBranch} title={branch}>{branch}</span>
          </>
        )}
        {isRemote && (
          <>
            <span className={styles.sep}>·</span>
            <span className={styles.dot} style={{ background: 'var(--accent)' }} />
            <span>{hostLabel}</span>
          </>
        )}
      </button>
    </div>

    {onOpenCommandPalette && (
      <button
        type="button"
        className={styles.quickOpenBtn}
        title={`Command palette / Quick open (${formatShortcut(bindings.commandPalette)})`}
        onClick={onOpenCommandPalette}
      >
        <span className={styles.quickOpenLeft}>
          <SearchIcon size={12} />
          <span>Jump to worktree…</span>
        </span>
        <span className={styles.quickOpenKbd}>{formatShortcut(bindings.commandPalette)}</span>
      </button>
    )}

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
      {needsCount > 0 && onOpenInbox && (
        <button
          type="button"
          className={`dsh-icon-btn ${styles.jobsBtn}`}
          onClick={onOpenInbox}
          title={`${needsCount} waiting for input`}
        >
          <span className={styles.dot} style={{ background: 'var(--amber)' }} />
          <span className="mono">{needsCount}</span>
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
      <span className={styles.topDivider} />
      {onToggleTheme && (
        <button
          type="button"
          className="dsh-icon-btn"
          title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          aria-label="Toggle theme"
          onClick={onToggleTheme}
        >
          {theme === 'dark' ? <SunIcon size={14} /> : <MoonIcon size={14} />}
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
