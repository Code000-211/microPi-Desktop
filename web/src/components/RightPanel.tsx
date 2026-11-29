import React, { Suspense, lazy, memo, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { escapeHtml, highlightLineByPath } from '../lib/highlight';
import type {
  DiffFile,
  FileNode,
  HubMessage,
  JobSnapshot,
  ProjectSearchHit,
  RightTab,
  TranscriptEntry,
  WorkflowSnapshot,
} from '../lib/types';
import { CloseIcon, FileIcon, FolderIcon, SearchIcon } from './Icons';
import styles from './RightPanel.module.css';

const CodeEditor = lazy(() => import('./CodeEditor'));
const TerminalTab = lazy(() => import('./TerminalTab'));

interface RightPanelProps {
  sessionId: string | null;
  workspaceId: string | null;
  cwd: string;
  worktreePath?: string;
  isGitRepo: boolean;
  activeTab: RightTab;
  theme: 'dark' | 'light';
  diffFiles: DiffFile[];
  jobs: JobSnapshot[];
  workflow?: WorkflowSnapshot;
  checksEnabled: boolean;
  checksBusy: boolean;
  selectedFile: string | null;
  onSelectTab: (tab: RightTab) => void;
  onClose: () => void;
  onRefreshDiff: () => void;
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
  diffFiles,
  jobs,
  workflow,
  checksEnabled,
  checksBusy,
  selectedFile,
  onSelectTab,
  onClose,
  onRefreshDiff,
  onInsertRef,
  onKillJob,
  onMessageJob,
  onWorkflowAction,
  onSendCommand,
  onToast,
}) => {
  const [activeDiffPath, setActiveDiffPath] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState('');
  const [committing, setCommitting] = useState(false);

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

  useEffect(() => {
    setInspectedAgentId(null);
    setTranscriptEntries([]);
    setHubMessages([]);
    setSteerInput('');
  }, [sessionId]);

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

  const runCommit = async () => {
    if (!workspaceId || !commitMsg.trim() || committing) return;
    setCommitting(true);
    try {
      await api.gitCommit(workspaceId, commitMsg.trim(), undefined, worktreePath);
      setCommitMsg('');
      onRefreshDiff();
      onToast('Commit erstellt');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Commit fehlgeschlagen', 'error');
    } finally {
      setCommitting(false);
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
            : checksEnabled
              ? checksBusy
                ? 'Compiler-Checks laufen…'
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
    <aside className={styles.panel}>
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
                    <span style={{ color: 'var(--green)' }}>+{f.added}</span>
                    {f.removed > 0 && <span style={{ color: 'var(--red)' }}>-{f.removed}</span>}
                  </button>
                ))}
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

            {workspaceId && diffFiles.length > 0 && (
              <div className={styles.commitBar}>
                <input
                  type="text"
                  className="dsh-input"
                  style={{ flex: 1 }}
                  placeholder="Commit-Nachricht…"
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void runCommit();
                  }}
                />
                <button
                  type="button"
                  className="dsh-primary-btn"
                  disabled={!commitMsg.trim() || committing}
                  onClick={() => void runCommit()}
                >
                  Commit
                </button>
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
              {agents.length === 0 && bashJobs.length === 0 ? (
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
                  {workflow.plan.markdown && (
                    <pre className={`${styles.wfMarkdown} dsh-scroll`}>{workflow.plan.markdown}</pre>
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
