import React, { useState } from 'react';
import { ApiError, normPath } from '../lib/api';
import { CONFIRM_BYPASS_HINT, shiftBypassesConfirm } from '../lib/confirm';
import type { SessionDetail, SSHHost, Workspace, WorktreeLink } from '../lib/types';
import { DirectoryPicker } from './DirectoryPicker';
import { CloseIcon, FolderIcon, GitForkIcon, MergeIcon } from './Icons';
import styles from './SettingsModal.module.css';

interface HostWorktreeModalProps {
  workspaces: Workspace[];
  worktrees: WorktreeLink[];
  activeWorkspace: Workspace | null;
  activeWorktreePath?: string;
  inChatSession?: boolean;
  activeSession?: SessionDetail | null;
  isGitRepo: boolean;
  sshHosts: SSHHost[];
  activeHostLabel: string;
  onClose: () => void;
  onAddWorkspace: (path: string, name?: string) => Promise<void>;
  onSelectWorkspace: (ws: Workspace) => void;
  onRemoveWorkspace: (id: string) => Promise<void>;
  onCreateWorktree: (workspaceId: string, branch: string) => Promise<void>;
  onStartSessionInDir: (ws: Workspace, wtPath?: string) => void | Promise<void>;
  onSelectHeroTarget: (wtPath?: string) => void;
  onForkToWorktree?: (wtPath: string) => void;
  onRemoveWorktree: (
    workspaceId: string,
    path: string,
    opts?: { force?: boolean; deleteBranch?: boolean },
  ) => Promise<void>;
  onMergeWorktree: (
    workspaceId: string,
    wtPath: string,
    opts?: { squash?: boolean; deleteWorktree?: boolean; deleteBranch?: boolean; forceDelete?: boolean },
  ) => Promise<void>;
  onConnectLocal: () => void;
  onConnectSSHHost: (alias: string) => Promise<void>;
}

