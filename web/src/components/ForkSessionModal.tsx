import React, { useMemo, useState } from 'react';
import { normPath } from '../lib/api';
import type { SessionDetail, SessionSummary, Workspace, WorktreeLink } from '../lib/types';
import { CloseIcon, GitForkIcon } from './Icons';
import styles from './SettingsModal.module.css';

export interface ForkSessionModalProps {
  sourceSession: SessionSummary | SessionDetail;
  workspace: Workspace;
  worktrees: WorktreeLink[];
  defaultTargetCwd?: string;
  hasUncommittedChanges: boolean;
  onBusyChange?: (busy: boolean) => void;
  onClose: () => void;
  onFork: (payload: {
    cwd?: string;
    createWorktree?: { workspaceId: string; branch: string; baseBranch?: string };
    uncommittedMode?: 'clean' | 'copy';
  }) => Promise<void>;
}

interface ExistingTargetOption {
  path: string;
  label: string;
}

export const ForkSessionModal: React.FC<ForkSessionModalProps> = ({
  sourceSession,
  workspace,
  worktrees,
  defaultTargetCwd,
  hasUncommittedChanges,
  onBusyChange,
  onClose,
  onFork,
}) => {
  const existingTargets = useMemo<ExistingTargetOption[]>(() => {
    const sourceNorm = normPath(sourceSession.cwd);
    const options: ExistingTargetOption[] = [];

    if (normPath(workspace.path) !== sourceNorm) {
      options.push({
        path: workspace.path,
        label: `Main repo (${workspace.path})`,
      });
    }

    for (const wt of worktrees) {
      if (wt.workspaceId !== workspace.id) continue;
      if (normPath(wt.path) === sourceNorm) continue;
      options.push({
        path: wt.path,
        label: `${wt.branch} (${wt.path})`,
      });
    }
    return options;
  }, [sourceSession.cwd, workspace.id, workspace.path, worktrees]);

  const initialExistingMatch = useMemo(() => {
    if (!defaultTargetCwd) return undefined;
    const defNorm = normPath(defaultTargetCwd);
    return existingTargets.find((t) => normPath(t.path) === defNorm)?.path;
  }, [defaultTargetCwd, existingTargets]);

  const [targetMode, setTargetMode] = useState<'new' | 'existing'>(
    initialExistingMatch ? 'existing' : 'new',
  );
  const [branch, setBranch] = useState('');
  const [selectedCwd, setSelectedCwd] = useState<string>(
    initialExistingMatch ?? existingTargets[0]?.path ?? '',
  );
  const [uncommittedMode, setUncommittedMode] = useState<'clean' | 'copy'>('clean');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isCwdMissing = Boolean(
    sourceSession.cwdMissing || sourceSession.readOnlyReason === 'cwd_missing',
  );
  const showUncommittedOptions =
    targetMode === 'new' && !isCwdMissing && hasUncommittedChanges;

  const canSubmit =
    !busy && (targetMode === 'new' || (targetMode === 'existing' && Boolean(selectedCwd)));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    try {
      if (targetMode === 'new') {
        await onFork({
          createWorktree: {
            workspaceId: workspace.id,
            branch: branch.trim(),
          },
          uncommittedMode: showUncommittedOptions ? uncommittedMode : 'clean',
        });
      } else {
        await onFork({
          cwd: selectedCwd,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fork session');
    } finally {
      onBusyChange?.(false);
      setBusy(false);
    }
  };

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className={styles.glassModal} role="dialog" aria-modal="true" aria-label="Fork session">
        <div className={styles.glassHead}>
          <span className={styles.heading} style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <GitForkIcon size={14} />
            <span>Fork session</span>
          </span>
          <button type="button" className="dsh-icon-btn" aria-label="Close" disabled={busy} onClick={onClose}>
            <CloseIcon />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className={`${styles.glassBody} dsh-scroll`}>
          <div>
            <div className={styles.groupTitle}>Source</div>
            <div className={styles.cardPad}>
              <div className={styles.label}>
                {sourceSession.name || sourceSession.id}
              </div>
              <div className={`${styles.desc} mono`} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {sourceSession.cwd}
              </div>
              {isCwdMissing && (
                <div className={styles.desc} style={{ color: 'var(--amber)', marginTop: 6 }}>
                  Original directory no longer exists — forking transcript cleanly into target.
                </div>
              )}
            </div>
          </div>

          <div>
            <div className={styles.groupTitle}>Target</div>
            <div className={styles.cardPad} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className={styles.scopeSwitch} role="tablist" aria-label="Fork target mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={targetMode === 'new'}
                  data-active={String(targetMode === 'new')}
                  className={styles.scopeBtn}
                  style={{ flex: 1 }}
                  disabled={busy}
                  onClick={() => setTargetMode('new')}
                >
                  New worktree
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={targetMode === 'existing'}
                  data-active={String(targetMode === 'existing')}
                  className={styles.scopeBtn}
                  style={{ flex: 1 }}
                  disabled={busy || existingTargets.length === 0}
                  title={
                    existingTargets.length === 0
                      ? 'No other worktrees or main repo available'
                      : undefined
                  }
                  onClick={() => {
                    setTargetMode('existing');
                    if (!selectedCwd && existingTargets[0]) {
                      setSelectedCwd(existingTargets[0].path);
                    }
                  }}
                >
                  Existing worktree / Main repo
                </button>
              </div>

              {targetMode === 'new' ? (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>Branch name (optional)</span>
                  <input
                    type="text"
                    className="dsh-input mono"
                    placeholder="wt/feature-name"
                    value={branch}
                    disabled={busy}
                    onChange={(e) => setBranch(e.target.value)}
                  />
                </label>
              ) : (
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>Target directory</span>
                  <select
                    className="dsh-select mono"
                    value={selectedCwd}
                    disabled={busy || existingTargets.length === 0}
                    onChange={(e) => setSelectedCwd(e.target.value)}
                  >
                    {existingTargets.map((opt) => (
                      <option key={opt.path} value={opt.path}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </div>

          {showUncommittedOptions && (
            <div>
              <div className={styles.groupTitle}>Uncommitted changes</div>
              <div className={styles.card}>
                <label className={styles.row} style={{ cursor: 'pointer', justifyContent: 'flex-start', gap: 10 }}>
                  <input
                    type="radio"
                    name="uncommittedMode"
                    value="clean"
                    checked={uncommittedMode === 'clean'}
                    disabled={busy}
                    onChange={() => setUncommittedMode('clean')}
                  />
                  <div>
                    <div className={styles.label}>Clean HEAD</div>
                    <div className={styles.desc}>Start the new worktree at HEAD without local edits</div>
                  </div>
                </label>
                <label className={styles.row} style={{ cursor: 'pointer', justifyContent: 'flex-start', gap: 10 }}>
                  <input
                    type="radio"
                    name="uncommittedMode"
                    value="copy"
                    checked={uncommittedMode === 'copy'}
                    disabled={busy}
                    onChange={() => setUncommittedMode('copy')}
                  />
                  <div>
                    <div className={styles.label}>Copy uncommitted changes</div>
                    <div className={styles.desc}>Source checkout is left untouched</div>
                  </div>
                </label>
              </div>
            </div>
          )}

          {error && (
            <div
              role="alert"
              style={{
                fontSize: 12,
                lineHeight: '17px',
                color: 'var(--red)',
                padding: '6px 10px',
                borderRadius: 8,
                background: 'var(--diff-del-bg)',
                border: '0.5px solid var(--red)',
              }}
            >
              {error}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 2 }}>
            <button type="button" className="dsh-chip" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="dsh-primary-btn" disabled={!canSubmit}>
              {busy ? 'Forking…' : 'Fork session'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
