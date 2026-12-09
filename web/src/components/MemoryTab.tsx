import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import type { MemoryRecord, MemorySettings, MemorySnapshot } from '../lib/types';
import styles from './MemoryTab.module.css';

interface MemoryTabProps {
  workspaceId: string | null;
  onSendCommand: (cmd: string) => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
  onCountsChange?: (attentionCount: number) => void;
}

type ScopeView = 'project' | 'system';
type SubTab = 'proposals' | 'due' | 'verified' | 'blocked' | 'audit';
type IngestMode = 'prompt' | 'document';

function kindBadgeClass(kind: MemoryRecord['kind']): string {
  switch (kind) {
    case 'decision':
      return `${styles.badge} ${styles.badgeDecision}`;
    case 'fact':
      return `${styles.badge} ${styles.badgeFact}`;
    case 'lesson':
      return `${styles.badge} ${styles.badgeLesson}`;
    case 'dead_end':
      return `${styles.badge} ${styles.badgeDeadEnd}`;
  }
}

export const MemoryTab: React.FC<MemoryTabProps> = ({
  workspaceId,
  onSendCommand,
  onToast,
  onCountsChange,
}) => {
  const [snap, setSnap] = useState<MemorySnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<ScopeView>('project');
  const [subTab, setSubTab] = useState<SubTab>('proposals');
  const [ingestOpen, setIngestOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [ingestMode, setIngestMode] = useState<IngestMode>('prompt');
  const [promptText, setPromptText] = useState('');
  const [docPath, setDocPath] = useState('');
  const [docContent, setDocContent] = useState('');
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');

  const applySnapshot = useCallback(
    (next: MemorySnapshot) => {
      setSnap(next);
      onCountsChange?.(next.enabled ? next.pending_count + next.due_count : 0);
    },
    [onCountsChange],
  );

  const load = useCallback(async () => {
    if (!workspaceId) {
      setSnap(null);
      onCountsChange?.(0);
      return;
    }
    setLoading(true);
    try {
      const next = await api.workspaceMemory(workspaceId);
      applySnapshot(next);
    } catch (err) {
      onToast(`Memory load failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, applySnapshot, onCountsChange, onToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const updateSettings = async (patch: Partial<MemorySettings>) => {
    setBusy(true);
    try {
      await api.patchMemorySettings(patch);
      await load();
    } catch (err) {
      onToast(`Settings update failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (fn: () => Promise<MemorySnapshot>, successMsg: string) => {
    setBusy(true);
    try {
      const next = await fn();
      applySnapshot(next);
      onToast(successMsg, 'info');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleIngestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceId) return;
    setBusy(true);
    try {
      const payload =
        ingestMode === 'prompt'
          ? { mode: 'prompt' as const, target: scope, prompt: promptText }
          : { mode: 'document' as const, target: scope, filePath: docPath, content: docContent };
      const res = await api.ingestMemory(workspaceId, payload);
      onSendCommand(res.prompt);
      setPromptText('');
      setDocContent('');
      setIngestOpen(false);
      onToast(
        `Sent ${ingestMode === 'prompt' ? 'memory prompt' : 'document ingest'} (${scope}) to agent — proposals will appear here asynchronously.`,
        'info',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const scopeData = useMemo(() => {
    const empty = {
      candidates: [] as MemoryRecord[],
      due: [] as MemoryRecord[],
      verified: [] as MemoryRecord[],
      blocked: [] as NonNullable<MemorySnapshot['tombstones']>,
      audit: [] as NonNullable<MemorySnapshot['audit']>,
      projAttention: 0,
      sysAttention: 0,
    };
    if (!snap) return empty;
    const match = (s: 'project' | 'system') => s === scope;
    return {
      candidates: snap.candidates.filter((c) => match(c.scope_label)),
      due: snap.due_for_review.filter((d) => match(d.scope_label)),
      verified: snap.verified.filter((v) => match(v.scope_label)),
      blocked: snap.tombstones.filter((t) => match(t.scope_label)),
      audit: snap.audit.filter((a) => match(a.scope_label)),
      projAttention:
        snap.candidates.filter((c) => c.scope_label === 'project').length +
        snap.due_for_review.filter((d) => d.scope_label === 'project').length,
      sysAttention:
        snap.candidates.filter((c) => c.scope_label === 'system').length +
        snap.due_for_review.filter((d) => d.scope_label === 'system').length,
    };
  }, [snap, scope]);

  if (!workspaceId) {
    return <div className={styles.empty}>Select a workspace to inspect persistent memory.</div>;
  }

  const enabled = snap?.enabled ?? false;
  const settings = snap?.settings;
  const scopeName = scope === 'system' ? 'System-wide' : 'Project';

  return (
    <div className={styles.root}>
      {/* Top header: opt-in toggle + actions + 2-way Project | System-wide switcher */}
      <div className={styles.header}>
        <div className={styles.headerRow}>
          <div className={styles.toggleWrap}>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label="Toggle persistent memory"
              className={styles.toggle}
              data-on={String(enabled)}
              disabled={busy}
              onClick={() => void updateSettings({ enabled: !enabled })}
            >
              <span className={styles.toggleKnob} />
            </button>
            <div className={styles.titleCol}>
              <div className={styles.title}>Persistent Memory</div>
              <div className={styles.subtitle}>{snap?.scope_key || 'opt-in'}</div>
            </div>
          </div>
          <div className={styles.headerActions}>
            {enabled && (
              <>
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => {
                    setConfigOpen((v) => !v);
                    setIngestOpen(false);
                  }}
                >
                  Config
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={() => {
                    setIngestOpen((v) => !v);
                    setConfigOpen(false);
                  }}
                >
                  + Add / Ingest
                </button>
              </>
            )}
          </div>
        </div>

        {enabled && (
          <div className={styles.scopeSwitch}>
            <button
              type="button"
              className={styles.scopeBtn}
              data-active={String(scope === 'project')}
              onClick={() => {
                setScope('project');
                setRejectingId(null);
                setEditingId(null);
              }}
            >
              <span>Project</span>
              {scopeData.projAttention > 0 && <span>({scopeData.projAttention})</span>}
            </button>
            <button
              type="button"
              className={styles.scopeBtn}
              data-active={String(scope === 'system')}
              onClick={() => {
                setScope('system');
                setRejectingId(null);
                setEditingId(null);
              }}
            >
              <span>System-wide</span>
              {scopeData.sysAttention > 0 && <span>({scopeData.sysAttention})</span>}
            </button>
          </div>
        )}
      </div>

      {/* Disabled opt-in state */}
      {!enabled ? (
        <div className={styles.empty}>
          <div style={{ fontWeight: 600, color: 'var(--ink-primary)', marginBottom: 6 }}>
            Persistent Memory is off (Opt-In)
          </div>
          <div style={{ marginBottom: 12 }}>
            When disabled, no memory tools are active, no auto-recall runs, and no database is created.
          </div>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy}
            onClick={() => void updateSettings({ enabled: true })}
          >
            Enable Persistent Memory
          </button>
        </div>
      ) : (
        <>
          {/* Inline Config Drawer */}
          {configOpen && settings && (
            <div className={styles.drawer}>
              <div className={styles.drawerHeader}>
                <span className={styles.title}>Memory Settings (memory.json)</span>
                <button type="button" className={styles.btn} onClick={() => setConfigOpen(false)}>
                  Close
                </button>
              </div>
              <div className={styles.configGrid}>
                <span>Auto-recall on turn start</span>
                <input
                  type="checkbox"
                  checked={settings.autoRecall}
                  onChange={(e) => void updateSettings({ autoRecall: e.target.checked })}
                />
                <span>Include system-wide facts in recall</span>
                <input
                  type="checkbox"
                  checked={settings.includeSystemInRecall}
                  onChange={(e) => void updateSettings({ includeSystemInRecall: e.target.checked })}
                />
                <span>Check evidence file hashes (staleness)</span>
                <input
                  type="checkbox"
                  checked={settings.checkFileStaleness}
                  onChange={(e) => void updateSettings({ checkFileStaleness: e.target.checked })}
                />
                <span>Auto-recall max hits (@k)</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  className={styles.numInput}
                  defaultValue={settings.autoRecallLimit}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (n > 0 && n !== settings.autoRecallLimit) {
                      void updateSettings({ autoRecallLimit: n });
                    }
                  }}
                />
                <span>Auto-recall max chars</span>
                <input
                  type="number"
                  min={200}
                  max={12000}
                  step={200}
                  className={styles.numInput}
                  defaultValue={settings.autoRecallMaxChars}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (n >= 200 && n !== settings.autoRecallMaxChars) {
                      void updateSettings({ autoRecallMaxChars: n });
                    }
                  }}
                />
                <span>Periodic review interval (days, 0 = off)</span>
                <input
                  type="number"
                  min={0}
                  max={365}
                  className={styles.numInput}
                  defaultValue={settings.reviewIntervalDays}
                  onBlur={(e) => {
                    const n = Number(e.target.value);
                    if (n >= 0 && n !== settings.reviewIntervalDays) {
                      void updateSettings({ reviewIntervalDays: n });
                    }
                  }}
                />
              </div>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={busy}
                  onClick={() =>
                    void runAction(() => api.rebuildMemory(workspaceId), 'Rebuilt FTS5 memory index.')
                  }
                >
                  Rebuild Index
                </button>
              </div>
            </div>
          )}

          {/* Agent-assisted Prompt / Document Ingestion Drawer (auto-inherits active scope) */}
          {ingestOpen && (
            <form className={styles.drawer} onSubmit={(e) => void handleIngestSubmit(e)}>
              <div className={styles.drawerHeader}>
                <div className={styles.modeRow}>
                  <button
                    type="button"
                    className={styles.modeBtn}
                    data-active={String(ingestMode === 'prompt')}
                    onClick={() => setIngestMode('prompt')}
                  >
                    Prompt
                  </button>
                  <button
                    type="button"
                    className={styles.modeBtn}
                    data-active={String(ingestMode === 'document')}
                    onClick={() => setIngestMode('document')}
                  >
                    Document Ingest
                  </button>
                </div>
                <button type="button" className={styles.btn} onClick={() => setIngestOpen(false)}>
                  Close
                </button>
              </div>

              {ingestMode === 'prompt' ? (
                <textarea
                  className={styles.textarea}
                  placeholder={`Describe durable ${scopeName.toLowerCase()} facts to remember — the agent will queue structured proposals asynchronously...`}
                  value={promptText}
                  onChange={(e) => setPromptText(e.target.value)}
                  required
                />
              ) : (
                <>
                  <input
                    className={`${styles.input} ${styles.monoInput}`}
                    placeholder="Workspace file path (e.g. AGENTS.md, docs/infra.md)"
                    value={docPath}
                    onChange={(e) => setDocPath(e.target.value)}
                  />
                  <textarea
                    className={`${styles.textarea} ${styles.monoInput}`}
                    placeholder="Or paste markdown/text directly (leave empty to read file path above)"
                    value={docContent}
                    onChange={(e) => setDocContent(e.target.value)}
                  />
                </>
              )}

              <div className={styles.headerRow}>
                <span className={styles.metaText}>Target: {scopeName} (active tab)</span>
                <button
                  type="submit"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy}
                >
                  {ingestMode === 'prompt' ? 'Queue Proposals' : 'Ingest Document'}
                </button>
              </div>
            </form>
          )}

          {/* Sub-tabs */}
          <div className={styles.subTabs}>
            <button
              type="button"
              className={styles.subTab}
              data-active={String(subTab === 'proposals')}
              onClick={() => setSubTab('proposals')}
            >
              Proposals ({scopeData.candidates.length})
            </button>
            <button
              type="button"
              className={styles.subTab}
              data-active={String(subTab === 'due')}
              onClick={() => setSubTab('due')}
            >
              Due ({scopeData.due.length})
            </button>
            <button
              type="button"
              className={styles.subTab}
              data-active={String(subTab === 'verified')}
              onClick={() => setSubTab('verified')}
            >
              Verified ({scopeData.verified.length})
            </button>
            <button
              type="button"
              className={styles.subTab}
              data-active={String(subTab === 'blocked')}
              onClick={() => setSubTab('blocked')}
            >
              Blocked ({scopeData.blocked.length})
            </button>
            <button
              type="button"
              className={styles.subTab}
              data-active={String(subTab === 'audit')}
              onClick={() => setSubTab('audit')}
            >
              Audit
            </button>
          </div>

          {/* Body */}
          <div className={styles.body}>
            {loading && !snap && <div className={styles.empty}>Loading memory…</div>}

            {subTab === 'proposals' &&
              (scopeData.candidates.length === 0 ? (
                <div className={styles.empty}>
                  No pending {scopeName.toLowerCase()} proposals. Agent proposals arrive here
                  asynchronously without blocking your session.
                </div>
              ) : (
                scopeData.candidates.map((c) => (
                  <div key={c.id} className={styles.card}>
                    <div className={styles.cardTop}>
                      <div className={styles.cardBadges}>
                        <span className={kindBadgeClass(c.kind)}>{c.kind}</span>
                        <span className={styles.subject}>
                          {c.subject} · {c.predicate}
                        </span>
                      </div>
                      <span className={styles.metaText}>{c.id}</span>
                    </div>
                    <p className={styles.valueText}>{c.value}</p>
                    {c.conflict_ids && c.conflict_ids.length > 0 && (
                      <div className={styles.metaText} style={{ color: 'var(--amber)' }}>
                        Conflicts with {c.conflict_ids.join(', ')} — approving will supersede it
                      </div>
                    )}
                    {c.evidence && c.evidence.length > 0 && (
                      <details className={styles.evidenceDetails}>
                        <summary style={{ cursor: 'pointer' }}>
                          Evidence ({c.evidence.length})
                        </summary>
                        {c.evidence.map((ev) => (
                          <div key={ev.id} className={styles.evidenceBox}>
                            {ev.body}
                          </div>
                        ))}
                      </details>
                    )}
                    {rejectingId === c.id ? (
                      <>
                        <input
                          className={styles.input}
                          placeholder="Reason for rejecting / tombstone (optional)"
                          value={rejectReason}
                          onChange={(e) => setRejectReason(e.target.value)}
                        />
                        <div className={styles.actions}>
                          <button
                            type="button"
                            className={styles.btn}
                            onClick={() => {
                              setRejectingId(null);
                              setRejectReason('');
                            }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnDangerSolid}`}
                            disabled={busy}
                            onClick={() => {
                              const reason = rejectReason;
                              setRejectingId(null);
                              setRejectReason('');
                              void runAction(
                                () => api.rejectMemory(workspaceId, c.id, reason),
                                'Rejected proposal and recorded tombstone.',
                              );
                            }}
                          >
                            Reject + Block
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className={styles.actions}>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnDanger}`}
                          onClick={() => {
                            setRejectingId(c.id);
                            setRejectReason('');
                          }}
                        >
                          Reject
                        </button>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnPrimary}`}
                          disabled={busy}
                          onClick={() =>
                            void runAction(
                              () => api.approveMemory(workspaceId, c.id, c.conflict_ids?.[0] || ''),
                              c.conflict_ids?.length
                                ? `Approved ${c.id} and superseded ${c.conflict_ids[0]}.`
                                : `Approved ${c.id}.`,
                            )
                          }
                        >
                          {c.conflict_ids?.length ? 'Approve & Supersede' : 'Approve'}
                        </button>
                      </div>
                    )}
                  </div>
                ))
              ))}

            {subTab === 'due' &&
              (scopeData.due.length === 0 ? (
                <div className={styles.empty}>
                  All verified {scopeName.toLowerCase()} facts are up to date.
                </div>
              ) : (
                scopeData.due.map((m) => (
                  <div key={m.id} className={`${styles.card} ${styles.cardDue}`}>
                    <div className={styles.cardTop}>
                      <div className={styles.cardBadges}>
                        <span className={kindBadgeClass(m.kind)}>{m.kind}</span>
                        <span className={styles.subject}>
                          {m.subject} · {m.predicate}
                        </span>
                      </div>
                      <span className={styles.metaText} style={{ color: 'var(--amber)' }}>
                        {m.stale_reason ? 'stale' : 'review due'}
                      </span>
                    </div>
                    {editingId === m.id ? (
                      <>
                        <textarea
                          className={styles.textarea}
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                        />
                        <div className={styles.actions}>
                          <button
                            type="button"
                            className={styles.btn}
                            onClick={() => setEditingId(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={busy}
                            onClick={() => {
                              const val = editValue;
                              setEditingId(null);
                              void runAction(
                                () => api.editMemory(workspaceId, m.id, val, 'updated during review'),
                                `Updated and confirmed ${m.id}.`,
                              );
                            }}
                          >
                            Save &amp; Confirm
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className={styles.valueText}>{m.value}</p>
                        <div className={styles.metaText}>
                          Last reviewed: {m.last_reviewed_at?.slice(0, 10) || m.recorded_at.slice(0, 10)}
                        </div>
                        <div className={styles.actions}>
                          <button
                            type="button"
                            className={styles.btn}
                            onClick={() => {
                              setEditingId(m.id);
                              setEditValue(m.value);
                            }}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnDanger}`}
                            disabled={busy}
                            onClick={() =>
                              void runAction(
                                () => api.retractMemory(workspaceId, m.id, 'retracted during review'),
                                `Retracted ${m.id} and recorded tombstone.`,
                              )
                            }
                          >
                            Retract
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnSuccess}`}
                            disabled={busy}
                            onClick={() =>
                              void runAction(
                                () => api.confirmMemory(workspaceId, m.id),
                                `Confirmed ${m.id} still valid.`,
                              )
                            }
                          >
                            Still valid
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ))
              ))}

            {subTab === 'verified' &&
              (scopeData.verified.length === 0 ? (
                <div className={styles.empty}>
                  No verified {scopeName.toLowerCase()} facts yet.
                </div>
              ) : (
                scopeData.verified.map((m) => (
                  <div key={m.id} className={styles.card}>
                    <div className={styles.cardTop}>
                      <div className={styles.cardBadges}>
                        <span className={kindBadgeClass(m.kind)}>{m.kind}</span>
                        <span className={styles.subject}>
                          {m.subject} · {m.predicate}
                        </span>
                      </div>
                      <span className={styles.metaText}>{m.recorded_at.slice(0, 10)}</span>
                    </div>
                    {editingId === m.id ? (
                      <>
                        <textarea
                          className={styles.textarea}
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                        />
                        <div className={styles.actions}>
                          <button
                            type="button"
                            className={styles.btn}
                            onClick={() => setEditingId(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={busy}
                            onClick={() => {
                              const val = editValue;
                              setEditingId(null);
                              void runAction(
                                () => api.editMemory(workspaceId, m.id, val, 'edited in desktop'),
                                `Updated ${m.id}.`,
                              );
                            }}
                          >
                            Save
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className={styles.valueText}>{m.value}</p>
                        <div className={styles.headerRow}>
                          <span className={styles.metaText}>{m.id}</span>
                          <div className={styles.actions}>
                            <button
                              type="button"
                              className={styles.btn}
                              onClick={() => {
                                setEditingId(m.id);
                                setEditValue(m.value);
                              }}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className={styles.btn}
                              disabled={busy}
                              onClick={() =>
                                void runAction(
                                  () => api.retractMemory(workspaceId, m.id, 'retracted in desktop'),
                                  `Retracted ${m.id} and recorded tombstone.`,
                                )
                              }
                            >
                              Retract
                            </button>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnDanger}`}
                              disabled={busy}
                              onClick={() =>
                                void runAction(
                                  () => api.deleteMemory(workspaceId, m.id, 'deleted in desktop'),
                                  `Deleted ${m.id}.`,
                                )
                              }
                            >
                              Forget
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                ))
              ))}

            {subTab === 'blocked' &&
              (scopeData.blocked.length === 0 ? (
                <div className={styles.empty}>
                  No blocked values (tombstones) in {scopeName.toLowerCase()}.
                </div>
              ) : (
                scopeData.blocked.map((t) => (
                  <div key={t.id} className={styles.card}>
                    <div className={styles.cardTop}>
                      <span className={styles.subject} style={{ color: 'var(--red)', fontFamily: 'var(--font-mono)' }}>
                        {t.canonical_key}
                      </span>
                      <span className={styles.metaText}>{t.rejected_at.slice(0, 10)}</span>
                    </div>
                    <div className={styles.metaText} style={{ color: 'var(--ink-primary)' }}>
                      blocked: &quot;{t.normalized_value}&quot;
                    </div>
                    {t.reason && <div className={styles.metaText}>Reason: {t.reason}</div>}
                    <div className={styles.actions}>
                      <button
                        type="button"
                        className={styles.btn}
                        disabled={busy}
                        onClick={() =>
                          void runAction(
                            () => api.unblockMemory(workspaceId, t.id, 'unblocked in desktop'),
                            `Unblocked ${t.canonical_key}.`,
                          )
                        }
                      >
                        Unblock
                      </button>
                    </div>
                  </div>
                ))
              ))}

            {subTab === 'audit' &&
              (scopeData.audit.length === 0 ? (
                <div className={styles.empty}>No mutation audit entries yet.</div>
              ) : (
                scopeData.audit.map((a) => (
                  <div key={`${a.scope_label}-${a.seq}`} className={styles.auditRow}>
                    <span>
                      #{a.seq} [{a.actor}] <strong>{a.action}</strong> {a.target_id}
                      {a.reason ? ` — ${a.reason}` : ''}
                    </span>
                    <span className={styles.metaText}>{a.ts.slice(11, 19)}</span>
                  </div>
                ))
              ))}
          </div>
        </>
      )}
    </div>
  );
};