export const HostWorktreeModal: React.FC<HostWorktreeModalProps> = ({
  workspaces,
  worktrees,
  activeWorkspace,
  activeWorktreePath,
  inChatSession = false,
  activeSession = null,
  isGitRepo,
  sshHosts,
  activeHostLabel,
  onClose,
  onAddWorkspace,
  onSelectWorkspace,
  onRemoveWorkspace,
  onCreateWorktree,
  onStartSessionInDir,
  onSelectHeroTarget,
  onForkToWorktree,
  onRemoveWorktree,
  onMergeWorktree,
  onConnectLocal,
  onConnectSSHHost,
}) => {
  const [newPath, setNewPath] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [newBranch, setNewBranch] = useState('');
  const [busy, setBusy] = useState(false);
  const [connectingHost, setConnectingHost] = useState<string | null>(null);
  const [mergeOpenPath, setMergeOpenPath] = useState<string | null>(null);
  const [mergeDeleteBranch, setMergeDeleteBranch] = useState(false);
  const [mergeDirtyState, setMergeDirtyState] = useState<{ path: string; dirtyCount?: number } | null>(null);
  const [dirtyDeleteState, setDirtyDeleteState] = useState<{ path: string; dirtyCount?: number } | null>(null);
  const [rowError, setRowError] = useState<{ path: string; message: string } | null>(null);

  const wsWorktrees = activeWorkspace
    ? worktrees.filter((w) => w.workspaceId === activeWorkspace.id)
    : [];

  const activeSessionCwdNorm = normPath(activeSession?.cwd);
  const activeWtNorm = normPath(activeWorktreePath);
  const mainNorm = normPath(activeWorkspace?.path);

  const canForkFromSession = Boolean(
    inChatSession && activeSession && !activeSession.running && onForkToWorktree,
  );

  const handleAddWorkspace = async (overridePath?: string) => {
    const p = (overridePath ?? newPath).trim();
    if (!p || busy) return;
    setBusy(true);
    try {
      await onAddWorkspace(p);
      setNewPath('');
      setPickerOpen(false);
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
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleMergeKeep = async (wtPath: string) => {
    if (!activeWorkspace || busy) return;
    setBusy(true);
    setRowError(null);
    try {
      await onMergeWorktree(activeWorkspace.id, wtPath, { deleteWorktree: false });
      setMergeOpenPath(null);
      setMergeDeleteBranch(false);
      setMergeDirtyState(null);
    } catch (err) {
      setRowError({
        path: wtPath,
        message: err instanceof Error ? err.message : 'Merge failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleMergeAndDelete = async (wtPath: string, forceDelete: boolean) => {
    if (!activeWorkspace || busy) return;
    setBusy(true);
    setRowError(null);
    try {
      await onMergeWorktree(activeWorkspace.id, wtPath, {
        deleteWorktree: true,
        deleteBranch: mergeDeleteBranch,
        forceDelete,
      });
      setMergeOpenPath(null);
      setMergeDirtyState(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.code === 'worktree_dirty') {
        setMergeDirtyState({ path: wtPath, dirtyCount: err.data?.dirtyCount });
      } else {
        setRowError({
          path: wtPath,
          message: err instanceof Error ? err.message : 'Merge failed',
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveWT = async (wtPath: string, force: boolean) => {
    if (!activeWorkspace || busy) return;
    setBusy(true);
    setRowError(null);
    setMergeOpenPath(null);
    setMergeDirtyState(null);
    try {
      await onRemoveWorktree(activeWorkspace.id, wtPath, { force });
      setDirtyDeleteState(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.code === 'worktree_dirty') {
        setDirtyDeleteState({ path: wtPath, dirtyCount: err.data?.dirtyCount });
      } else {
        setRowError({
          path: wtPath,
          message: err instanceof Error ? err.message : 'Failed to delete worktree',
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleConnectSSH = async (alias: string) => {
    if (connectingHost) return;
    setConnectingHost(alias);
    try {
      await onConnectSSHHost(alias);
    } finally {
      setConnectingHost(null);
    }
  };

  const isCurrentMain = Boolean(inChatSession && activeSession && activeSessionCwdNorm === mainNorm);
  const isHeroSelectedMain = !inChatSession && !activeWtNorm;

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.glassModal}>
        <div className={styles.glassHead}>
          <span className={styles.heading}>Host, Workspaces &amp; Worktrees</span>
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
                    <div className={styles.label}>Local</div>
                    <div className={styles.desc}>upi-daemon on this machine</div>
                  </div>
                </div>
                {activeHostLabel === 'Local' ? (
                  <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--accent)' }}>Active</span>
                ) : (
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ color: 'var(--accent)' }}
                    disabled={connectingHost !== null}
                    onClick={onConnectLocal}
                  >
                    Switch
                  </button>
                )}
              </div>
              {sshHosts.map((h) => {
                const isActive = activeHostLabel === `ssh: ${h.alias}`;
                const isConnecting = connectingHost === h.alias;
                return (
                  <div key={h.alias} className={styles.row}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)' }} />
                      <div>
                        <div className={`${styles.label} mono`}>ssh: {h.alias}</div>
                        <div className={styles.desc}>{h.hostName || '~/.ssh/config'}</div>
                      </div>
                    </div>
                    {isActive ? (
                      <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--accent)' }}>Active</span>
                    ) : (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ color: 'var(--accent)' }}
                        disabled={connectingHost !== null}
                        onClick={() => void handleConnectSSH(h.alias)}
                      >
                        {isConnecting ? 'Connecting…' : 'Connect'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Workspaces */}
          <div>
            <div className={styles.groupTitle}>Workspaces (folder or Git repo)</div>
            <div className={styles.card}>
              {workspaces.map((ws) => (
                <div key={ws.id} className={styles.row}>
                  <div
                    style={{ flex: 1, minWidth: 0, cursor: 'pointer' }}
                    onClick={() => onSelectWorkspace(ws)}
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
                        Active
                      </span>
                    )}
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11, color: 'var(--ink-tertiary)' }}
                      onClick={() => void onRemoveWorkspace(ws.id)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
              <div className={styles.row} style={{ flexWrap: 'wrap', gap: 6 }}>
                <input
                  type="text"
                  className="dsh-input mono"
                  style={{ flex: '1 1 160px', minWidth: 0 }}
                  placeholder="/path/to/folder"
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleAddWorkspace();
                  }}
                />
                <button
                  type="button"
                  className="dsh-chip"
                  data-on={String(pickerOpen)}
                  onClick={() => setPickerOpen((v) => !v)}
                  title="Browse folders on active host"
                >
                  <FolderIcon size={12.5} />
                  <span>Browse…</span>
                </button>
                <button
                  type="button"
                  className="dsh-primary-btn"
                  disabled={!newPath.trim() || busy}
                  onClick={() => void handleAddWorkspace()}
                >
                  Add
                </button>
              </div>
              {pickerOpen && (
                <DirectoryPicker
                  initialPath={newPath.trim() || activeWorkspace?.path}
                  busy={busy}
                  onSelect={(dirPath) => handleAddWorkspace(dirPath)}
                  onClose={() => setPickerOpen(false)}
                />
              )}
            </div>
          </div>

          {/* Git Worktrees for active Git workspace */}
          {activeWorkspace && isGitRepo && (
            <div>
              <div className={styles.groupTitle}>Git Worktrees ({activeWorkspace.name})</div>
              <div className={styles.card}>
                {/* Main working directory row */}
                <div className={styles.row} style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ flex: '1 1 140px', minWidth: 0, maxWidth: '100%' }}>
                    <div className={styles.label}>Main working directory</div>
                    <div className={`${styles.desc} mono`} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {activeWorkspace.path}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', flex: '0 1 auto', maxWidth: '100%' }}>
                    {isCurrentMain && (
                      <span style={{ fontSize: 11.5, color: 'var(--accent)', fontWeight: 500, padding: '0 4px' }}>
                        Current session
                      </span>
                    )}
                    {isHeroSelectedMain && (
                      <span style={{ fontSize: 11.5, color: 'var(--accent)', fontWeight: 500, padding: '0 4px' }}>
                        Selected
                      </span>
                    )}
                    {inChatSession ? (
                      <>
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11 }}
                          disabled={busy}
                          onClick={() => {
                            void onStartSessionInDir(activeWorkspace, undefined);
                            onClose();
                          }}
                        >
                          New session
                        </button>
                        {canForkFromSession && activeSessionCwdNorm !== mainNorm && (
                          <button
                            type="button"
                            className="dsh-chip"
                            style={{ height: 22, fontSize: 11, color: 'var(--accent)' }}
                            disabled={busy}
                            onClick={() => {
                              onForkToWorktree?.(activeWorkspace.path);
                              onClose();
                            }}
                          >
                            <GitForkIcon size={11} />
                            <span>Fork…</span>
                          </button>
                        )}
                      </>
                    ) : (
                      !isHeroSelectedMain && (
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11, color: 'var(--accent)' }}
                          disabled={busy}
                          onClick={() => {
                            onSelectHeroTarget(undefined);
                            onClose();
                          }}
                        >
                          Select
                        </button>
                      )
                    )}
                  </div>
                </div>

                {/* Worktree rows */}
                {wsWorktrees.map((wt) => {
                  const wtNorm = normPath(wt.path);
                  const isCurrentWt = Boolean(inChatSession && activeSession && activeSessionCwdNorm === wtNorm);
                  const isHeroSelectedWt = !inChatSession && activeWtNorm === wtNorm;
                  const isMergeOpen = mergeOpenPath === wt.path;
                  const isMergeDirty = mergeDirtyState?.path === wt.path;
                  const isDeleteDirty = dirtyDeleteState?.path === wt.path;
                  const errMsg = rowError?.path === wt.path ? rowError.message : null;

                  return (
                    <div
                      key={wt.path}
                      style={{
                        borderBottom: '0.5px solid var(--border-l1)',
                        paddingBottom: isMergeOpen || isDeleteDirty || errMsg ? 8 : 0,
                      }}
                    >
                      <div className={styles.row} style={{ borderBottom: 'none', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ flex: '1 1 140px', minWidth: 0, maxWidth: '100%' }}>
                          <div
                            className={`${styles.label} mono`}
                            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            title={wt.branch}
                          >
                            {wt.branch}
                          </div>
                          <div className={`${styles.desc} mono`} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {wt.path}
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', flex: '0 1 auto', maxWidth: '100%' }}>
                          {isCurrentWt && (
                            <span style={{ fontSize: 11.5, color: 'var(--accent)', fontWeight: 500, padding: '0 4px' }}>
                              Current session
                            </span>
                          )}
                          {isHeroSelectedWt && (
                            <span style={{ fontSize: 11.5, color: 'var(--accent)', fontWeight: 500, padding: '0 4px' }}>
                              Selected
                            </span>
                          )}
                          {inChatSession ? (
                            <>
                              <button
                                type="button"
                                className="dsh-chip"
                                style={{ height: 22, fontSize: 11 }}
                                disabled={busy}
                                onClick={() => {
                                  void onStartSessionInDir(activeWorkspace, wt.path);
                                  onClose();
                                }}
                              >
                                New session
                              </button>
                              {canForkFromSession && activeSessionCwdNorm !== wtNorm && (
                                <button
                                  type="button"
                                  className="dsh-chip"
                                  style={{ height: 22, fontSize: 11, color: 'var(--accent)' }}
                                  disabled={busy}
                                  onClick={() => {
                                    onForkToWorktree?.(wt.path);
                                    onClose();
                                  }}
                                >
                                  <GitForkIcon size={11} />
                                  <span>Fork…</span>
                                </button>
                              )}
                            </>
                          ) : (
                            !isHeroSelectedWt && (
                              <button
                                type="button"
                                className="dsh-chip"
                                style={{ height: 22, fontSize: 11, color: 'var(--accent)' }}
                                disabled={busy}
                                onClick={() => {
                                  onSelectHeroTarget(wt.path);
                                  onClose();
                                }}
                              >
                                Select
                              </button>
                            )
                          )}
                          <button
                            type="button"
                            className="dsh-chip"
                            data-on={String(isMergeOpen)}
                            style={{ height: 22, fontSize: 11, color: 'var(--accent)' }}
                            disabled={busy}
                            title={`Merge ${wt.branch} into main branch`}
                            onClick={() => {
                              setDirtyDeleteState(null);
                              setRowError(null);
                              setMergeDirtyState(null);
                              setMergeDeleteBranch(false);
                              setMergeOpenPath((cur) => (cur === wt.path ? null : wt.path));
                            }}
                          >
                            <MergeIcon size={11} />
                            <span>Merge…</span>
                          </button>
                          <button
                            type="button"
                            className="dsh-chip"
                            style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                            disabled={busy}
                            title={CONFIRM_BYPASS_HINT}
                            onClick={(e) => void handleRemoveWT(wt.path, shiftBypassesConfirm(e))}
                          >
                            Delete
                          </button>
                        </div>
                      </div>

                      {isMergeOpen && (
                        <div
                          style={{
                            marginTop: 2,
                            padding: '8px 10px',
                            borderRadius: 9,
                            background: 'var(--bg-layer-2)',
                            border: '0.5px solid var(--border-l2)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                          }}
                        >
                          {isMergeDirty ? (
                            <>
                              <div style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                                {typeof mergeDirtyState.dirtyCount === 'number'
                                  ? `${mergeDirtyState.dirtyCount} uncommitted change(s) — Force merge & delete?`
                                  : 'Uncommitted changes — Force merge & delete?'}
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--ink-secondary)', cursor: 'pointer' }}>
                                  <input
                                    type="checkbox"
                                    checked={mergeDeleteBranch}
                                    disabled={busy}
                                    onChange={(e) => setMergeDeleteBranch(e.target.checked)}
                                  />
                                  <span>Delete local branch</span>
                                </label>
                                <div style={{ display: 'flex', gap: 6 }}>
                                  <button
                                    type="button"
                                    className="dsh-chip"
                                    style={{ height: 22, fontSize: 11 }}
                                    disabled={busy}
                                    onClick={() => {
                                      setMergeDirtyState(null);
                                      setMergeOpenPath(null);
                                    }}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="dsh-primary-btn"
                                    style={{ height: 22, fontSize: 11, background: 'var(--red)' }}
                                    disabled={busy}
                                    onClick={() => void handleMergeAndDelete(wt.path, true)}
                                  >
                                    Force merge &amp; delete
                                  </button>
                                </div>
                              </div>
                            </>
                          ) : (
                            <>
                              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--ink-secondary)', cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  checked={mergeDeleteBranch}
                                  disabled={busy}
                                  onChange={(e) => setMergeDeleteBranch(e.target.checked)}
                                />
                                <span>Delete local branch</span>
                              </label>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  className="dsh-chip"
                                  style={{ height: 22, fontSize: 11 }}
                                  disabled={busy}
                                  onClick={() => setMergeOpenPath(null)}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="dsh-chip"
                                  style={{ height: 22, fontSize: 11, color: 'var(--accent)' }}
                                  disabled={busy}
                                  onClick={() => void handleMergeKeep(wt.path)}
                                >
                                  Merge (keep)
                                </button>
                                <button
                                  type="button"
                                  className="dsh-primary-btn"
                                  style={{ height: 22, fontSize: 11 }}
                                  disabled={busy}
                                  title={CONFIRM_BYPASS_HINT}
                                  onClick={(e) =>
                                    void handleMergeAndDelete(wt.path, shiftBypassesConfirm(e))
                                  }
                                >
                                  Merge &amp; delete
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      )}

                      {isDeleteDirty && (
                        <div
                          style={{
                            marginTop: 2,
                            padding: '8px 10px',
                            borderRadius: 9,
                            background: 'var(--diff-del-bg)',
                            border: '0.5px solid var(--red)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <span style={{ fontSize: 11.5, color: 'var(--red)' }}>
                            {typeof dirtyDeleteState.dirtyCount === 'number'
                              ? `${dirtyDeleteState.dirtyCount} uncommitted change(s) — Force delete?`
                              : 'Uncommitted changes — Force delete?'}
                          </span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="dsh-chip"
                              style={{ height: 22, fontSize: 11 }}
                              disabled={busy}
                              onClick={() => setDirtyDeleteState(null)}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="dsh-primary-btn"
                              style={{ height: 22, fontSize: 11, background: 'var(--red)' }}
                              disabled={busy}
                              onClick={() => void handleRemoveWT(wt.path, true)}
                            >
                              Force delete
                            </button>
                          </div>
                        </div>
                      )}

                      {errMsg && (
                        <div style={{ marginTop: 4, fontSize: 11.5, color: 'var(--red)' }} role="alert">
                          {errMsg}
                        </div>
                      )}
                    </div>
                  );
                })}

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
                    Create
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
