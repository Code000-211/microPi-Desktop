import React, { useState } from 'react';
import type { SSHHost, Workspace, WorktreeLink } from '../lib/types';
import { CloseIcon } from './Icons';
import styles from './SettingsModal.module.css';

interface HostWorktreeModalProps {
  workspaces: Workspace[];
  worktrees: WorktreeLink[];
  activeWorkspace: Workspace | null;
  activeWorktreePath?: string;
  isGitRepo: boolean;
  sshHosts: SSHHost[];
  activeHostLabel: string;
  onClose: () => void;
  onAddWorkspace: (path: string, name?: string) => Promise<void>;
  onSelectWorkspace: (ws: Workspace) => void;
  onRemoveWorkspace: (id: string) => Promise<void>;
  onCreateWorktree: (workspaceId: string, branch: string) => Promise<void>;
  onSelectWorktree: (path?: string) => void;
  onRemoveWorktree: (workspaceId: string, path: string) => Promise<void>;
  onConnectLocal: () => void;
  onConnectSSHHost: (alias: string) => void;
}

export const HostWorktreeModal: React.FC<HostWorktreeModalProps> = ({
  workspaces,
  worktrees,
  activeWorkspace,
  activeWorktreePath,
  isGitRepo,
  sshHosts,
  activeHostLabel,
  onClose,
  onAddWorkspace,
  onSelectWorkspace,
  onRemoveWorkspace,
  onCreateWorktree,
  onSelectWorktree,
  onRemoveWorktree,
  onConnectLocal,
  onConnectSSHHost,
}) => {
  const [newPath, setNewPath] = useState('');
  const [newBranch, setNewBranch] = useState('');
  const [busy, setBusy] = useState(false);

  const wsWorktrees = activeWorkspace
    ? worktrees.filter((w) => w.workspaceId === activeWorkspace.id)
    : [];

  const handleAddWorkspace = async () => {
    const p = newPath.trim();
    if (!p || busy) return;
    setBusy(true);
    try {
      await onAddWorkspace(p);
      setNewPath('');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateWT = async () => {
    if (!activeWorkspace || busy) return;
    setBusy(true);
    try {
      await onCreateWorktree(activeWorkspace.id, newBranch.trim());
      setNewBranch('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.glassModal}>
        <div className={styles.glassHead}>
          <span className={styles.heading}>Host, Workspaces & Worktrees</span>
          <button type="button" className="dsh-icon-btn" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <div className={`${styles.glassBody} dsh-scroll`}>
          {/* Hosts */}
          <div>
            <div className={styles.groupTitle}>Host</div>
            <div className={styles.card}>
              <div className={styles.row}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--green)' }} />
                  <div>
                    <div className={styles.label}>Lokal</div>
                    <div className={styles.desc}>upi-daemon auf diesem Rechner</div>
                  </div>
                </div>
                {activeHostLabel === 'Lokal' ? (
                  <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--accent)' }}>Aktiv</span>
                ) : (
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ color: 'var(--accent)' }}
                    onClick={onConnectLocal}
                  >
                    Wechseln
                  </button>
                )}
              </div>
              {sshHosts.map((h) => (
                <div key={h.alias} className={styles.row}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)' }} />
                    <div>
                      <div className={`${styles.label} mono`}>ssh: {h.alias}</div>
                      <div className={styles.desc}>{h.hostName || '~/.ssh/config'}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ color: 'var(--accent)' }}
                    onClick={() => onConnectSSHHost(h.alias)}
                  >
                    Verbinden
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Workspaces */}
          <div>
            <div className={styles.groupTitle}>Workspaces (Ordner oder Git-Repo)</div>
            <div className={styles.card}>
              {workspaces.map((ws) => (
                <div key={ws.id} className={styles.row}>
                  <div
                    style={{ flex: 1, minWidth: 0, cursor: 'pointer' }}
                    onClick={() => {
                      onSelectWorkspace(ws);
                      onSelectWorktree(undefined);
                    }}
                  >
                    <div className={styles.label} style={{ fontWeight: activeWorkspace?.id === ws.id ? 500 : 400 }}>
                      {ws.name}
                    </div>
                    <div className={`${styles.desc} mono`} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {ws.path}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 4, flex: 'none' }}>
                    {activeWorkspace?.id === ws.id && (
                      <span style={{ fontSize: 11.5, color: 'var(--accent)', alignSelf: 'center', padding: '0 4px' }}>
                        Aktiv
                      </span>
                    )}
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11, color: 'var(--ink-tertiary)' }}
                      onClick={() => void onRemoveWorkspace(ws.id)}
                    >
                      Entfernen
                    </button>
                  </div>
                </div>
              ))}
              <div className={styles.row}>
                <input
                  type="text"
                  className="dsh-input mono"
                  style={{ flex: 1 }}
                  placeholder="/pfad/zum/ordner"
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleAddWorkspace();
                  }}
                />
                <button
                  type="button"
                  className="dsh-primary-btn"
                  disabled={!newPath.trim() || busy}
                  onClick={() => void handleAddWorkspace()}
                >
                  Hinzufügen
                </button>
              </div>
            </div>
          </div>

          {/* Git Worktrees for active Git workspace */}
          {activeWorkspace && isGitRepo && (
            <div>
              <div className={styles.groupTitle}>Git-Worktrees ({activeWorkspace.name})</div>
              <div className={styles.card}>
                <div className={styles.row} style={{ cursor: 'pointer' }} onClick={() => onSelectWorktree(undefined)}>
                  <div>
                    <div className={styles.label}>Haupt-Arbeitsverzeichnis</div>
                    <div className={`${styles.desc} mono`}>{activeWorkspace.path}</div>
                  </div>
                  {!activeWorktreePath && (
                    <span style={{ fontSize: 11.5, color: 'var(--accent)', fontWeight: 500 }}>Aktiv</span>
                  )}
                </div>
                {wsWorktrees.map((wt) => (
                  <div key={wt.path} className={styles.row}>
                    <div style={{ flex: 1, minWidth: 0, cursor: 'pointer' }} onClick={() => onSelectWorktree(wt.path)}>
                      <div className={`${styles.label} mono`}>{wt.branch}</div>
                      <div className={`${styles.desc} mono`} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {wt.path}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 4, flex: 'none' }}>
                      {activeWorktreePath === wt.path && (
                        <span style={{ fontSize: 11.5, color: 'var(--accent)', alignSelf: 'center', padding: '0 4px' }}>
                          Aktiv
                        </span>
                      )}
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                        onClick={() => void onRemoveWorktree(activeWorkspace.id, wt.path)}
                      >
                        Löschen
                      </button>
                    </div>
                  </div>
                ))}
                <div className={styles.row}>
                  <input
                    type="text"
                    className="dsh-input mono"
                    style={{ flex: 1 }}
                    placeholder="wt/feature-name"
                    value={newBranch}
                    onChange={(e) => setNewBranch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleCreateWT();
                    }}
                  />
                  <button
                    type="button"
                    className="dsh-primary-btn"
                    disabled={busy}
                    onClick={() => void handleCreateWT()}
                  >
                    Anlegen
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
