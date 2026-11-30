import React, { Suspense, lazy, memo, useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { escapeHtml, highlightLineByPath } from '../lib/highlight';
import { renderMarkdown } from '../lib/markdown';
import { handleRenderedMarkdownClick } from '../lib/markdownActions';
import type {
  ChecksSnapshot,
  DiffFile,
  FileNode,
  HubMessage,
  JobSnapshot,
  ProjectSearchHit,
  RightTab,
  TranscriptEntry,
  WorkflowSnapshot,
} from '../lib/types';
import { CloseIcon, FileIcon, FolderIcon, MergeIcon, SearchIcon, UndoIcon, UploadIcon } from './Icons';
import styles from './RightPanel.module.css';

const CodeEditor = lazy(() => import('./CodeEditor'));
const TerminalTab = lazy(() => import('./TerminalTab'));

const DEFAULT_PANEL_WIDTH = 440;

interface RightPanelProps {
  sessionId: string | null;
  workspaceId: string | null;
  cwd: string;
  worktreePath?: string;
  isGitRepo: boolean;
  activeTab: RightTab;
  theme: 'dark' | 'light';
  width?: number;
  diffFiles: DiffFile[];
  jobs: JobSnapshot[];
  workflow?: WorkflowSnapshot;
  checksEnabled: boolean;
  checksBusy: boolean;
  checks?: ChecksSnapshot;
  selectedFile: string | null;
  onSelectTab: (tab: RightTab) => void;
  onResizeWidth?: (px: number) => void;
  onClose: () => void;
  onRefreshDiff: () => void;
  onMergeWorktree?: (workspaceId: string, wtPath: string) => Promise<void>;
  onInsertRef: (ref: string) => void;
  onKillJob: (jobId: string) => void;
  onMessageJob: (jobId: string, text: string) => Promise<void>;
  onWorkflowAction: (action: string, payload?: Record<string, unknown>) => void;
  onSendCommand: (cmd: string) => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
}

interface ParsedDiffLine {
  kind: 'hunk' | 'add' | 'del' | 'ctx';
  lineNo?: number;
  text: string;
  html?: string;
}

interface HubTreeRow {
  job: JobSnapshot;
  depth: number;
}

function isTerminalStatus(status: string): boolean {
  return status === 'done' || status === 'failed' || status === 'timed_out' || status === 'killed';
}

function buildHubTree(jobs: JobSnapshot[]): { agents: HubTreeRow[]; bashJobs: JobSnapshot[] } {
  const rawAgents = jobs.filter((j) => j.kind === 'subagent');
  const bashJobs = [...jobs.filter((j) => j.kind !== 'subagent')].reverse();
  const byID = new Set(rawAgents.map((j) => j.id));
  const children = new Map<string, JobSnapshot[]>();
  const roots: JobSnapshot[] = [];
  for (const j of rawAgents) {
    if (j.parentId && byID.has(j.parentId)) {
      const list = children.get(j.parentId) ?? [];
      list.push(j);
      children.set(j.parentId, list);
    } else {
      roots.push(j);
    }
  }
  const agents: HubTreeRow[] = [];
  const walk = (j: JobSnapshot, depth: number) => {
    agents.push({ job: j, depth });
    for (const c of children.get(j.id) ?? []) {
      walk(c, depth + 1);
    }
  };
  for (const r of roots) walk(r, 0);
  return { agents, bashJobs };
}

function parsePatch(patch: string, filePath?: string): ParsedDiffLine[] {
  const out: ParsedDiffLine[] = [];
  let newLine = 0;
  let oldLine = 0;
  const formatLine = (raw: string): string => {
    if (!raw) return '';
    const prefix = escapeHtml(raw.slice(0, 1));
    const rest = raw.slice(1);
    return prefix + highlightLineByPath(filePath, rest);
  };
  for (const raw of patch.split('\n')) {
    if (!raw && out.length > 0) continue;
    if (raw.startsWith('@@')) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) {
        oldLine = parseInt(m[1], 10);
        newLine = parseInt(m[2], 10);
      }
      out.push({ kind: 'hunk', text: raw });
    } else if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('index ')) {
      continue;
    } else if (raw.startsWith('+')) {
      out.push({ kind: 'add', lineNo: newLine, text: raw, html: formatLine(raw) });
      newLine++;
    } else if (raw.startsWith('-')) {
      out.push({ kind: 'del', lineNo: oldLine, text: raw, html: formatLine(raw) });
      oldLine++;
    } else {
      out.push({ kind: 'ctx', lineNo: newLine, text: raw, html: formatLine(raw) });
      oldLine++;
      newLine++;
    }
  }
  return out;
}

export const RightPanel: React.FC<RightPanelProps> = memo(({
  sessionId,
  workspaceId,
  cwd,
  worktreePath,
  isGitRepo,
  activeTab,
  theme,
  width,
  diffFiles,
  jobs,
  workflow,
  checksEnabled,
  checksBusy,
  checks,
  selectedFile,
  onSelectTab,
  onResizeWidth,
  onClose,
  onRefreshDiff,
  onMergeWorktree,
  onInsertRef,
  onKillJob,
  onMessageJob,
  onWorkflowAction,
  onSendCommand,
  onToast,
}) => {
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [activeDiffPath, setActiveDiffPath] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState('');
  const [stagedOnly, setStagedOnly] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [gitBusy, setGitBusy] = useState(false);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);

  // Files & docsearch state
  const [treePath, setTreePath] = useState('');
  const [entries, setEntries] = useState<FileNode[]>([]);
  const [searchQ, setSearchQ] = useState('');
  const [searchHits, setSearchHits] = useState<ProjectSearchHit[] | null>(null);
  const [openFilePath, setOpenFilePath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [saving, setSaving] = useState(false);

  // Hub subagent inspector state
  const [inspectedAgentId, setInspectedAgentId] = useState<string | null>(null);
  const [transcriptEntries, setTranscriptEntries] = useState<TranscriptEntry[]>([]);
  const [hubMessages, setHubMessages] = useState<HubMessage[]>([]);
  const [steerInput, setSteerInput] = useState('');
  const [sendingSteer, setSendingSteer] = useState(false);

  const effectiveWidth =
    dragWidth ?? (width && width >= 320 && width <= 760 ? width : DEFAULT_PANEL_WIDTH);

  const startResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = effectiveWidth;
      let latestW = startW;
      setDragWidth(startW);

      const onMove = (ev: PointerEvent) => {
        const maxW = Math.max(360, Math.min(760, window.innerWidth - 380));
        latestW = Math.round(Math.min(maxW, Math.max(320, startW + (startX - ev.clientX))));
        setDragWidth(latestW);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        setDragWidth(null);
        if (latestW !== startW) {
          onResizeWidth?.(latestW);
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [effectiveWidth, onResizeWidth],
  );

  useEffect(() => {
    setInspectedAgentId(null);
    setTranscriptEntries([]);
    setHubMessages([]);
    setSteerInput('');
  }, [sessionId]);

  useEffect(() => {
    setConfirmDiscardPath(null);
  }, [activeDiffPath, workspaceId]);

  useEffect(() => {
    if (!sessionId || !inspectedAgentId || activeTab !== 'jobs') return;
    let cancelled = false;
    api
      .getSessionJobTranscript(sessionId, inspectedAgentId)
      .then((res) => {
        if (!cancelled) {
          setTranscriptEntries(res.entries ?? []);
          setHubMessages(res.messages ?? []);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionId, inspectedAgentId, activeTab, jobs]);

  useEffect(() => {
    if (selectedFile) {
      if (activeTab === 'diff' && diffFiles.some((f) => f.path === selectedFile)) {
        setActiveDiffPath(selectedFile);
      } else if (activeTab === 'files') {
        void loadFile(selectedFile);
      }
    }
  }, [selectedFile, activeTab]);

  useEffect(() => {
    if (diffFiles.length > 0 && (!activeDiffPath || !diffFiles.some((f) => f.path === activeDiffPath))) {
      setActiveDiffPath(diffFiles[0].path);
    }
    if (diffFiles.length === 0) {
      setActiveDiffPath(null);
    }
  }, [diffFiles, activeDiffPath]);

  useEffect(() => {
    if (!workspaceId || activeTab !== 'files') return;
    let cancelled = false;
    api
      .workspaceTree(workspaceId, treePath, worktreePath)
      .then((res) => {
        if (!cancelled) setEntries(res.entries ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [workspaceId, treePath, worktreePath, activeTab]);

  useEffect(() => {
    if (!workspaceId || activeTab !== 'files') return;
    const q = searchQ.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    const timer = window.setTimeout(() => {
      api
        .workspaceSearch(workspaceId, q, worktreePath)
        .then((res) => setSearchHits(res.hits ?? []))
        .catch(() => setSearchHits([]));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [workspaceId, searchQ, worktreePath, activeTab]);

  const loadFile = async (relPath: string) => {
    if (!workspaceId) return;
    try {
      const res = await api.readFile(workspaceId, relPath, worktreePath);
      setOpenFilePath(res.path);
      setFileContent(res.content);
      setSavedContent(res.content);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Datei konnte nicht geladen werden', 'error');
    }
  };

  const saveFile = async () => {
    if (!workspaceId || !openFilePath || saving) return;
    setSaving(true);
    try {
      await api.writeFile(workspaceId, openFilePath, fileContent, worktreePath);
      setSavedContent(fileContent);
      onRefreshDiff();
      onToast(`${openFilePath} gespeichert`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Speichern fehlgeschlagen', 'error');
    } finally {
      setSaving(false);
    }
  };

  const runStage = async (paths?: string[]) => {
    if (!workspaceId || gitBusy) return;
    setGitBusy(true);
    try {
      await api.gitStage(workspaceId, paths, worktreePath);
      onRefreshDiff();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Stage fehlgeschlagen', 'error');
    } finally {
      setGitBusy(false);
    }
  };

  const runUnstage = async (paths?: string[]) => {
    if (!workspaceId || gitBusy) return;
    setGitBusy(true);
    try {
      await api.gitUnstage(workspaceId, paths, worktreePath);
      onRefreshDiff();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Unstage fehlgeschlagen', 'error');
    } finally {
      setGitBusy(false);
    }
  };

  const runDiscard = async (path: string) => {
    if (!workspaceId || gitBusy) return;
    setGitBusy(true);
    try {
      await api.gitDiscard(workspaceId, [path], worktreePath);
      setConfirmDiscardPath(null);
      onRefreshDiff();
      onToast(`${path} verworfen`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Verwerfen fehlgeschlagen', 'error');
    } finally {
      setGitBusy(false);
    }
  };

  const hasStagedFiles = diffFiles.some((f) => Boolean(f.staged));
  const hasUnstagedFiles = diffFiles.some((f) => Boolean(f.unstaged || f.untracked));
  const effectiveStagedOnly = stagedOnly && hasStagedFiles;

  const runCommit = async () => {
    if (!workspaceId || !commitMsg.trim() || committing || gitBusy) return;
    setCommitting(true);
    try {
      await api.gitCommit(workspaceId, commitMsg.trim(), undefined, worktreePath, effectiveStagedOnly);
      setCommitMsg('');
      setStagedOnly(false);
      onRefreshDiff();
      onToast(effectiveStagedOnly ? 'Gestagete Änderungen committet' : 'Commit erstellt');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Commit fehlgeschlagen', 'error');
    } finally {
      setCommitting(false);
    }
  };

  const runPush = async () => {
    if (!workspaceId || gitBusy) return;
    setGitBusy(true);
    try {
      const res = await api.gitPush(workspaceId, { setUpstream: true }, worktreePath);
      onToast(`Gepusht (${res.remote}/${res.branch})`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Push fehlgeschlagen', 'error');
    } finally {
      setGitBusy(false);
    }
  };

  const runMerge = async () => {
    if (!workspaceId || !worktreePath || !onMergeWorktree || gitBusy) return;
    setGitBusy(true);
    try {
      await onMergeWorktree(workspaceId, worktreePath);
    } finally {
      setGitBusy(false);
    }
  };

  const sendSteer = async (jobId: string) => {
    const text = steerInput.trim();
    if (!text || sendingSteer) return;
    setSendingSteer(true);
    try {
      await onMessageJob(jobId, text);
      setSteerInput('');
      if (sessionId) {
        const res = await api.getSessionJobTranscript(sessionId, jobId);
        setTranscriptEntries(res.entries ?? []);
        setHubMessages(res.messages ?? []);
      }
    } finally {
      setSendingSteer(false);
    }
  };

  const currentDiff = useMemo(
    () => diffFiles.find((f) => f.path === activeDiffPath) ?? null,
    [diffFiles, activeDiffPath],
  );
  const parsedLines = useMemo(
    () => (currentDiff ? parsePatch(currentDiff.patch, currentDiff.path) : []),
    [currentDiff],
  );
  const { agents, bashJobs } = useMemo(() => buildHubTree(jobs), [jobs]);
  const planHtml = useMemo(
    () => (workflow?.plan?.markdown ? renderMarkdown(workflow.plan.markdown) : ''),
    [workflow?.plan?.markdown],
  );

  const diagnostics = checks?.diagnostics ?? [];
  const checkErrors = diagnostics.filter((d) => d.severity === 'error').length;
  const checkWarnings = diagnostics.length - checkErrors;
  const checksEffectiveEnabled = Boolean(checksEnabled || checks?.enabled);
  const checksEffectiveBusy = Boolean(checksBusy || checks?.busy);

  const runningJobs = jobs.filter((j) => j.status === 'running').length;
  const activeWorkflow = Boolean(workflow?.activeMode || workflow?.deepReasoning);
  const dirty = openFilePath !== null && fileContent !== savedContent;
  const diffTabLabel = currentDiff
    ? currentDiff.path.split('/').pop() || 'Diff'
    : `Diff${diffFiles.length ? ` (${diffFiles.length})` : ''}`;

  const toolbarLabel =
    activeTab === 'diff'
      ? currentDiff?.path || (isGitRepo ? 'Keine Änderungen' : 'Kein Git-Repository')
      : activeTab === 'files'
        ? openFilePath || (treePath ? `/${treePath}` : '/')
        : activeTab === 'jobs'
          ? agents.length > 0
            ? `${agents.length} Subagent${agents.length === 1 ? '' : 's'} · ${bashJobs.length} Bash-Jobs`
            : checksEffectiveEnabled
              ? checksEffectiveBusy
                ? 'Compiler-Checks laufen…'
                : checkErrors > 0
                  ? `${checkErrors} Fehler in Checks`
                  : 'Compiler-Checks aktiv'
              : 'Agent & Job Hub'
          : activeTab === 'workflow'
            ? workflow?.activeMode
              ? `Aktiver Modus: /${workflow.activeMode}`
              : workflow?.deepReasoning
                ? 'Deep Reasoning aktiv'
                : 'Workflows (Plan / Goal / Teamwork)'
            : cwd || '~';

  return (
    <aside className={styles.panel} style={{ width: effectiveWidth }}>
      <div
        className={styles.resizeHandle}
        data-dragging={String(dragWidth !== null)}
        title="Breite anpassen (Doppelklick: Standard)"
        onPointerDown={startResize}
        onDoubleClick={() => onResizeWidth?.(DEFAULT_PANEL_WIDTH)}
      />
      {/* 40px dock tab strip (aligned with 40px chat header hairline) */}
      <div className={styles.tabStrip}>
        <div className={styles.tabRow}>
          <button
            type="button"
            className={styles.dockTab}
            data-active={String(activeTab === 'diff')}
            onClick={() => onSelectTab('diff')}
          >
            {diffTabLabel}
          </button>
          <span className={styles.tabSep} />
          <button
            type="button"
            className={styles.dockTab}
            data-active={String(activeTab === 'files')}
            onClick={() => onSelectTab('files')}
          >
            Dateien
          </button>
          <span className={styles.tabSep} />
          <button
            type="button"
            className={styles.dockTab}
            data-active={String(activeTab === 'jobs')}
            onClick={() => onSelectTab('jobs')}
          >
            {runningJobs > 0 && (
              <span
                className="dot-live"
                style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)' }}
              />
            )}
            <span>Hub{jobs.length > 0 ? ` (${jobs.length})` : ''}</span>
          </button>
          <span className={styles.tabSep} />
          <button
            type="button"
            className={styles.dockTab}
            data-active={String(activeTab === 'workflow')}
            onClick={() => onSelectTab('workflow')}
          >
            {activeWorkflow && (
              <span
                style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent)' }}
              />
            )}
            <span>Workflow</span>
          </button>
          <span className={styles.tabSep} />
          <button
            type="button"
            className={styles.dockTab}
            data-active={String(activeTab === 'terminal')}
            onClick={() => onSelectTab('terminal')}
          >
            Terminal
          </button>
        </div>
        <button type="button" className="dsh-icon-btn" title="Panel schließen" onClick={onClose}>
          <CloseIcon size={13} />
        </button>
      </div>

      {/* 34px contextual toolbar */}
      <div className={styles.toolbar}>
        <span className={styles.toolbarPath} title={toolbarLabel}>
          {toolbarLabel}
          {dirty ? ' •' : ''}
        </span>
        <div className={styles.toolbarActions}>
          {activeTab === 'diff' && currentDiff && (
            <button
              type="button"
              className="dsh-chip"
              style={{ height: 22, fontSize: 11.5 }}
              onClick={() => {
                onSelectTab('files');
                void loadFile(currentDiff.path);
              }}
            >
              Edit
            </button>
          )}
          {activeTab === 'diff' && (
            <button
              type="button"
              className="dsh-chip"
              style={{ height: 22, fontSize: 11.5 }}
              onClick={onRefreshDiff}
            >
              Neu laden
            </button>
          )}
          {activeTab === 'files' && openFilePath && (
            <>
              <button
                type="button"
                className="dsh-chip"
                style={{ height: 22, fontSize: 11.5 }}
                onClick={() => setOpenFilePath(null)}
              >
                Baum
              </button>
              <button
                type="button"
                className="dsh-primary-btn"
                style={{ height: 22, fontSize: 11.5, padding: '0 9px' }}
                disabled={!dirty || saving}
                onClick={() => void saveFile()}
              >
                {saving ? '…' : 'Speichern'}
              </button>
            </>
          )}
        </div>
      </div>

      {/* TAB BODY */}
      <div className={styles.body}>
        {activeTab === 'diff' && (
          <>
            {diffFiles.length > 0 && (
              <div className={styles.diffFilePills}>
                {diffFiles.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    className={styles.diffFilePill}
                    data-active={String(f.path === activeDiffPath)}
                    onClick={() => setActiveDiffPath(f.path)}
                    title={f.path}
                  >
                    <span>{f.path.split('/').pop()}</span>
                    {f.staged && (
                      <span
                        className={`${styles.diffStageBadge} ${styles.diffStageBadgeStaged}`}
                        title="Gestaged"
                      >
                        S
                      </span>
                    )}
                    {(f.unstaged || f.untracked) && (
                      <span
                        className={`${styles.diffStageBadge} ${styles.diffStageBadgeUnstaged}`}
                        title={f.untracked ? 'Ungetrackt' : 'Ungestaged'}
                      >
                        {f.untracked ? '?' : 'U'}
                      </span>
                    )}
                    <span style={{ color: 'var(--green)' }}>+{f.added}</span>
                    {f.removed > 0 && <span style={{ color: 'var(--red)' }}>-{f.removed}</span>}
                  </button>
                ))}
              </div>
            )}

            {workspaceId && isGitRepo && diffFiles.length > 0 && (
              <div className={styles.diffActionBar}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                  {currentDiff && (currentDiff.unstaged || currentDiff.untracked || !currentDiff.staged) && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11 }}
                      disabled={gitBusy}
                      onClick={() => void runStage([currentDiff.path])}
                    >
                      Stage
                    </button>
                  )}
                  {currentDiff?.staged && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11 }}
                      disabled={gitBusy}
                      onClick={() => void runUnstage([currentDiff.path])}
                    >
                      Unstage
                    </button>
                  )}
                  {currentDiff && (
                    confirmDiscardPath === currentDiff.path ? (
                      <>
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                          disabled={gitBusy}
                          onClick={() => void runDiscard(currentDiff.path)}
                        >
                          Wirklich verwerfen?
                        </button>
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11 }}
                          disabled={gitBusy}
                          onClick={() => setConfirmDiscardPath(null)}
                        >
                          Abbrechen
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                        disabled={gitBusy}
                        title="Änderungen an dieser Datei verwerfen"
                        onClick={() => setConfirmDiscardPath(currentDiff.path)}
                      >
                        <UndoIcon size={11} />
                        <span>Verwerfen</span>
                      </button>
                    )
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {hasUnstagedFiles && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11 }}
                      disabled={gitBusy}
                      onClick={() => void runStage()}
                    >
                      Alle stagen
                    </button>
                  )}
                  {hasStagedFiles && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11 }}
                      disabled={gitBusy}
                      onClick={() => void runUnstage()}
                    >
                      Alle unstagen
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className={`${styles.scrollBody} dsh-scroll`}>
              {!currentDiff ? (
                <div className={styles.emptyPane}>
                  {!workspaceId
                    ? 'Kein Workspace aktiv.'
                    : !isGitRepo
                      ? 'Kein Git-Repository — Dateien, docsearch und Terminal sind verfügbar.'
                      : 'Arbeitsverzeichnis ist sauber.'}
                </div>
              ) : (
                <div className={styles.diffLines}>
                  {parsedLines.map((line, idx) => {
                    if (line.kind === 'hunk') {
                      return (
                        <div key={idx} className={styles.diffRowHunk}>
                          {line.text}
                        </div>
                      );
                    }
                    const cls =
                      line.kind === 'add'
                        ? `${styles.diffRow} ${styles.diffRowAdd}`
                        : line.kind === 'del'
                          ? `${styles.diffRow} ${styles.diffRowDel}`
                          : styles.diffRow;
                    return (
                      <div
                        key={idx}
                        className={cls}
                        title="Klick fügt Datei:Zeile in den Composer ein"
                        onClick={() => {
                          if (line.lineNo) {
                            onInsertRef(`${currentDiff.path}:${line.lineNo}`);
                          }
                        }}
                      >
                        <span className={styles.diffLineNo}>{line.lineNo ?? ''}</span>
                        {line.html !== undefined ? (
                          <span
                            className={styles.diffText}
                            dangerouslySetInnerHTML={{ __html: line.html }}
                          />
                        ) : (
                          <span className={styles.diffText}>{line.text}</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {workspaceId && isGitRepo && diffFiles.length > 0 && (
              <div className={styles.commitBar}>
                <div className={styles.commitRow}>
                  <input
                    type="text"
                    className="dsh-input"
                    style={{ flex: 1 }}
                    placeholder={effectiveStagedOnly ? 'Commit-Nachricht (nur gestaged)…' : 'Commit-Nachricht…'}
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void runCommit();
                    }}
                  />
                  <button
                    type="button"
                    className="dsh-primary-btn"
                    disabled={!commitMsg.trim() || committing || gitBusy}
                    onClick={() => void runCommit()}
                  >
                    {committing ? '…' : 'Commit'}
                  </button>
                </div>
                {hasStagedFiles && (
                  <div className={styles.commitRow} style={{ justifyContent: 'space-between' }}>
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 21, fontSize: 11 }}
                      data-on={String(effectiveStagedOnly)}
                      onClick={() => setStagedOnly((v) => !v)}
                    >
                      {effectiveStagedOnly ? 'Nur gestaged aktiv' : 'Nur gestaged committen'}
                    </button>
                    <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                      {diffFiles.filter((f) => f.staged).length} / {diffFiles.length} gestaged
                    </span>
                  </div>
                )}
              </div>
            )}

            {workspaceId && isGitRepo && (
              <div className={styles.gitFooterBar}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ height: 23, fontSize: 11.5 }}
                    disabled={gitBusy}
                    title="Aktuellen Branch zum Remote pushen"
                    onClick={() => void runPush()}
                  >
                    <UploadIcon size={11.5} />
                    <span>Push</span>
                  </button>
                  {worktreePath && onMergeWorktree && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 23, fontSize: 11.5, color: 'var(--accent)' }}
                      disabled={gitBusy}
                      title="Worktree-Branch in Basis-Repo mergen"
                      onClick={() => void runMerge()}
                    >
                      <MergeIcon size={11.5} />
                      <span>Worktree mergen</span>
                    </button>
                  )}
                </div>
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-caption)' }}>
                  {worktreePath ? 'Worktree' : 'Repo'}
                </span>
              </div>
            )}
          </>
        )}

        {activeTab === 'files' && (
          <>
            {!openFilePath ? (
              <>
                <div className={styles.searchBar}>
                  <SearchIcon size={13} />
                  <input
                    type="text"
                    className="dsh-input"
                    style={{ flex: 1, border: 0, background: 'transparent', padding: 0 }}
                    placeholder="Mit docsearch im Projekt suchen…"
                    value={searchQ}
                    onChange={(e) => setSearchQ(e.target.value)}
                  />
                  {treePath && (
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 22, fontSize: 11 }}
                      onClick={() => {
                        const parts = treePath.split('/').filter(Boolean);
                        parts.pop();
                        setTreePath(parts.join('/'));
                      }}
                    >
                      ..
                    </button>
                  )}
                </div>

                <div className={`${styles.scrollBody} dsh-scroll`}>
                  {!workspaceId ? (
                    <div className={styles.emptyPane}>Kein Workspace aktiv.</div>
                  ) : searchHits !== null ? (
                    searchHits.length === 0 ? (
                      <div className={styles.emptyPane}>Keine docsearch-Treffer.</div>
                    ) : (
                      searchHits.map((hit, i) => (
                        <button
                          key={`${hit.path}:${hit.lineStart}:${i}`}
                          type="button"
                          className={styles.fileRow}
                          style={{ height: 'auto', padding: '7px 10px', alignItems: 'flex-start', flexDirection: 'column', gap: 2 }}
                          onClick={() => void loadFile(hit.path)}
                        >
                          <span className="mono" style={{ fontSize: 11.5, color: 'var(--accent)' }}>
                            {hit.path}:{hit.lineStart}
                          </span>
                          {hit.text && (
                            <span style={{ fontSize: 11, color: 'var(--ink-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
                              {hit.text.trim().slice(0, 100)}
                            </span>
                          )}
                        </button>
                      ))
                    )
                  ) : (
                    entries.map((entry) => (
                      <button
                        key={entry.path}
                        type="button"
                        className={styles.fileRow}
                        onClick={() => {
                          if (entry.isDir) setTreePath(entry.path);
                          else void loadFile(entry.path);
                        }}
                      >
                        <span style={{ color: 'var(--ink-tertiary)', display: 'inline-flex' }}>
                          {entry.isDir ? <FolderIcon /> : <FileIcon />}
                        </span>
                        <span className="mono" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {entry.name}
                        </span>
                        {entry.status && <span className={styles.fileStatus}>{entry.status}</span>}
                      </button>
                    ))
                  )}
                </div>
              </>
            ) : (
              <div className={styles.editorHost}>
                <Suspense fallback={<div className={styles.emptyPane}>Editor wird geladen…</div>}>
                  <CodeEditor
                    path={openFilePath}
                    value={fileContent}
                    theme={theme}
                    onChange={setFileContent}
                    onSave={() => void saveFile()}
                  />
                </Suspense>
              </div>
            )}
          </>
        )}

        {activeTab === 'jobs' && (
          <div className={`${styles.scrollBody} dsh-scroll`}>
            <div className={styles.jobsList}>
              {(checksEffectiveEnabled || diagnostics.length > 0) && (
                <>
                  <div className={styles.hubSectionLabel}>Compiler-Checks</div>
                  <div className={styles.jobCard}>
                    <div className={styles.jobTop}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                        <span
                          className={checksEffectiveBusy ? 'dot-live' : undefined}
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: '50%',
                            flex: 'none',
                            background: checksEffectiveBusy
                              ? 'var(--accent)'
                              : checkErrors > 0
                                ? 'var(--red)'
                                : checkWarnings > 0
                                  ? 'var(--amber)'
                                  : 'var(--green)',
                          }}
                        />
                        <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-primary)' }}>
                          {checksEffectiveBusy
                            ? 'Prüfe Änderungen…'
                            : diagnostics.length === 0
                              ? 'Keine Probleme gefunden'
                              : `${checkErrors} Fehler${checkWarnings > 0 ? `, ${checkWarnings} Warnungen` : ''}`}
                        </span>
                      </div>
                      {checks?.updatedAt && (
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-caption)' }}>
                          {new Date(checks.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                        </span>
                      )}
                    </div>
                    {diagnostics.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {diagnostics.map((d, idx) => (
                          <div key={`${d.checker}:${d.file}:${d.line}:${idx}`} className={styles.checkDiagRow}>
                            <div className={styles.checkDiagHead}>
                              <span
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: '50%',
                                  flex: 'none',
                                  background: d.severity === 'error' ? 'var(--red)' : 'var(--amber)',
                                }}
                              />
                              <span className={styles.hubBadge}>{d.checker}</span>
                              {d.file && (
                                <button
                                  type="button"
                                  className={styles.checkDiagLoc}
                                  title="Datei im Editor öffnen"
                                  onClick={() => {
                                    onSelectTab('files');
                                    void loadFile(d.file);
                                  }}
                                >
                                  {d.file}
                                  {d.line > 0 ? `:${d.line}` : ''}
                                  {d.column > 0 ? `:${d.column}` : ''}
                                </button>
                              )}
                              {d.code && (
                                <span className="mono" style={{ fontSize: 10, color: 'var(--ink-caption)', marginLeft: 'auto' }}>
                                  {d.code}
                                </span>
                              )}
                            </div>
                            <div className={styles.checkDiagMsg}>{d.message}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {agents.length === 0 && bashJobs.length === 0 && !checksEffectiveEnabled && diagnostics.length === 0 ? (
                <div className={styles.emptyPane}>
                  Keine Subagents oder Hintergrund-Jobs in dieser Session.
                </div>
              ) : (
                <>
                  {agents.length > 0 && (
                    <>
                      <div className={styles.hubSectionLabel}>Subagents ({agents.length})</div>
                      {agents.map(({ job, depth }) => {
                        const expanded = inspectedAgentId === job.id;
                        const active = !isTerminalStatus(job.status);
                        const dotColor =
                          job.status === 'running'
                            ? 'var(--accent)'
                            : job.status === 'idle' || job.status === 'waiting_input' || job.status === 'waiting_message'
                              ? 'var(--amber)'
                              : job.status === 'done'
                                ? 'var(--green)'
                                : 'var(--red)';
                        return (
                          <div
                            key={job.id}
                            className={styles.jobCard}
                            style={{ marginLeft: Math.min(depth, 3) * 14 }}
                          >
                            <div className={styles.jobTop}>
                              <button
                                type="button"
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 7,
                                  minWidth: 0,
                                  flex: 1,
                                  border: 0,
                                  background: 'transparent',
                                  padding: 0,
                                  textAlign: 'left',
                                  cursor: 'pointer',
                                  color: 'var(--ink-primary)',
                                }}
                                onClick={() => setInspectedAgentId(expanded ? null : job.id)}
                                title="Klicken für Live-Transcript und Steer"
                              >
                                {depth > 0 && (
                                  <span className="mono" style={{ color: 'var(--ink-caption)', fontSize: 11 }}>
                                    └
                                  </span>
                                )}
                                <span
                                  className={job.status === 'running' ? 'dot-live' : undefined}
                                  style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: '50%',
                                    flex: 'none',
                                    background: dotColor,
                                  }}
                                />
                                <span className="mono" style={{ fontSize: 11.5, fontWeight: 500 }}>
                                  {job.id}
                                </span>
                                <span className={styles.hubBadge}>{job.role || job.agentType || 'subagent'}</span>
                                <span
                                  style={{
                                    fontSize: 11.5,
                                    color: 'var(--ink-secondary)',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                  title={job.command}
                                >
                                  {job.command}
                                </span>
                              </button>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flex: 'none' }}>
                                <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-tertiary)' }}>
                                  {job.status}
                                </span>
                                {active && (
                                  <button
                                    type="button"
                                    className="dsh-chip"
                                    style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                                    onClick={() => onKillJob(job.id)}
                                  >
                                    Stop
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className={styles.hubMetaRow}>
                              {job.model && <span className="mono">{job.model}</span>}
                              {job.thinkingLevel && <span className="mono">({job.thinkingLevel})</span>}
                              {job.worktreeBranch && (
                                <span className={styles.hubBadge}>{job.worktreeBranch}</span>
                              )}
                              {job.stateDetail && (
                                <span className="mono" style={{ color: 'var(--accent)' }}>
                                  {job.stateDetail}
                                </span>
                              )}
                            </div>

                            {!expanded && job.lastMessage && (
                              <div
                                style={{
                                  fontSize: 11.5,
                                  color: 'var(--ink-tertiary)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {job.lastMessage}
                              </div>
                            )}

                            {expanded && (
                              <>
                                <div className={`${styles.transcriptBox} dsh-scroll`}>
                                  {transcriptEntries.length === 0 ? (
                                    <div className={styles.transcriptLine}>
                                      {job.tail || 'Noch kein Transcript aufgezeichnet.'}
                                    </div>
                                  ) : (
                                    transcriptEntries.map((entry, idx) => (
                                      <div key={idx} className={styles.transcriptLine}>
                                        <span style={{ color: entry.isError ? 'var(--red)' : 'var(--accent)' }}>
                                          [{entry.role}
                                          {entry.toolName ? `:${entry.toolName}` : ''}]
                                        </span>{' '}
                                        {entry.text}
                                      </div>
                                    ))
                                  )}
                                </div>
                                {hubMessages.length > 0 && (
                                  <div style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                                    Hub-Mailbox: {hubMessages.length} Nachricht(en)
                                  </div>
                                )}
                                {active && (
                                  <div className={styles.steerRow}>
                                    <input
                                      type="text"
                                      className="dsh-input"
                                      style={{ flex: 1, height: 26, fontSize: 11.5 }}
                                      placeholder={`Nachricht / Steer an ${job.id} senden…`}
                                      value={steerInput}
                                      onChange={(e) => setSteerInput(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          void sendSteer(job.id);
                                        }
                                      }}
                                    />
                                    <button
                                      type="button"
                                      className="dsh-primary-btn"
                                      style={{ height: 26, fontSize: 11, padding: '0 9px' }}
                                      disabled={!steerInput.trim() || sendingSteer}
                                      onClick={() => void sendSteer(job.id)}
                                    >
                                      Senden
                                    </button>
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </>
                  )}

                  {bashJobs.length > 0 && (
                    <>
                      <div className={styles.hubSectionLabel}>Hintergrund-Jobs ({bashJobs.length})</div>
                      {bashJobs.map((job) => (
                        <div key={job.id} className={styles.jobCard}>
                          <div className={styles.jobTop}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                              <span
                                className={job.status === 'running' ? 'dot-live' : undefined}
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: '50%',
                                  flex: 'none',
                                  background:
                                    job.status === 'running'
                                      ? 'var(--accent)'
                                      : job.exitCode === 0
                                        ? 'var(--green)'
                                        : 'var(--red)',
                                }}
                              />
                              <span className="mono" style={{ fontSize: 11.5, fontWeight: 500 }}>
                                {job.id}
                              </span>
                              <span
                                className="mono"
                                style={{
                                  fontSize: 11.5,
                                  color: 'var(--ink-secondary)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                                title={job.command}
                              >
                                {job.command}
                              </span>
                            </div>
                            {job.status === 'running' ? (
                              <button
                                type="button"
                                className="dsh-chip"
                                style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                                onClick={() => onKillJob(job.id)}
                              >
                                Stop
                              </button>
                            ) : (
                              <span className="mono" style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                                {job.status}
                                {job.exitCode !== undefined ? ` (${job.exitCode})` : ''}
                              </span>
                            )}
                          </div>
                          {job.tail && <pre className={`${styles.jobTail} dsh-scroll`}>{job.tail}</pre>}
                        </div>
                      ))}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {activeTab === 'workflow' && (
          <div className={`${styles.scrollBody} dsh-scroll`}>
            <div className={styles.wfWrap}>
              {/* Plan Artifact Card */}
              {workflow?.plan && (workflow.plan.title || (workflow.plan.steps?.length ?? 0) > 0 || workflow.plan.markdown) && (
                <div className={styles.wfCard}>
                  <div className={styles.wfCardHead}>
                    <span className={styles.wfTitle}>
                      Plan{workflow.plan.title ? `: ${workflow.plan.title}` : ''}
                    </span>
                    <span className={styles.hubBadge}>
                      {workflow.plan.executing
                        ? 'Ausführung'
                        : workflow.plan.awaitApprove
                          ? 'Freigabe ausstehend'
                          : workflow.plan.active
                            ? 'Nur Lesen'
                            : 'Gespeichert'}
                    </span>
                  </div>
                  {(workflow.plan.steps?.length ?? 0) > 0 && (
                    <div className={styles.wfList}>
                      {(workflow.plan.steps ?? []).map((st) => (
                        <div key={st.step} className={styles.wfRow}>
                          <span className="mono" style={{ color: st.completed ? 'var(--green)' : 'var(--ink-tertiary)' }}>
                            {st.completed ? '[x]' : '[ ]'}
                          </span>
                          <span style={{ textDecoration: st.completed ? 'line-through' : undefined }}>
                            {st.step}. {st.text}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  {planHtml && (
                    <div
                      className={`${styles.wfMarkdown} dsh-markdown dsh-markdown-compact dsh-scroll`}
                      onClick={(e) =>
                        handleRenderedMarkdownClick(e, (file) => {
                          onSelectTab('files');
                          void loadFile(file);
                        })
                      }
                      dangerouslySetInnerHTML={{ __html: planHtml }}
                    />
                  )}
                  {(workflow.plan.active || workflow.plan.awaitApprove) && (
                    <div className={styles.wfBtnRow}>
                      <button
                        type="button"
                        className="dsh-primary-btn"
                        style={{ height: 24, fontSize: 11.5 }}
                        onClick={() => onWorkflowAction('plan_approve')}
                      >
                        Ausführen
                      </button>
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 24, fontSize: 11.5 }}
                        onClick={() => onWorkflowAction('plan_execute_goal')}
                      >
                        Als /goal
                      </button>
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 24, fontSize: 11.5 }}
                        onClick={() => onWorkflowAction('plan_execute_teamwork')}
                      >
                        Als /teamwork
                      </button>
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 24, fontSize: 11.5, color: 'var(--red)' }}
                        onClick={() => onWorkflowAction('plan_exit')}
                      >
                        Beenden
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Goal Loop Card */}
              {workflow?.goal && (workflow.goal.active || workflow.goal.objective) && (
                <div className={styles.wfCard}>
                  <div className={styles.wfCardHead}>
                    <span className={styles.wfTitle}>Goal</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className={styles.hubBadge}>
                        Runde {workflow.goal.round}/{workflow.goal.maxRounds}
                      </span>
                      {workflow.goal.active && (
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                          onClick={() => onWorkflowAction('goal_stop')}
                        >
                          Stop
                        </button>
                      )}
                    </div>
                  </div>
                  {workflow.goal.objective && (
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      {workflow.goal.objective}
                    </div>
                  )}
                  <div className={styles.wfProgressTrack}>
                    <div
                      className={styles.wfProgressFill}
                      style={{
                        width: `${Math.min(100, Math.round((workflow.goal.round / Math.max(1, workflow.goal.maxRounds)) * 100))}%`,
                      }}
                    />
                  </div>
                  {(workflow.goal.criteria?.length ?? 0) > 0 && (
                    <div className={styles.wfList}>
                      {(workflow.goal.criteria ?? []).map((cr) => (
                        <div key={cr.id} className={styles.wfRow}>
                          <span className="mono" style={{ color: cr.done ? 'var(--green)' : 'var(--ink-tertiary)' }}>
                            {cr.done ? '[x]' : '[ ]'}
                          </span>
                          <span>{cr.text}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {workflow.goal.verifierStatus && (
                    <div className={styles.hubMetaRow}>
                      <span className={styles.hubBadge}>Verifier: {workflow.goal.verifierStatus}</span>
                      {workflow.goal.verifierSummary && <span>{workflow.goal.verifierSummary}</span>}
                    </div>
                  )}
                </div>
              )}

              {/* Teamwork Shared Task Board Card */}
              {workflow?.teamwork && (workflow.teamwork.active || (workflow.teamwork.tasks?.length ?? 0) > 0) && (
                <div className={styles.wfCard}>
                  <div className={styles.wfCardHead}>
                    <span className={styles.wfTitle}>Teamwork Board</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {workflow.teamwork.orchestratorId && (
                        <span className={styles.hubBadge}>{workflow.teamwork.orchestratorId}</span>
                      )}
                      {workflow.teamwork.active && (
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                          onClick={() => onWorkflowAction('teamwork_stop')}
                        >
                          Team stoppen
                        </button>
                      )}
                    </div>
                  </div>
                  {workflow.teamwork.objective && (
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      {workflow.teamwork.objective}
                    </div>
                  )}
                  <div className={styles.wfList}>
                    {(workflow.teamwork.tasks ?? []).length === 0 ? (
                      <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                        Orchestrator legt Aufgaben auf dem Board an…
                      </div>
                    ) : (
                      (workflow.teamwork.tasks ?? []).map((t) => (
                        <div key={t.id} className={styles.wfRow}>
                          <span className={styles.hubBadge}>{t.status}</span>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div>
                              <span className="mono" style={{ color: 'var(--ink-tertiary)' }}>{t.id}</span>{' '}
                              {t.title}
                            </div>
                            <div className={styles.hubMetaRow}>
                              {t.role && <span>{t.role}</span>}
                              {t.assignee && <span className="mono">@{t.assignee}</span>}
                              {t.worktreeBranch && <span className="mono">{t.worktreeBranch}</span>}
                            </div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* Quick-Start Workflows */}
              <div className={styles.wfCard}>
                <div className={styles.wfTitle}>Workflows starten</div>
                <div className={styles.wfBtnRow}>
                  <button
                    type="button"
                    className="dsh-chip"
                    onClick={() => onSendCommand('/grill-me ')}
                  >
                    /grill-me
                  </button>
                  <button
                    type="button"
                    className="dsh-chip"
                    onClick={() => onSendCommand('/plan ')}
                  >
                    /plan
                  </button>
                  <button
                    type="button"
                    className="dsh-chip"
                    onClick={() => onSendCommand('/goal ')}
                  >
                    /goal
                  </button>
                  <button
                    type="button"
                    className="dsh-chip"
                    onClick={() => onSendCommand('/teamwork ')}
                  >
                    /teamwork
                  </button>
                  <button
                    type="button"
                    className="dsh-chip"
                    data-on={String(Boolean(workflow?.deepReasoning))}
                    onClick={() => onWorkflowAction('deep_toggle')}
                  >
                    Deep Reasoning
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'terminal' && (
          <div className={styles.terminalHost}>
            <Suspense fallback={<div className={styles.emptyPane}>Terminal wird gestartet…</div>}>
              <TerminalTab cwd={worktreePath || cwd} theme={theme} />
            </Suspense>
          </div>
        )}
      </div>
    </aside>
  );
});
