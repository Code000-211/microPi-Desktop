import React, { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api } from '../lib/api';
import { CONFIRM_BYPASS_HINT, shiftBypassesConfirm } from '../lib/confirm';
import { escapeHtml, highlightLineByPath } from '../lib/highlight';
import { renderMarkdown } from '../lib/markdown';
import { handleRenderedMarkdownClick } from '../lib/markdownActions';
import type {
  BoardNote,
  ChecksSnapshot,
  DiffFile,
  FileNode,
  GitBranchSummary,
  GitCommitSummary,
  GoalSnapshot,
  HubMessage,
  JobSnapshot,
  PlanSnapshot,
  ProjectSearchHit,
  RightTab,
  SwarmSnapshot,
  TeamworkSnapshot,
  TranscriptEntry,
  WorkflowSnapshot,
} from '../lib/types';
import muBotImg from '../assets/mu-bot.png';
import {
  CheckIcon,
  CloseIcon,
  ColumnsIcon,
  FileIcon,
  FolderIcon,
  GitBranchIcon,
  HistoryIcon,
  MergeIcon,
  SearchIcon,
  UndoIcon,
  UploadIcon,
} from './Icons';
import { MemoryTab } from './MemoryTab';
import styles from './RightPanel.module.css';

const CodeEditor = lazy(() => import('./CodeEditor'));
const TerminalTab = lazy(() => import('./TerminalTab'));

const DEFAULT_PANEL_WIDTH = 440;

interface RightPanelProps {
  sessionId: string | null;
  workspaceId: string | null;
  cwd: string;
  worktreePath?: string;
  branch?: string;
  isGitRepo: boolean;
  activeTab: RightTab;
  theme: 'dark' | 'light';
  width?: number;
  overlay?: boolean;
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
  sessionRunning?: boolean;
  cwdMissing?: boolean;
  onRefreshDiff: () => void;
  onMergeWorktree?: (
    workspaceId: string,
    wtPath: string,
    opts?: { squash?: boolean; deleteWorktree?: boolean; deleteBranch?: boolean; forceDelete?: boolean },
  ) => Promise<void>;
  onWorktreesChanged?: () => void | Promise<void>;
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
  oldLineNo?: number;
  newLineNo?: number;
  text: string;
  html?: string;
}

interface SplitDiffRow {
  hunk?: string;
  left?: ParsedDiffLine;
  right?: ParsedDiffLine;
}

interface OpenFileTab {
  path: string;
  content: string;
  savedContent: string;
}

interface HubTreeRow {
  job: JobSnapshot;
  depth: number;
}

type WorkflowKind = 'plan' | 'goal' | 'teamwork' | 'swarm';
type WorkflowSubTab = WorkflowKind | 'history' | 'start';

interface WorkflowHistoryEntry {
  kind: WorkflowKind;
  title: string;
  subtitle?: string;
  badge: string;
  countLabel?: string;
  signature: string;
}

const VISIBLE_PLAN_STEPS = 5;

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
      out.push({ kind: 'add', lineNo: newLine, newLineNo: newLine, text: raw, html: formatLine(raw) });
      newLine++;
    } else if (raw.startsWith('-')) {
      out.push({ kind: 'del', lineNo: oldLine, oldLineNo: oldLine, text: raw, html: formatLine(raw) });
      oldLine++;
    } else {
      out.push({ kind: 'ctx', lineNo: newLine, oldLineNo: oldLine, newLineNo: newLine, text: raw, html: formatLine(raw) });
      oldLine++;
      newLine++;
    }
  }
  return out;
}

function buildSplitDiffRows(lines: ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (cur.kind === 'hunk') {
      rows.push({ hunk: cur.text });
      i++;
      continue;
    }
    if (cur.kind === 'ctx') {
      rows.push({ left: cur, right: cur });
      i++;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'del') {
      dels.push(lines[i]);
      i++;
    }
    while (i < lines.length && lines[i].kind === 'add') {
      adds.push(lines[i]);
      i++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({ left: dels[k], right: adds[k] });
    }
  }
  return rows;
}

export const RightPanel: React.FC<RightPanelProps> = memo(({
  sessionId,
  workspaceId,
  cwd,
  worktreePath,
  branch,
  isGitRepo,
  activeTab,
  theme,
  width,
  overlay = false,
  diffFiles,
  jobs,
  workflow,
  checksEnabled,
  checksBusy,
  checks,
  selectedFile,
  onSelectTab,
  onResizeWidth,
  sessionRunning = false,
  cwdMissing = false,
  onClose,
  onRefreshDiff,
  onMergeWorktree,
  onWorktreesChanged,
  onInsertRef,
  onKillJob,
  onMessageJob,
  onWorkflowAction,
  onSendCommand,
  onToast,
}) => {
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [activeDiffPath, setActiveDiffPath] = useState<string | null>(null);
  const [diffMode, setDiffMode] = useState<'unified' | 'split'>('unified');
  const [commitMsg, setCommitMsg] = useState('');
  const [stagedOnly, setStagedOnly] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [gitBusy, setGitBusy] = useState(false);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const [commits, setCommits] = useState<GitCommitSummary[]>([]);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranchSummary[]>([]);
  const [newBranchName, setNewBranchName] = useState('');
  const [mergeMenuOpen, setMergeMenuOpen] = useState(false);
  const [mergeDeleteBranch, setMergeDeleteBranch] = useState(false);
  const [mergeDirtyCount, setMergeDirtyCount] = useState<number | null>(null);

  // Files & multi-tab editor state
  const [treePath, setTreePath] = useState('');
  const [entries, setEntries] = useState<FileNode[]>([]);
  const [searchQ, setSearchQ] = useState('');
  const [searchHits, setSearchHits] = useState<ProjectSearchHit[] | null>(null);
  const [openTabs, setOpenTabs] = useState<OpenFileTab[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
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
    setSwarmFilter('all');
    setExpandedSwarmUnits({});
    setSwarmSynthesisOpen(false);
    setTeamFilter('all');
    setExpandedTeamTasks({});
    setBoardDraft('');
  }, [sessionId]);

  useEffect(() => {
    setOpenTabs([]);
    setActiveFilePath(null);
    setTreePath('');
    setSearchQ('');
    setSearchHits(null);
    setLogOpen(false);
    setBranchMenuOpen(false);
    setMergeMenuOpen(false);
    setMergeDeleteBranch(false);
    setMergeDirtyCount(null);
  }, [workspaceId, worktreePath]);

  useEffect(() => {
    if (sessionRunning || cwdMissing) {
      setBranchMenuOpen(false);
    }
  }, [sessionRunning, cwdMissing]);

  useEffect(() => {
    setBranchMenuOpen(false);
    setMergeMenuOpen(false);
    setMergeDirtyCount(null);
  }, [activeTab]);

  useEffect(() => {
    if (!branchMenuOpen && !mergeMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        e.stopPropagation();
        setBranchMenuOpen(false);
        setMergeMenuOpen(false);
        setMergeDirtyCount(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [branchMenuOpen, mergeMenuOpen]);

  useEffect(() => {
    setConfirmDiscardPath(null);
  }, [activeDiffPath, workspaceId]);

  useEffect(() => {
    if (!workspaceId || !isGitRepo || !logOpen) return;
    let cancelled = false;
    api
      .gitLog(workspaceId, 15, worktreePath)
      .then((res) => {
        if (!cancelled) setCommits(res.commits ?? []);
      })
      .catch(() => {
        if (!cancelled) setCommits([]);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, worktreePath, isGitRepo, logOpen, diffFiles, branch]);

  useEffect(() => {
    if (!workspaceId || !isGitRepo || !branchMenuOpen) return;
    let cancelled = false;
    api
      .gitBranches(workspaceId, worktreePath)
      .then((res) => {
        if (!cancelled) setBranches(res.branches ?? []);
      })
      .catch(() => {
        if (!cancelled) setBranches([]);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, worktreePath, isGitRepo, branchMenuOpen]);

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

  const activeFileTab = useMemo(
    () => openTabs.find((t) => t.path === activeFilePath) ?? null,
    [openTabs, activeFilePath],
  );

  const loadFile = async (relPath: string) => {
    if (!workspaceId) return;
    const existing = openTabs.find((t) => t.path === relPath);
    if (existing && existing.content !== existing.savedContent) {
      setActiveFilePath(existing.path);
      return;
    }
    try {
      const res = await api.readFile(workspaceId, relPath, worktreePath);
      setOpenTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === res.path);
        const tab: OpenFileTab = { path: res.path, content: res.content, savedContent: res.content };
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = tab;
          return next;
        }
        return [...prev, tab];
      });
      setActiveFilePath(res.path);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to load file', 'error');
    }
  };

  const updateActiveFileContent = (nextContent: string) => {
    if (!activeFilePath) return;
    setOpenTabs((prev) =>
      prev.map((t) => (t.path === activeFilePath ? { ...t, content: nextContent } : t)),
    );
  };

  const closeFileTab = (path: string) => {
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.path === path);
      if (idx < 0) return prev;
      const next = prev.filter((t) => t.path !== path);
      if (activeFilePath === path) {
        const fallback = next[Math.min(idx, next.length - 1)] ?? null;
        setActiveFilePath(fallback ? fallback.path : null);
      }
      return next;
    });
  };

  const saveFile = async () => {
    if (!workspaceId || !activeFileTab || saving) return;
    setSaving(true);
    const targetPath = activeFileTab.path;
    const targetContent = activeFileTab.content;
    try {
      await api.writeFile(workspaceId, targetPath, targetContent, worktreePath);
      setOpenTabs((prev) =>
        prev.map((t) => (t.path === targetPath ? { ...t, savedContent: targetContent } : t)),
      );
      onRefreshDiff();
      onToast(`Saved ${targetPath}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Save failed', 'error');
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
      onToast(err instanceof Error ? err.message : 'Stage failed', 'error');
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
      onToast(err instanceof Error ? err.message : 'Unstage failed', 'error');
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
      onToast(`Discarded ${path}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Discard failed', 'error');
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
      onToast(effectiveStagedOnly ? 'Committed staged changes' : 'Commit created');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Commit failed', 'error');
    } finally {
      setCommitting(false);
    }
  };

  const runPush = async () => {
    if (!workspaceId || gitBusy) return;
    setGitBusy(true);
    try {
      const res = await api.gitPush(workspaceId, { setUpstream: true }, worktreePath);
      onToast(`Pushed (${res.remote}/${res.branch})`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Push failed', 'error');
    } finally {
      setGitBusy(false);
    }
  };

  const runCheckout = async (targetBranch: string, create = false) => {
    const clean = targetBranch.trim();
    if (!workspaceId || !clean || gitBusy || sessionRunning || cwdMissing) return;
    setGitBusy(true);
    try {
      const res = await api.gitCheckout(workspaceId, clean, create, worktreePath);
      setBranchMenuOpen(false);
      setNewBranchName('');
      onRefreshDiff();
      void onWorktreesChanged?.();
      onToast(create ? `Created & switched to ${res.branch}` : `Switched to ${res.branch}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Checkout failed', 'error');
    } finally {
      setGitBusy(false);
    }
  };

  const runMerge = async (opts: {
    squash?: boolean;
    deleteWorktree?: boolean;
    deleteBranch?: boolean;
    forceDelete?: boolean;
  }) => {
    if (!workspaceId || !worktreePath || !onMergeWorktree || gitBusy) return;
    setGitBusy(true);
    try {
      await onMergeWorktree(workspaceId, worktreePath, opts);
      setMergeMenuOpen(false);
      setMergeDirtyCount(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.code === 'worktree_dirty') {
        setMergeDirtyCount(typeof err.data.dirtyCount === 'number' ? err.data.dirtyCount : 1);
      } else {
        onToast(err instanceof Error ? err.message : 'Merge failed', 'error');
      }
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
  const splitRows = useMemo(
    () => (diffMode === 'split' ? buildSplitDiffRows(parsedLines) : []),
    [diffMode, parsedLines],
  );
  const { agents, bashJobs } = useMemo(() => buildHubTree(jobs), [jobs]);
  const planHtml = useMemo(
    () => (workflow?.plan?.markdown ? renderMarkdown(workflow.plan.markdown) : ''),
    [workflow?.plan?.markdown],
  );
  const swarmSynthesisHtml = useMemo(
    () => (workflow?.swarm?.synthesisMarkdown ? renderMarkdown(workflow.swarm.synthesisMarkdown) : ''),
    [workflow?.swarm?.synthesisMarkdown],
  );
  const [swarmFilter, setSwarmFilter] = useState<'all' | 'running' | 'done' | 'failed' | 'pending'>('all');
  const [expandedSwarmUnits, setExpandedSwarmUnits] = useState<Record<string, boolean>>({});
  const [expandedBashJobs, setExpandedBashJobs] = useState<Record<string, boolean>>({});
  const [swarmSynthesisOpen, setSwarmSynthesisOpen] = useState(false);
  const [teamFilter, setTeamFilter] = useState<'all' | 'active' | 'review' | 'done'>('all');
  const [expandedTeamTasks, setExpandedTeamTasks] = useState<Record<string, boolean>>({});
  const [boardDraft, setBoardDraft] = useState('');
  const [wfSubTab, setWfSubTab] = useState<WorkflowSubTab | null>(null);
  const [wfHistoryDetail, setWfHistoryDetail] = useState<WorkflowKind | null>(null);
  const [wfDismissedHistory, setWfDismissedHistory] = useState<Partial<Record<WorkflowKind, string>>>({});
  const [planSubView, setPlanSubView] = useState<'steps' | 'doc'>('steps');
  const [planShowAllSteps, setPlanShowAllSteps] = useState(false);
  const [planModalOpen, setPlanModalOpen] = useState(false);
  const prevWfActiveModeRef = useRef<string | undefined>(workflow?.activeMode);

  useEffect(() => {
    setWfSubTab(null);
    setWfHistoryDetail(null);
    setWfDismissedHistory({});
    setPlanSubView('steps');
    setPlanShowAllSteps(false);
    setPlanModalOpen(false);
  }, [sessionId]);

  useEffect(() => {
    const mode = workflow?.activeMode;
    if (mode !== prevWfActiveModeRef.current) {
      prevWfActiveModeRef.current = mode;
      if (mode === 'plan' || mode === 'goal' || mode === 'teamwork' || mode === 'swarm') {
        setWfSubTab(mode);
        setWfHistoryDetail(null);
      }
    }
  }, [workflow?.activeMode]);

  useEffect(() => {
    if (!planModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const modals = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
        for (const m of modals) {
          if (!m.classList.contains(styles.wfModalMask)) return;
        }
        e.preventDefault();
        e.stopPropagation();
        setPlanModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [planModalOpen]);

  const diagnostics = checks?.diagnostics ?? [];
  const checkErrors = diagnostics.filter((d) => d.severity === 'error').length;
  const checkWarnings = diagnostics.length - checkErrors;
  const checksEffectiveEnabled = Boolean(checks?.enabled ?? checksEnabled);
  const checksEffectiveBusy = checksEffectiveEnabled && Boolean(checksBusy || checks?.busy);

  const runningJobs = jobs.filter((j) => j.status === 'running').length;
  const activeWorkflow = Boolean(workflow?.activeMode || workflow?.deepReasoning);
  const dirty = activeFileTab !== null && activeFileTab.content !== activeFileTab.savedContent;
  const diffTabLabel = currentDiff
    ? currentDiff.path.split('/').pop() || 'Diff'
    : `Diff${diffFiles.length ? ` (${diffFiles.length})` : ''}`;

  const [memoryAttention, setMemoryAttention] = useState(0);
  useEffect(() => {
    if (!workspaceId) {
      setMemoryAttention(0);
      return;
    }
    let cancelled = false;
    api
      .workspaceMemory(workspaceId)
      .then((snap) => {
        if (!cancelled) {
          setMemoryAttention(snap.enabled ? snap.pending_count + snap.due_count : 0);
        }
      })
      .catch(() => {
        /* ignore background badge fetch errors */
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  const toolbarLabel =
    activeTab === 'diff'
      ? currentDiff?.path || (isGitRepo ? 'No changes' : 'Not a Git repository')
      : activeTab === 'files'
        ? activeFileTab?.path || (treePath ? `/${treePath}` : '/')
        : activeTab === 'jobs'
          ? agents.length > 0
            ? `${agents.length} Subagent${agents.length === 1 ? '' : 's'} · ${bashJobs.length} Bash job${bashJobs.length === 1 ? '' : 's'}`
            : checksEffectiveEnabled
              ? checksEffectiveBusy
                ? 'Running compiler checks…'
                : checkErrors > 0
                  ? `${checkErrors} check ${checkErrors === 1 ? 'error' : 'errors'}`
                  : 'Compiler checks active'
              : 'Agent & Job Hub'
          : activeTab === 'workflow'
            ? workflow?.activeMode
              ? `Active mode: /${workflow.activeMode}`
              : workflow?.deepReasoning
                ? 'Deep Reasoning active'
                : 'Workflows (Plan / Goal / Teamwork / Swarm)'
            : activeTab === 'memory'
              ? 'Persistent Memory (Project & System)'
              : cwd || '~';

  return (
    <aside
      className={styles.panel}
      data-overlay={overlay ? 'true' : undefined}
      style={overlay ? undefined : { width: effectiveWidth }}
    >
      {!overlay && (
        <div
          className={styles.resizeHandle}
          data-dragging={String(dragWidth !== null)}
          title="Resize panel (double-click to reset)"
          onPointerDown={startResize}
          onDoubleClick={() => onResizeWidth?.(DEFAULT_PANEL_WIDTH)}
        />
      )}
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
            Files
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
            data-active={String(activeTab === 'memory')}
            onClick={() => onSelectTab('memory')}
          >
            {memoryAttention > 0 && (
              <span
                style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--amber)' }}
              />
            )}
            <span>Memory{memoryAttention > 0 ? ` (${memoryAttention})` : ''}</span>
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
        <button type="button" className="dsh-icon-btn" title="Close panel" onClick={onClose}>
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
            <>
              <button
                type="button"
                className="dsh-chip"
                data-on={String(diffMode === 'split')}
                style={{ height: 22, fontSize: 11.5 }}
                title="Toggle side-by-side split diff"
                onClick={() => setDiffMode((m) => (m === 'unified' ? 'split' : 'unified'))}
              >
                <ColumnsIcon size={11.5} />
                <span>Split</span>
              </button>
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
            </>
          )}
          {activeTab === 'diff' && (
            <button
              type="button"
              className="dsh-chip"
              style={{ height: 22, fontSize: 11.5 }}
              onClick={onRefreshDiff}
            >
              Reload
            </button>
          )}
          {activeTab === 'files' && activeFileTab && (
            <>
              <button
                type="button"
                className="dsh-chip"
                style={{ height: 22, fontSize: 11.5 }}
                onClick={() => setActiveFilePath(null)}
              >
                Tree
              </button>
              <button
                type="button"
                className="dsh-primary-btn"
                style={{ height: 22, fontSize: 11.5, padding: '0 9px' }}
                disabled={!dirty || saving}
                onClick={() => void saveFile()}
              >
                {saving ? '…' : 'Save'}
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
                        title="Staged"
                      >
                        S
                      </span>
                    )}
                    {(f.unstaged || f.untracked) && (
                      <span
                        className={`${styles.diffStageBadge} ${styles.diffStageBadgeUnstaged}`}
                        title={f.untracked ? 'Untracked' : 'Unstaged'}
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
                          Confirm discard?
                        </button>
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11 }}
                          disabled={gitBusy}
                          onClick={() => setConfirmDiscardPath(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                        disabled={gitBusy}
                        title={`Discard changes to this file · ${CONFIRM_BYPASS_HINT}`}
                        onClick={(e) => {
                          if (shiftBypassesConfirm(e)) void runDiscard(currentDiff.path);
                          else setConfirmDiscardPath(currentDiff.path);
                        }}
                      >
                        <UndoIcon size={11} />
                        <span>Discard</span>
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
                      Stage all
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
                      Unstage all
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className={`${styles.scrollBody} dsh-scroll`}>
              {!currentDiff ? (
                <div className={styles.emptyPane}>
                  {!workspaceId
                    ? 'No active workspace.'
                    : !isGitRepo
                      ? 'Not a Git repository — Files, docsearch, and Terminal are available.'
                      : 'Working tree is clean.'}
                </div>
              ) : diffMode === 'split' ? (
                <div className={styles.diffLines}>
                  {splitRows.map((row, idx) => {
                    if (row.hunk) {
                      return (
                        <div key={idx} className={styles.diffRowHunk}>
                          {row.hunk}
                        </div>
                      );
                    }
                    const left = row.left;
                    const right = row.right;
                    return (
                      <div key={idx} className={styles.splitRow}>
                        <div
                          className={
                            !left
                              ? `${styles.splitCell} ${styles.splitCellEmpty}`
                              : left.kind === 'del'
                                ? `${styles.splitCell} ${styles.diffRowDel}`
                                : styles.splitCell
                          }
                          title={left ? 'Click to insert file:line into composer' : undefined}
                          onClick={() => {
                            if (left?.oldLineNo) {
                              onInsertRef(`${currentDiff.path}:${left.oldLineNo}`);
                            }
                          }}
                        >
                          <span className={styles.splitLineNo}>{left?.oldLineNo ?? ''}</span>
                          {left?.html !== undefined ? (
                            <span
                              className={styles.splitText}
                              dangerouslySetInnerHTML={{ __html: left.html }}
                            />
                          ) : (
                            <span className={styles.splitText}>{left?.text ?? ''}</span>
                          )}
                        </div>
                        <div
                          className={
                            !right
                              ? `${styles.splitCell} ${styles.splitCellEmpty}`
                              : right.kind === 'add'
                                ? `${styles.splitCell} ${styles.diffRowAdd}`
                                : styles.splitCell
                          }
                          title={right ? 'Click to insert file:line into composer' : undefined}
                          onClick={() => {
                            if (right?.newLineNo) {
                              onInsertRef(`${currentDiff.path}:${right.newLineNo}`);
                            }
                          }}
                        >
                          <span className={styles.splitLineNo}>{right?.newLineNo ?? ''}</span>
                          {right?.html !== undefined ? (
                            <span
                              className={styles.splitText}
                              dangerouslySetInnerHTML={{ __html: right.html }}
                            />
                          ) : (
                            <span className={styles.splitText}>{right?.text ?? ''}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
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
                        title="Click to insert file:line into composer"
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

            {workspaceId && isGitRepo && logOpen && (
              <div className={`${styles.gitLogDrawer} dsh-scroll`}>
                {commits.length === 0 ? (
                  <div className={styles.emptyPane} style={{ padding: '12px 10px' }}>
                    No commits yet.
                  </div>
                ) : (
                  commits.map((c) => (
                    <div key={c.hash} className={styles.gitLogRow} title={`${c.hash} — ${c.subject} (${c.author})`}>
                      <span className={styles.gitLogHash}>{c.shortHash}</span>
                      <span className={styles.gitLogSubject}>{c.subject}</span>
                      <span className={styles.gitLogMeta}>{c.relativeTime}</span>
                    </div>
                  ))
                )}
              </div>
            )}

            {workspaceId && isGitRepo && diffFiles.length > 0 && (
              <div className={styles.commitBar}>
                <div className={styles.commitRow}>
                  <input
                    type="text"
                    className="dsh-input"
                    style={{ flex: 1 }}
                    placeholder={effectiveStagedOnly ? 'Commit message (staged only)…' : 'Commit message…'}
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
                      {effectiveStagedOnly ? 'Staged only active' : 'Commit staged only'}
                    </button>
                    <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                      {diffFiles.filter((f) => f.staged).length} / {diffFiles.length} staged
                    </span>
                  </div>
                )}
              </div>
            )}

            {workspaceId && isGitRepo && (
              <div className={styles.gitFooterBar}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ height: 23, fontSize: 11.5 }}
                    disabled={gitBusy}
                    title="Push current branch to remote"
                    onClick={() => void runPush()}
                  >
                    <UploadIcon size={11.5} />
                    <span>Push</span>
                  </button>
                  <button
                    type="button"
                    className="dsh-chip"
                    data-on={String(logOpen)}
                    style={{ height: 23, fontSize: 11.5 }}
                    title="Toggle recent commit history"
                    onClick={() => setLogOpen((v) => !v)}
                  >
                    <HistoryIcon size={11.5} />
                    <span>Log</span>
                  </button>
                  {worktreePath && onMergeWorktree && (
                    <div className={styles.mergeAnchor}>
                      <button
                        type="button"
                        className="dsh-chip"
                        data-on={String(mergeMenuOpen)}
                        style={{ height: 23, fontSize: 11.5, color: 'var(--accent)' }}
                        disabled={gitBusy || cwdMissing}
                        title="Merge worktree branch into base repository"
                        onClick={() => {
                          setBranchMenuOpen(false);
                          setMergeDirtyCount(null);
                          setMergeMenuOpen((v) => !v);
                        }}
                      >
                        <MergeIcon size={11.5} />
                        <span>Merge worktree</span>
                      </button>
                      {mergeMenuOpen && (
                        <div className={styles.mergeMenu} role="dialog" aria-label="Merge worktree options">
                          {mergeDirtyCount !== null ? (
                            <div className={styles.mergeDirtyWarn}>
                              <div className={styles.mergeDirtyText}>
                                {mergeDirtyCount} uncommitted {mergeDirtyCount === 1 ? 'change' : 'changes'} — Force merge &amp; delete?
                              </div>
                              <label className={styles.mergeCheckboxRow}>
                                <input
                                  type="checkbox"
                                  checked={mergeDeleteBranch}
                                  disabled={gitBusy}
                                  onChange={(e) => setMergeDeleteBranch(e.target.checked)}
                                />
                                <span>Delete local branch</span>
                              </label>
                              <div className={styles.mergeDirtyActions}>
                                <button
                                  type="button"
                                  className="dsh-primary-btn"
                                  style={{ height: 24, fontSize: 11, padding: '0 8px', background: 'var(--red)' }}
                                  disabled={gitBusy}
                                  onClick={() =>
                                    void runMerge({
                                      deleteWorktree: true,
                                      deleteBranch: mergeDeleteBranch,
                                      forceDelete: true,
                                    })
                                  }
                                >
                                  Force merge &amp; delete
                                </button>
                                <button
                                  type="button"
                                  className="dsh-chip"
                                  style={{ height: 24, fontSize: 11 }}
                                  disabled={gitBusy}
                                  onClick={() => setMergeDirtyCount(null)}
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <button
                                type="button"
                                className={styles.mergeActionItem}
                                disabled={gitBusy}
                                onClick={() => void runMerge({ deleteWorktree: false })}
                              >
                                Merge (keep worktree)
                              </button>
                              <button
                                type="button"
                                className={`${styles.mergeActionItem} ${styles.mergeActionDanger}`}
                                disabled={gitBusy}
                                title={`Merge and remove worktree · ${CONFIRM_BYPASS_HINT}`}
                                onClick={(e) =>
                                  void runMerge({
                                    deleteWorktree: true,
                                    deleteBranch: mergeDeleteBranch,
                                    forceDelete: shiftBypassesConfirm(e),
                                  })
                                }
                              >
                                Merge &amp; delete worktree
                              </button>
                              <label className={styles.mergeCheckboxRow}>
                                <input
                                  type="checkbox"
                                  checked={mergeDeleteBranch}
                                  onChange={(e) => setMergeDeleteBranch(e.target.checked)}
                                />
                                <span>Delete local branch</span>
                              </label>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                {(() => {
                  const branchSwitchDisabled = Boolean(gitBusy || sessionRunning || cwdMissing);
                  return (
                    <div className={styles.branchAnchor}>
                      <button
                        type="button"
                        className="dsh-chip mono"
                        data-on={String(branchMenuOpen)}
                        disabled={branchSwitchDisabled}
                        style={{ height: 23, fontSize: 11, maxWidth: 160 }}
                        title={
                          sessionRunning
                            ? 'Cannot switch branch while a session is running'
                            : cwdMissing
                              ? 'Working directory no longer exists'
                              : 'Switch or create Git branch'
                        }
                        onClick={() => {
                          setMergeMenuOpen(false);
                          setMergeDirtyCount(null);
                          setBranchMenuOpen((v) => !v);
                        }}
                      >
                        <GitBranchIcon size={11} />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {branch || (worktreePath ? 'Worktree' : 'Branch')}
                        </span>
                      </button>
                      {branchMenuOpen && (
                        <div className={styles.branchMenu}>
                          <div className={`${styles.branchList} dsh-scroll`}>
                            {branches.length === 0 ? (
                              <div style={{ padding: '6px 8px', fontSize: 11, color: 'var(--ink-tertiary)' }}>
                                No branches found
                              </div>
                            ) : (
                              branches.map((b) => {
                                const inOtherWorktree = Boolean(b.checkedOutWorktree);
                                return (
                                  <button
                                    key={b.name}
                                    type="button"
                                    className={styles.branchItem}
                                    data-current={String(b.current)}
                                    data-in-worktree={String(inOtherWorktree)}
                                    disabled={branchSwitchDisabled || b.current || inOtherWorktree}
                                    title={inOtherWorktree ? `Checked out in ${b.checkedOutWorktree}` : undefined}
                                    onClick={() => void runCheckout(b.name, false)}
                                  >
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {b.name}
                                    </span>
                                    {b.current ? (
                                      <CheckIcon size={11.5} />
                                    ) : inOtherWorktree ? (
                                      <span className={styles.branchWorktreeTag}>in worktree</span>
                                    ) : null}
                                  </button>
                                );
                              })
                            )}
                          </div>
                          <div className={styles.branchCreateRow}>
                            <input
                              type="text"
                              className="dsh-input mono"
                              style={{ flex: 1, height: 24, fontSize: 11 }}
                              placeholder="New branch…"
                              disabled={branchSwitchDisabled}
                              value={newBranchName}
                              onChange={(e) => setNewBranchName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && newBranchName.trim() && !branchSwitchDisabled) {
                                  void runCheckout(newBranchName, true);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="dsh-primary-btn"
                              style={{ height: 24, fontSize: 11, padding: '0 8px' }}
                              disabled={branchSwitchDisabled || !newBranchName.trim()}
                              onClick={() => void runCheckout(newBranchName, true)}
                            >
                              Create
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}
          </>
        )}

        {activeTab === 'files' && (
          <>
            {openTabs.length > 0 && (
              <div className={`${styles.editorTabBar} dsh-scroll`} role="tablist" aria-label="Open files">
                {openTabs.map((t) => {
                  const isActive = t.path === activeFilePath;
                  const isDirty = t.content !== t.savedContent;
                  const label = t.path.split('/').pop() || t.path;
                  return (
                    <div
                      key={t.path}
                      role="tab"
                      aria-selected={isActive}
                      className={styles.editorTab}
                      data-active={String(isActive)}
                      title={t.path}
                      onClick={() => setActiveFilePath(t.path)}
                    >
                      <span>{label}</span>
                      {isDirty && <span className={styles.editorTabDirty} title="Unsaved changes" />}
                      <button
                        type="button"
                        className={styles.editorTabClose}
                        aria-label={`Close ${label}`}
                        title={`Close ${label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          closeFileTab(t.path);
                        }}
                      >
                        <CloseIcon size={10} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {!activeFileTab ? (
              <>
                <div className={styles.searchBar}>
                  <SearchIcon size={13} />
                  <input
                    type="text"
                    className="dsh-input"
                    style={{ flex: 1, border: 0, background: 'transparent', padding: 0 }}
                    placeholder="Search project with docsearch…"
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
                    <div className={styles.emptyPane}>No active workspace.</div>
                  ) : searchHits !== null ? (
                    searchHits.length === 0 ? (
                      <div className={styles.emptyPane}>No docsearch matches.</div>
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
                <Suspense fallback={<div className={styles.emptyPane}>Loading editor…</div>}>
                  <CodeEditor
                    path={activeFileTab.path}
                    value={activeFileTab.content}
                    theme={theme}
                    onChange={updateActiveFileContent}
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
                  <div className={styles.hubSectionLabel}>Compiler Checks</div>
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
                            ? 'Checking changes…'
                            : diagnostics.length === 0
                              ? 'No issues found'
                              : `${checkErrors} ${checkErrors === 1 ? 'error' : 'errors'}${checkWarnings > 0 ? `, ${checkWarnings} ${checkWarnings === 1 ? 'warning' : 'warnings'}` : ''}`}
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
                                  title="Open file in editor"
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
                  No subagents or background jobs in this session.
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
                                title="Click for live transcript and steer"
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
                                      {job.tail || 'No transcript recorded yet.'}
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
                                    Hub mailbox: {hubMessages.length} {hubMessages.length === 1 ? 'message' : 'messages'}
                                  </div>
                                )}
                                {active && (
                                  <div className={styles.steerRow}>
                                    <input
                                      type="text"
                                      className="dsh-input"
                                      style={{ flex: 1, height: 26, fontSize: 11.5 }}
                                      placeholder={`Send message / steer to ${job.id}…`}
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
                                      Send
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
                      <div className={styles.hubSectionLabel}>Background Jobs ({bashJobs.length})</div>
                      {bashJobs.map((job) => {
                        const expanded = Boolean(expandedBashJobs[job.id]);
                        const toggleJob = () =>
                          setExpandedBashJobs((prev) => ({ ...prev, [job.id]: !prev[job.id] }));
                        return (
                          <div key={job.id} className={styles.jobCard}>
                            <div
                              className={styles.jobTop}
                              role="button"
                              tabIndex={0}
                              aria-expanded={expanded}
                              style={{ cursor: 'pointer' }}
                              onClick={toggleJob}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  toggleJob();
                                }
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                                <span
                                  style={{
                                    fontSize: 10,
                                    color: 'var(--ink-tertiary)',
                                    width: 10,
                                    flex: 'none',
                                    textAlign: 'center',
                                  }}
                                >
                                  {expanded ? '▾' : '▸'}
                                </span>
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
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onKillJob(job.id);
                                  }}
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
                            {expanded && job.tail && (
                              <pre className={`${styles.jobTail} dsh-scroll`}>{job.tail}</pre>
                            )}
                          </div>
                        );
                      })}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {activeTab === 'workflow' && (() => {
          const planData = workflow?.plan;
          const goalData = workflow?.goal;
          const teamworkData = workflow?.teamwork;
          const swarmData = workflow?.swarm;

          const hasPlanData = Boolean(
            planData && (planData.title || (planData.steps?.length ?? 0) > 0 || planData.markdown),
          );
          const isPlanActive = Boolean(
            hasPlanData && (planData?.active || planData?.executing || planData?.awaitApprove),
          );
          const hasGoalData = Boolean(
            goalData && (goalData.active || goalData.objective || (goalData.criteria?.length ?? 0) > 0),
          );
          const isGoalActive = Boolean(hasGoalData && goalData?.active);
          const hasTeamworkData = Boolean(
            teamworkData &&
              (teamworkData.active ||
                teamworkData.originalObjective ||
                teamworkData.objective ||
                (teamworkData.tasks?.length ?? 0) > 0 ||
                (teamworkData.boardNotes?.length ?? 0) > 0),
          );
          const isTeamworkActive = Boolean(hasTeamworkData && teamworkData?.active);
          const hasSwarmData = Boolean(
            swarmData &&
              (swarmData.active ||
                swarmData.originalObjective ||
                swarmData.objective ||
                (swarmData.units?.length ?? 0) > 0 ||
                swarmData.synthesisMarkdown ||
                swarmData.synthesisPath ||
                (swarmData.boardNotes?.length ?? 0) > 0),
          );
          const isSwarmActive = Boolean(hasSwarmData && swarmData?.active);

          const planSteps = planData?.steps ?? [];
          const planDoneCount = planSteps.filter((st) => st.completed).length;
          const planTotalCount = planSteps.length;

          const twTasks = teamworkData?.tasks ?? [];
          const twDoneCount = twTasks.filter((t) => t.status === 'done').length;

          const swUnits = swarmData?.units ?? [];
          const swDoneCount = swUnits.filter((u) => u.status === 'done').length;

          const rawActiveTabs: { id: WorkflowKind; label: string; count?: string }[] = [];
          if (isPlanActive) {
            rawActiveTabs.push({
              id: 'plan',
              label: 'Plan',
              count: planTotalCount > 0 ? `${planDoneCount}/${planTotalCount}` : undefined,
            });
          }
          if (isGoalActive && goalData) {
            rawActiveTabs.push({
              id: 'goal',
              label: 'Goal',
              count: `${goalData.round}/${goalData.maxRounds}`,
            });
          }
          if (isTeamworkActive) {
            rawActiveTabs.push({
              id: 'teamwork',
              label: 'Teamwork',
              count: twTasks.length > 0 ? `${twDoneCount}/${twTasks.length}` : undefined,
            });
          }
          if (isSwarmActive) {
            rawActiveTabs.push({
              id: 'swarm',
              label: 'Swarm',
              count: swUnits.length > 0 ? `${swDoneCount}/${swUnits.length}` : undefined,
            });
          }

          const activeTabs = [...rawActiveTabs].sort((a, b) => {
            if (a.id === workflow?.activeMode) return -1;
            if (b.id === workflow?.activeMode) return 1;
            return 0;
          });
          const activeTabIds = activeTabs.map((t) => t.id);

          const allHistoryItems: WorkflowHistoryEntry[] = [];
          if (hasPlanData && !isPlanActive && planData) {
            allHistoryItems.push({
              kind: 'plan',
              title: planData.title ? `Plan: ${planData.title}` : 'Plan',
              badge: 'Saved',
              countLabel: planTotalCount > 0 ? `${planDoneCount}/${planTotalCount} steps` : undefined,
              signature: `${planData.title ?? ''}|${planTotalCount}|${planDoneCount}|${planData.markdown?.length ?? 0}|${planData.artifactPath ?? ''}`,
            });
          }
          if (hasGoalData && !isGoalActive && goalData) {
            allHistoryItems.push({
              kind: 'goal',
              title: 'Goal',
              subtitle: goalData.objective,
              badge: goalData.verifierStatus ? `Verifier: ${goalData.verifierStatus}` : 'Stopped',
              countLabel: `Round ${goalData.round}/${goalData.maxRounds}`,
              signature: `${goalData.objective ?? ''}|${goalData.round}|${goalData.maxRounds}|${goalData.verifierStatus ?? ''}`,
            });
          }
          if (hasTeamworkData && !isTeamworkActive && teamworkData) {
            const twAllDone = twTasks.length > 0 && twDoneCount === twTasks.length;
            const twObj = teamworkData.originalObjective || teamworkData.objective;
            allHistoryItems.push({
              kind: 'teamwork',
              title: 'Teamwork Board',
              subtitle: twObj,
              badge: twAllDone ? 'Completed' : 'Stopped',
              countLabel: twTasks.length > 0 ? `${twDoneCount}/${twTasks.length} tasks` : undefined,
              signature: `${twObj ?? ''}|${twTasks.length}|${twDoneCount}|${teamworkData.boardNotes?.length ?? 0}`,
            });
          }
          if (hasSwarmData && !isSwarmActive && swarmData) {
            const swFailed = swUnits.filter((u) => u.status === 'failed').length;
            const swPending = swUnits.filter((u) => u.status === 'pending').length;
            const swRunning = swUnits.filter((u) => u.status === 'running').length;
            const swObj = swarmData.originalObjective || swarmData.objective;
            allHistoryItems.push({
              kind: 'swarm',
              title: 'Swarm',
              subtitle: swObj,
              badge:
                swPending > 0 || swRunning > 0
                  ? 'stopped'
                  : swFailed > 0
                    ? 'failed'
                    : 'completed',
              countLabel: swUnits.length > 0 ? `${swDoneCount}/${swUnits.length} units` : undefined,
              signature: `${swObj ?? ''}|${swUnits.length}|${swDoneCount}|${swFailed}|${swarmData.synthesisPath ?? ''}|${swarmData.boardNotes?.length ?? 0}`,
            });
          }

          const visibleHistoryItems = allHistoryItems.filter(
            (item) => wfDismissedHistory[item.kind] !== item.signature,
          );
          const dismissedHistoryCount = allHistoryItems.length - visibleHistoryItems.length;

          const resolvedSubTab: WorkflowSubTab =
            wfSubTab === 'start'
              ? 'start'
              : wfSubTab === 'history'
                ? 'history'
                : wfSubTab && activeTabIds.includes(wfSubTab)
                  ? wfSubTab
                  : activeTabIds.length > 0
                    ? activeTabIds[0]
                    : visibleHistoryItems.length > 0 || dismissedHistoryCount > 0
                      ? 'history'
                      : 'start';

          const dismissHistoryEntry = (entry: WorkflowHistoryEntry) => {
            setWfDismissedHistory((prev) => ({ ...prev, [entry.kind]: entry.signature }));
            if (wfHistoryDetail === entry.kind) {
              setWfHistoryDetail(null);
            }
          };

          const clearAllHistory = () => {
            setWfDismissedHistory((prev) => {
              const next = { ...prev };
              for (const item of allHistoryItems) {
                next[item.kind] = item.signature;
              }
              return next;
            });
            setWfHistoryDetail(null);
          };

          const renderPlanCard = (plan: PlanSnapshot) => {
            const steps = plan.steps ?? [];
            const hasSteps = steps.length > 0;
            const hasDoc = Boolean(planHtml);
            const doneCount = steps.filter((st) => st.completed).length;
            const totalSteps = steps.length;
            const effectivePlanView: 'steps' | 'doc' =
              hasSteps && hasDoc ? planSubView : hasDoc ? 'doc' : 'steps';
            const hiddenCount = Math.max(0, totalSteps - VISIBLE_PLAN_STEPS);
            const displayedSteps =
              planShowAllSteps || hiddenCount === 0 ? steps : steps.slice(0, VISIBLE_PLAN_STEPS);
            const pct = totalSteps > 0 ? Math.round((doneCount / totalSteps) * 100) : 0;

            return (
              <div className={styles.wfCard}>
                <div className={styles.wfCardHead}>
                  <span className={styles.wfTitle}>
                    Plan{plan.title ? `: ${plan.title}` : ''}
                  </span>
                  <span className={styles.hubBadge}>
                    {plan.executing
                      ? 'Executing'
                      : plan.awaitApprove
                        ? 'Awaiting approval'
                        : plan.active
                          ? 'Read-only'
                          : 'Saved'}
                  </span>
                </div>

                {(hasSteps || hasDoc) && (
                  <div className={styles.wfSegBar}>
                    {hasSteps && hasDoc ? (
                      <div className={styles.wfSegRow}>
                        <button
                          type="button"
                          className={styles.wfSegBtn}
                          data-active={String(effectivePlanView === 'steps')}
                          aria-pressed={effectivePlanView === 'steps'}
                          onClick={() => setPlanSubView('steps')}
                        >
                          Steps ({doneCount}/{totalSteps})
                        </button>
                        <button
                          type="button"
                          className={styles.wfSegBtn}
                          data-active={String(effectivePlanView === 'doc')}
                          aria-pressed={effectivePlanView === 'doc'}
                          onClick={() => setPlanSubView('doc')}
                        >
                          Document
                        </button>
                      </div>
                    ) : hasSteps ? (
                      <span className="mono" style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                        {doneCount}/{totalSteps} steps
                      </span>
                    ) : (
                      <span className="mono" style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                        Document
                      </span>
                    )}
                    {hasDoc && (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11 }}
                        onClick={() => setPlanModalOpen(true)}
                      >
                        Fullscreen
                      </button>
                    )}
                  </div>
                )}

                {hasSteps && (
                  <div className={styles.wfProgressTrack}>
                    <div className={styles.wfProgressFill} style={{ width: `${pct}%` }} />
                  </div>
                )}

                {hasSteps && effectivePlanView === 'steps' && (
                  <div className={styles.wfList}>
                    {displayedSteps.map((st) => (
                      <div key={st.step} className={styles.wfRow}>
                        <span
                          className="mono"
                          style={{
                            color: st.completed ? 'var(--green)' : 'var(--ink-tertiary)',
                            whiteSpace: 'nowrap',
                            flexShrink: 0,
                          }}
                        >
                          {st.completed ? '[x]' : '[ ]'}
                        </span>
                        <span style={{ textDecoration: st.completed ? 'line-through' : undefined }}>
                          {st.step}. {st.text}
                        </span>
                      </div>
                    ))}
                    {hiddenCount > 0 && (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11, alignSelf: 'flex-start', marginTop: 2 }}
                        onClick={() => setPlanShowAllSteps((prev) => !prev)}
                      >
                        {planShowAllSteps ? 'Show less' : `Show all ${totalSteps} (+${hiddenCount})`}
                      </button>
                    )}
                  </div>
                )}

                {hasDoc && effectivePlanView === 'doc' && (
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

                {(plan.active || plan.awaitApprove) && (
                  <div className={styles.wfBtnRow}>
                    <button
                      type="button"
                      className="dsh-primary-btn"
                      style={{ height: 24, fontSize: 11.5 }}
                      onClick={() => onWorkflowAction('plan_approve')}
                    >
                      Execute
                    </button>
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 24, fontSize: 11.5 }}
                      onClick={() => onWorkflowAction('plan_execute_goal')}
                    >
                      As /goal
                    </button>
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 24, fontSize: 11.5 }}
                      onClick={() => onWorkflowAction('plan_execute_teamwork')}
                    >
                      As /teamwork
                    </button>
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 24, fontSize: 11.5 }}
                      onClick={() => onWorkflowAction('plan_execute_swarm')}
                    >
                      As /swarm
                    </button>
                    <button
                      type="button"
                      className="dsh-chip"
                      style={{ height: 24, fontSize: 11.5, color: 'var(--red)' }}
                      onClick={() => onWorkflowAction('plan_exit')}
                    >
                      Exit
                    </button>
                  </div>
                )}
              </div>
            );
          };

          const renderGoalCard = (goal: GoalSnapshot) => (
            <div className={styles.wfCard}>
              <div className={styles.wfCardHead}>
                <span className={styles.wfTitle}>Goal</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className={styles.hubBadge}>
                    Round {goal.round}/{goal.maxRounds}
                  </span>
                  {goal.active && (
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
              {goal.objective && (
                <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                  {goal.objective}
                </div>
              )}
              <div className={styles.wfProgressTrack}>
                <div
                  className={styles.wfProgressFill}
                  style={{
                    width: `${Math.min(100, Math.round((goal.round / Math.max(1, goal.maxRounds)) * 100))}%`,
                  }}
                />
              </div>
              {(goal.criteria?.length ?? 0) > 0 && (
                <div className={styles.wfList}>
                  {(goal.criteria ?? []).map((cr) => (
                    <div key={cr.id} className={styles.wfRow}>
                      <span
                        className="mono"
                        style={{
                          color: cr.done ? 'var(--green)' : 'var(--ink-tertiary)',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                        }}
                      >
                        {cr.done ? '[x]' : '[ ]'}
                      </span>
                      <span>{cr.text}</span>
                    </div>
                  ))}
                </div>
              )}
              {goal.verifierStatus && (
                <div className={styles.hubMetaRow}>
                  <span className={styles.hubBadge}>Verifier: {goal.verifierStatus}</span>
                  {goal.verifierSummary && <span>{goal.verifierSummary}</span>}
                </div>
              )}
            </div>
          );

          const renderTeamworkCard = (tw: TeamworkSnapshot) => {
            const tasks = tw.tasks ?? [];
            const total = tasks.length;
            const doneCount = tasks.filter((t) => t.status === 'done').length;
            const activeCount = tasks.filter((t) => t.status === 'in_progress').length;
            const reviewCount = tasks.filter((t) => t.status === 'review').length;
            const blockedCount = tasks.filter((t) => t.status === 'blocked').length;
            const pctDone = total > 0 ? (doneCount / total) * 100 : 0;
            const pctActive = total > 0 ? ((activeCount + reviewCount) / total) * 100 : 0;
            const pctBlocked = total > 0 ? (blockedCount / total) * 100 : 0;
            const visibleTasks = tasks.filter((t) => {
              if (teamFilter === 'all') return true;
              if (teamFilter === 'active') return t.status === 'in_progress' || t.status === 'pending' || t.status === 'blocked';
              if (teamFilter === 'review') return t.status === 'review';
              return t.status === 'done';
            });

            const teamAgents = jobs.filter((j) => j.kind === 'subagent');
            const botActors = teamAgents.length > 0
              ? teamAgents.map((j) => ({
                  id: j.id,
                  role: (j.agentType || j.role || 'worker').toLowerCase(),
                  label: j.role || j.agentType || j.id,
                  sub: j.stateDetail || j.status,
                  state: j.status === 'running' ? 'working' : j.status === 'done' ? 'done' : j.status === 'failed' ? 'failed' : 'idle',
                }))
              : tw.orchestratorId
                ? [{
                    id: tw.orchestratorId,
                    role: 'orchestrator',
                    label: 'Orchestrator',
                    sub: tw.active ? 'Coordinating team' : 'Stopped',
                    state: tw.active ? 'working' : 'idle',
                  }]
                : [];

            const boardNotes: BoardNote[] = tw.boardNotes ?? [];
            const submitTeamNote = (e: React.FormEvent) => {
              e.preventDefault();
              const body = boardDraft.trim();
              if (!body) return;
              onWorkflowAction('board_post', { kind: 'user', topic: 'Direction', body });
              setBoardDraft('');
            };

            return (
              <div className={styles.wfCard}>
                <div className={styles.wfCardHead}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className={styles.wfTitle}>Teamwork Board</span>
                    {tw.orchestratorId && (
                      <span className={styles.hubBadge}>{tw.orchestratorId}</span>
                    )}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {tw.active && (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11 }}
                        title="Send wake-up nudge to Orchestrator"
                        onClick={() => onWorkflowAction('teamwork_nudge')}
                      >
                        Nudge
                      </button>
                    )}
                    {tw.active && (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                        onClick={() => onWorkflowAction('teamwork_stop')}
                      >
                        Stop team
                      </button>
                    )}
                  </div>
                </div>

                {(tw.originalObjective || tw.objective) && (
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                    {tw.originalObjective || tw.objective}
                  </div>
                )}

                {/* 3D µ-Bot Live Agent Stage */}
                {botActors.length > 0 && (
                  <div className={styles.botStage} aria-label="Active teamwork agents">
                    {botActors.map((a) => (
                      <div
                        key={a.id}
                        className={styles.botCard}
                        data-role={a.role}
                        data-status={a.state}
                      >
                        <div className={styles.botSpriteWrap}>
                          <img
                            src={muBotImg}
                            alt=""
                            className={`${styles.botSprite} ${a.state === 'working' ? styles.botSpriteWorking : ''}`}
                          />
                          <span className={styles.botStatusDot} data-state={a.state} />
                        </div>
                        <div className={styles.botInfo}>
                          <span className={styles.botName}>{a.label}</span>
                          <span className={styles.botSub}>{a.sub}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {total > 0 && (
                  <>
                    <div
                      className={styles.swarmProgressTrack}
                      role="progressbar"
                      aria-label={`Teamwork progress: ${doneCount} of ${total} tasks done`}
                      aria-valuemin={0}
                      aria-valuemax={total}
                      aria-valuenow={doneCount}
                    >
                      <div className={styles.swarmSegDone} style={{ width: `${pctDone}%` }} />
                      <div className={styles.swarmSegRunning} style={{ width: `${pctActive}%` }} />
                      <div className={styles.swarmSegFailed} style={{ width: `${pctBlocked}%` }} />
                    </div>
                    <div className={styles.swarmCountsRow}>
                      <span>
                        {doneCount}/{total} done · {activeCount} active · {reviewCount} review
                        {blockedCount > 0 ? ` · ${blockedCount} blocked` : ''}
                      </span>
                      {(tw.restarts ?? 0) > 0 && <span>restarts: {tw.restarts}</span>}
                    </div>
                    <div className={styles.swarmFilterRow}>
                      {([
                        ['all', `All (${total})`],
                        ['active', `Active (${total - doneCount - reviewCount})`],
                        ['review', `Review (${reviewCount})`],
                        ['done', `Done (${doneCount})`],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          className="dsh-chip"
                          data-on={String(teamFilter === key)}
                          aria-pressed={teamFilter === key}
                          style={{ height: 21, fontSize: 10.5 }}
                          onClick={() => setTeamFilter(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                <div className={styles.swarmUnitList}>
                  {total === 0 ? (
                    <div style={{ padding: '8px 10px', fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                      Orchestrator is creating tasks on the board…
                    </div>
                  ) : visibleTasks.length === 0 ? (
                    <div style={{ padding: '8px 10px', fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                      No {teamFilter} tasks.
                    </div>
                  ) : (
                    visibleTasks.map((t) => {
                      const expanded = Boolean(expandedTeamTasks[t.id]);
                      const dotClass =
                        t.status === 'done'
                          ? styles.swarmDotDone
                          : t.status === 'in_progress' || t.status === 'review'
                            ? styles.swarmDotRunning
                            : t.status === 'blocked'
                              ? styles.swarmDotFailed
                              : styles.swarmDotPending;
                      return (
                        <div key={t.id} className={styles.swarmUnitItem}>
                          <button
                            type="button"
                            className={styles.swarmUnitHead}
                            aria-expanded={expanded}
                            onClick={() =>
                              setExpandedTeamTasks((prev) => ({
                                ...prev,
                                [t.id]: !prev[t.id],
                              }))
                            }
                          >
                            <div className={styles.swarmUnitTop}>
                              <div className={styles.swarmUnitIdent}>
                                <span className={`${styles.swarmDot} ${dotClass}`} />
                                <span className="mono" style={{ color: 'var(--ink-tertiary)' }}>{t.id}</span>
                                <span className={styles.swarmUnitTitle}>{t.title}</span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                                <span className={styles.hubBadge}>{t.status}</span>
                                <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-tertiary)' }}>
                                  {expanded ? '▾' : '▸'}
                                </span>
                              </div>
                            </div>
                            {(t.role || t.assignee || t.worktreeBranch) && (
                              <div className={styles.hubMetaRow}>
                                {t.role && <span>{t.role}</span>}
                                {t.assignee && <span className="mono">@{t.assignee}</span>}
                                {t.worktreeBranch && <span className="mono">{t.worktreeBranch}</span>}
                              </div>
                            )}
                          </button>
                          {expanded && (
                            <div className={styles.swarmUnitDetail}>
                              {t.description && (
                                <div style={{ fontSize: 11.5, color: 'var(--ink-secondary)', whiteSpace: 'pre-wrap' }}>
                                  {t.description}
                                </div>
                              )}
                              {t.notes && (
                                <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)', whiteSpace: 'pre-wrap' }}>
                                  {t.notes}
                                </div>
                              )}
                              {t.dependsOn && t.dependsOn.length > 0 && (
                                <div className={styles.hubMetaRow}>
                                  <span>depends on:</span>
                                  <span className="mono">{t.dependsOn.join(', ')}</span>
                                </div>
                              )}
                              {!t.description && !t.notes && !(t.dependsOn && t.dependsOn.length > 0) && (
                                <div style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                                  No additional notes yet.
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Always-visible Shared Agent Communication Board */}
                <div className={styles.sharedBoard}>
                  <div className={styles.sharedBoardHead}>
                    <span className={styles.sharedBoardTitle}>Shared Agent Board</span>
                    <span className={styles.hubBadge}>{boardNotes.length}</span>
                  </div>
                  <div className={`${styles.sharedBoardFeed} dsh-scroll`}>
                    {boardNotes.length === 0 ? (
                      <div style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                        Agents share findings, API contracts, and warnings here.
                      </div>
                    ) : (
                      boardNotes.map((n) => (
                        <div key={n.id} className={styles.boardNote} data-kind={n.kind}>
                          <div className={styles.boardNoteTop}>
                            <span className={styles.boardNoteKind}>{n.kind}</span>
                            <span className={styles.boardNoteTopic}>{n.topic}</span>
                            <span className={`${styles.boardNoteAuthor} mono`}>@{n.author}</span>
                          </div>
                          <div className={styles.boardNoteBody}>{n.body}</div>
                        </div>
                      ))
                    )}
                  </div>
                  {tw.active && (
                    <form className={styles.boardPostForm} onSubmit={submitTeamNote}>
                      <input
                        type="text"
                        className={styles.boardPostInput}
                        placeholder="Post direction or note to agents…"
                        value={boardDraft}
                        onChange={(e) => setBoardDraft(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="dsh-chip"
                        style={{ height: 26, fontSize: 11 }}
                        disabled={!boardDraft.trim()}
                      >
                        Post
                      </button>
                    </form>
                  )}
                </div>
              </div>
            );
          };

          const renderSwarmCard = (sw: SwarmSnapshot) => {
            const units = sw.units ?? [];
            const total = units.length;
            const doneCount = units.filter((u) => u.status === 'done').length;
            const runningCount = units.filter((u) => u.status === 'running').length;
            const failedCount = units.filter((u) => u.status === 'failed').length;
            const pendingCount = units.filter((u) => u.status === 'pending').length;
            const pctDone = total > 0 ? (doneCount / total) * 100 : 0;
            const pctRunning = total > 0 ? (runningCount / total) * 100 : 0;
            const pctFailed = total > 0 ? (failedCount / total) * 100 : 0;
            const visibleUnits = units.filter((u) => swarmFilter === 'all' || u.status === swarmFilter);
            const maxConc = sw.maxConcurrent || 6;
            const statusBadge = sw.active
              ? `${runningCount}/${maxConc} slots`
              : pendingCount > 0 || runningCount > 0
                ? 'stopped'
                : failedCount > 0
                  ? 'failed'
                  : 'completed';
            const swarmBoardNotes: BoardNote[] = sw.boardNotes ?? [];
            const stageUnits = [...units]
              .sort((a, b) => {
                const order: Record<string, number> = { running: 0, failed: 1, pending: 2, done: 3 };
                return (order[a.status] ?? 4) - (order[b.status] ?? 4);
              })
              .slice(0, 6);
            const submitSwarmNote = (e: React.FormEvent) => {
              e.preventDefault();
              const body = boardDraft.trim();
              if (!body) return;
              onWorkflowAction('board_post', { kind: 'user', topic: 'Direction', body });
              setBoardDraft('');
            };

            return (
              <div className={styles.wfCard}>
                <div className={styles.wfCardHead}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className={styles.wfTitle}>Swarm</span>
                    <span className={styles.hubBadge}>{statusBadge}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {failedCount > 0 && (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11, color: 'var(--amber, var(--accent))' }}
                        onClick={() => onWorkflowAction('swarm_retry_failed')}
                      >
                        Retry Failed ({failedCount})
                      </button>
                    )}
                    {sw.active && (
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                        onClick={() => onWorkflowAction('swarm_stop')}
                      >
                        Stop
                      </button>
                    )}
                  </div>
                </div>

                {(sw.originalObjective || sw.objective) && (
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                    {sw.originalObjective || sw.objective}
                  </div>
                )}

                {/* Interactive 3D µ-Bot Swarm Stage */}
                {stageUnits.length > 0 && (
                  <div className={styles.botStage} role="group" aria-label="Swarm agents">
                    {stageUnits.map((u) => {
                      const state =
                        u.status === 'running'
                          ? 'working'
                          : u.status === 'done'
                            ? 'done'
                            : u.status === 'failed'
                              ? 'failed'
                              : 'idle';
                      return (
                        <button
                          key={u.id}
                          type="button"
                          className={`${styles.botCard} ${styles.botCardInteractive}`}
                          data-role={(u.typeName || 'research').toLowerCase()}
                          data-status={state}
                          data-active={String(Boolean(expandedSwarmUnits[u.id]))}
                          aria-label={`Inspect swarm worker ${u.id} (${u.status})`}
                          title={`${u.id}: ${u.title} (${u.status})`}
                          onClick={() => {
                            setSwarmFilter('all');
                            setExpandedSwarmUnits((prev) => ({
                              ...prev,
                              [u.id]: true,
                            }));
                          }}
                        >
                          <div className={styles.botSpriteWrap}>
                            <img
                              src={muBotImg}
                              alt=""
                              className={`${styles.botSprite} ${state === 'working' ? styles.botSpriteWorking : ''}`}
                            />
                            <span className={styles.botStatusDot} data-state={state} />
                          </div>
                          <div className={styles.botInfo}>
                            <span className={styles.botName}>{u.id} · {u.title}</span>
                            <span className={styles.botSub}>{u.typeName || 'worker'} · {u.status}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {total > 0 && (
                  <>
                    <div
                      className={styles.swarmProgressTrack}
                      role="progressbar"
                      aria-label={`Swarm progress: ${doneCount} of ${total} units done`}
                      aria-valuemin={0}
                      aria-valuemax={total}
                      aria-valuenow={doneCount}
                    >
                      <div className={styles.swarmSegDone} style={{ width: `${pctDone}%` }} />
                      <div className={styles.swarmSegRunning} style={{ width: `${pctRunning}%` }} />
                      <div className={styles.swarmSegFailed} style={{ width: `${pctFailed}%` }} />
                    </div>
                    <div className={styles.swarmCountsRow}>
                      <span>
                        {doneCount}/{total} done · {runningCount} running · {pendingCount} pending
                        {failedCount > 0 ? ` · ${failedCount} failed` : ''}
                      </span>
                      {typeof sw.maxRetries === 'number' && <span>max retries: {sw.maxRetries}</span>}
                    </div>
                  </>
                )}

                {(sw.synthesisMarkdown || sw.synthesisPath) && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <button
                      type="button"
                      className={styles.swarmSynthesisToggle}
                      aria-expanded={swarmSynthesisOpen}
                      onClick={() => setSwarmSynthesisOpen((prev) => !prev)}
                    >
                      <span style={{ fontWeight: 500, color: 'var(--green)' }}>
                        SWARM_SYNTHESIS.md
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                        {swarmSynthesisOpen ? 'Hide' : 'Show'}
                      </span>
                    </button>
                    {swarmSynthesisOpen && (
                      swarmSynthesisHtml ? (
                        <div
                          className={`${styles.wfMarkdown} dsh-markdown dsh-markdown-compact dsh-scroll`}
                          onClick={(e) =>
                            handleRenderedMarkdownClick(e, (file) => {
                              onSelectTab('files');
                              void loadFile(file);
                            })
                          }
                          dangerouslySetInnerHTML={{ __html: swarmSynthesisHtml }}
                        />
                      ) : (
                        <div className={styles.wfMarkdown} style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                          Saved at <span className="mono">{sw.synthesisPath}</span>
                        </div>
                      )
                    )}
                  </div>
                )}

                {total === 0 ? (
                  <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                    Waiting for swarm_dispatch work units…
                  </div>
                ) : (
                  <>
                    <div className={styles.swarmFilterRow}>
                      {([
                        ['all', `All (${total})`],
                        ['running', `Running (${runningCount})`],
                        ['done', `Done (${doneCount})`],
                        ['failed', `Failed (${failedCount})`],
                        ['pending', `Pending (${pendingCount})`],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          className="dsh-chip"
                          data-on={String(swarmFilter === key)}
                          aria-pressed={swarmFilter === key}
                          style={{ height: 21, fontSize: 10.5 }}
                          onClick={() => setSwarmFilter(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <div className={styles.swarmUnitList}>
                      {visibleUnits.length === 0 ? (
                        <div style={{ padding: '8px 10px', fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                          No {swarmFilter} units.
                        </div>
                      ) : (
                        visibleUnits.map((u) => {
                          const expanded = Boolean(expandedSwarmUnits[u.id]);
                          const dotClass =
                            u.status === 'done'
                              ? styles.swarmDotDone
                              : u.status === 'running'
                                ? styles.swarmDotRunning
                                : u.status === 'failed'
                                  ? styles.swarmDotFailed
                                  : styles.swarmDotPending;
                          const fallbackPreview =
                            u.status === 'done'
                              ? 'Completed'
                              : u.status === 'failed'
                                ? 'Failed'
                                : u.status === 'running'
                                  ? 'Running…'
                                  : 'Queued';
                          const preview = u.error || u.summary || fallbackPreview;
                          const emptyDetailText =
                            u.status === 'done'
                              ? 'Unit completed without a text summary.'
                              : u.status === 'failed'
                                ? 'Unit failed without an error message.'
                                : u.status === 'running'
                                  ? 'Worker is still running…'
                                  : 'Queued for next available worker slot.';
                          return (
                            <div key={u.id} className={styles.swarmUnitItem}>
                              <button
                                type="button"
                                className={styles.swarmUnitHead}
                                aria-expanded={expanded}
                                onClick={() =>
                                  setExpandedSwarmUnits((prev) => ({
                                    ...prev,
                                    [u.id]: !prev[u.id],
                                  }))
                                }
                              >
                                <div className={styles.swarmUnitTop}>
                                  <div className={styles.swarmUnitIdent}>
                                    <span className={`${styles.swarmDot} ${dotClass}`} />
                                    <span className="mono" style={{ color: 'var(--ink-tertiary)' }}>{u.id}</span>
                                    <span className={styles.swarmUnitTitle}>{u.title}</span>
                                  </div>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                                    {u.typeName && <span className={styles.hubBadge}>{u.typeName}</span>}
                                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-tertiary)' }}>
                                      {expanded ? '▾' : '▸'}
                                    </span>
                                  </div>
                                </div>
                                <div
                                  className={styles.swarmUnitPreview}
                                  style={u.error ? { color: 'var(--red)' } : undefined}
                                >
                                  {preview}
                                </div>
                              </button>
                              {expanded && (
                                <div className={styles.swarmUnitDetail}>
                                  <div className={styles.hubMetaRow}>
                                    <span className={styles.hubBadge}>{u.status}</span>
                                    {u.workspace && <span className="mono">{u.workspace}</span>}
                                    {u.workerId && <span className="mono">@{u.workerId}</span>}
                                    {u.worktreeBranch && <span className="mono">{u.worktreeBranch}</span>}
                                    {(u.retries ?? 0) > 0 && (
                                      <span className="mono">retries: {u.retries}</span>
                                    )}
                                  </div>
                                  {(u.error || u.status === 'failed') && (
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                      <span style={{ fontSize: 11.5, color: 'var(--red)', wordBreak: 'break-word' }}>
                                        {u.error || 'Unit failed.'}
                                      </span>
                                      {u.status === 'failed' && (
                                        <button
                                          type="button"
                                          className="dsh-chip"
                                          style={{ height: 22, fontSize: 11, flex: 'none' }}
                                          onClick={() => onWorkflowAction('swarm_retry_failed', { unitId: u.id })}
                                        >
                                          Retry {u.id}
                                        </button>
                                      )}
                                    </div>
                                  )}
                                  {u.summary && (
                                    <pre className={`${styles.swarmUnitReport} dsh-scroll`}>{u.summary}</pre>
                                  )}
                                  {!u.summary && !u.error && u.status !== 'failed' && (
                                    <div style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                                      {emptyDetailText}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  </>
                )}

                {/* Always-visible Shared Agent Communication Board */}
                <div className={styles.sharedBoard}>
                  <div className={styles.sharedBoardHead}>
                    <span className={styles.sharedBoardTitle}>Shared Agent Board</span>
                    <span className={styles.hubBadge}>{swarmBoardNotes.length}</span>
                  </div>
                  <div className={`${styles.sharedBoardFeed} dsh-scroll`}>
                    {swarmBoardNotes.length === 0 ? (
                      <div style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                        Swarm workers share findings, API contracts, and warnings here.
                      </div>
                    ) : (
                      swarmBoardNotes.map((n) => (
                        <div key={n.id} className={styles.boardNote} data-kind={n.kind}>
                          <div className={styles.boardNoteTop}>
                            <span className={styles.boardNoteKind}>{n.kind}</span>
                            <span className={styles.boardNoteTopic}>{n.topic}</span>
                            <span className={`${styles.boardNoteAuthor} mono`}>@{n.author}</span>
                          </div>
                          <div className={styles.boardNoteBody}>{n.body}</div>
                        </div>
                      ))
                    )}
                  </div>
                  {sw.active && (
                    <form className={styles.boardPostForm} onSubmit={submitSwarmNote}>
                      <input
                        type="text"
                        className={styles.boardPostInput}
                        placeholder="Post note to swarm agents…"
                        value={boardDraft}
                        onChange={(e) => setBoardDraft(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="dsh-chip"
                        style={{ height: 26, fontSize: 11 }}
                        disabled={!boardDraft.trim()}
                      >
                        Post
                      </button>
                    </form>
                  )}
                </div>
              </div>
            );
          };

          const selectedHistoryEntry = wfHistoryDetail
            ? visibleHistoryItems.find((item) => item.kind === wfHistoryDetail) ?? null
            : null;

          return (
            <div className={`${styles.scrollBody} dsh-scroll`}>
              <div className={styles.wfWrap}>
                {/* Variant 2B Sub-Tab Navigation */}
                <div className={styles.wfSubTabBar}>
                  <div className={styles.wfSubTabScroll}>
                    {activeTabs.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        className={styles.wfSubTab}
                        data-active={String(resolvedSubTab === tab.id)}
                        aria-pressed={resolvedSubTab === tab.id}
                        onClick={() => {
                          setWfSubTab(tab.id);
                          setWfHistoryDetail(null);
                        }}
                      >
                        <span className="dot-live" />
                        <span>{tab.label}</span>
                        {tab.count && <span className={styles.wfSubTabCount}>{tab.count}</span>}
                      </button>
                    ))}
                    <button
                      type="button"
                      className={styles.wfSubTab}
                      data-active={String(resolvedSubTab === 'history')}
                      aria-pressed={resolvedSubTab === 'history'}
                      onClick={() => {
                        setWfSubTab('history');
                        setWfHistoryDetail(null);
                      }}
                    >
                      <span>History</span>
                      <span className={styles.wfSubTabCount}>({visibleHistoryItems.length})</span>
                    </button>
                  </div>
                  <div className={styles.wfSubTabActions}>
                    {workflow?.deepReasoning && (
                      <button
                        type="button"
                        className="dsh-chip"
                        data-on="true"
                        style={{ height: 24, fontSize: 10.5 }}
                        title="Deep Reasoning active — click to toggle"
                        onClick={() => onWorkflowAction('deep_toggle')}
                      >
                        Deep
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.wfSubTabPlus}
                      data-active={String(resolvedSubTab === 'start')}
                      aria-label="Start workflow"
                      aria-pressed={resolvedSubTab === 'start'}
                      title="Start workflow"
                      onClick={() => {
                        setWfSubTab((prev) => (prev === 'start' ? null : 'start'));
                        setWfHistoryDetail(null);
                      }}
                    >
                      +
                    </button>
                  </div>
                </div>

                {/* Active Tab Content */}
                {resolvedSubTab === 'plan' && planData && renderPlanCard(planData)}
                {resolvedSubTab === 'goal' && goalData && renderGoalCard(goalData)}
                {resolvedSubTab === 'teamwork' && teamworkData && renderTeamworkCard(teamworkData)}
                {resolvedSubTab === 'swarm' && swarmData && renderSwarmCard(swarmData)}

                {/* History Tab Content */}
                {resolvedSubTab === 'history' && (
                  selectedHistoryEntry ? (
                    <>
                      <div className={styles.wfSegBar}>
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11 }}
                          onClick={() => setWfHistoryDetail(null)}
                        >
                          ← Back to History
                        </button>
                        <button
                          type="button"
                          className="dsh-chip"
                          style={{ height: 22, fontSize: 11 }}
                          onClick={() => dismissHistoryEntry(selectedHistoryEntry)}
                        >
                          Remove
                        </button>
                      </div>
                      {selectedHistoryEntry.kind === 'plan' && planData && renderPlanCard(planData)}
                      {selectedHistoryEntry.kind === 'goal' && goalData && renderGoalCard(goalData)}
                      {selectedHistoryEntry.kind === 'teamwork' && teamworkData && renderTeamworkCard(teamworkData)}
                      {selectedHistoryEntry.kind === 'swarm' && swarmData && renderSwarmCard(swarmData)}
                    </>
                  ) : (
                    <div className={styles.wfCard}>
                      <div className={styles.wfCardHead}>
                        <span className={styles.wfTitle}>Workflow History</span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {dismissedHistoryCount > 0 && (
                            <button
                              type="button"
                              className="dsh-chip"
                              style={{ height: 22, fontSize: 11 }}
                              onClick={() => setWfDismissedHistory({})}
                            >
                              Restore ({dismissedHistoryCount})
                            </button>
                          )}
                          {visibleHistoryItems.length > 0 && (
                            <button
                              type="button"
                              className="dsh-chip"
                              style={{ height: 22, fontSize: 11 }}
                              onClick={clearAllHistory}
                            >
                              Clear history
                            </button>
                          )}
                        </div>
                      </div>
                      {visibleHistoryItems.length === 0 ? (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <span style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                            {dismissedHistoryCount > 0 ? 'History cleared.' : 'No workflow history.'}
                          </span>
                          <button
                            type="button"
                            className="dsh-chip"
                            style={{ height: 22, fontSize: 11 }}
                            onClick={() => setWfSubTab('start')}
                          >
                            Start workflow
                          </button>
                        </div>
                      ) : (
                        <div className={styles.wfHistList}>
                          {visibleHistoryItems.map((item) => (
                            <div key={item.kind} className={styles.wfHistRow}>
                              <div className={styles.wfHistMain}>
                                <div className={styles.wfHistTitle} title={item.title}>
                                  {item.title}
                                </div>
                                <div className={styles.wfHistMeta}>
                                  <span className={styles.hubBadge}>{item.badge}</span>
                                  {item.countLabel && <span>{item.countLabel}</span>}
                                  {item.subtitle && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span>{item.subtitle}</span>
                                    </>
                                  )}
                                </div>
                              </div>
                              <div className={styles.wfHistActions}>
                                {item.kind === 'plan' && Boolean(planHtml) && (
                                  <button
                                    type="button"
                                    className="dsh-chip"
                                    style={{ height: 22, fontSize: 11 }}
                                    onClick={() => setPlanModalOpen(true)}
                                  >
                                    Read
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="dsh-chip"
                                  style={{ height: 22, fontSize: 11 }}
                                  onClick={() => setWfHistoryDetail(item.kind)}
                                >
                                  Open
                                </button>
                                <button
                                  type="button"
                                  className={styles.wfIconDismiss}
                                  aria-label={`Remove ${item.title} from history`}
                                  title="Remove from history"
                                  onClick={() => dismissHistoryEntry(item)}
                                >
                                  ×
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                )}

                {/* + Start Workflows Launcher Grid */}
                {resolvedSubTab === 'start' && (
                  <div className={styles.wfCard}>
                    <div className={styles.wfCardHead}>
                      <span className={styles.wfTitle}>Start workflows</span>
                      <button
                        type="button"
                        className="dsh-chip"
                        data-on={String(Boolean(workflow?.deepReasoning))}
                        style={{ height: 22, fontSize: 11 }}
                        onClick={() => onWorkflowAction('deep_toggle')}
                      >
                        Deep Reasoning
                      </button>
                    </div>
                    <div className={styles.wfLaunchGrid}>
                      <button
                        type="button"
                        className={styles.wfLaunchTile}
                        onClick={() => onSendCommand('/grill-me ')}
                      >
                        <span className={styles.wfLaunchCmd}>/grill-me</span>
                        <span className={styles.wfLaunchHint}>Interactive interview &amp; edge cases</span>
                      </button>
                      <button
                        type="button"
                        className={styles.wfLaunchTile}
                        onClick={() => onSendCommand('/plan ')}
                      >
                        <span className={styles.wfLaunchCmd}>/plan</span>
                        <span className={styles.wfLaunchHint}>Read-only implementation plan</span>
                      </button>
                      <button
                        type="button"
                        className={styles.wfLaunchTile}
                        onClick={() => onSendCommand('/goal ')}
                      >
                        <span className={styles.wfLaunchCmd}>/goal</span>
                        <span className={styles.wfLaunchHint}>Iterative goal &amp; verify loop</span>
                      </button>
                      <button
                        type="button"
                        className={styles.wfLaunchTile}
                        onClick={() => onSendCommand('/teamwork ')}
                      >
                        <span className={styles.wfLaunchCmd}>/teamwork</span>
                        <span className={styles.wfLaunchHint}>Coordinated multi-agent board</span>
                      </button>
                      <button
                        type="button"
                        className={styles.wfLaunchTile}
                        onClick={() => onSendCommand('/swarm ')}
                      >
                        <span className={styles.wfLaunchCmd}>/swarm</span>
                        <span className={styles.wfLaunchHint}>Parallel fan-out / fan-in units</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Fullscreen Plan Reader Modal */}
              {planModalOpen && planData && Boolean(planHtml) && (
                <div
                  className={styles.wfModalMask}
                  role="dialog"
                  aria-modal="true"
                  aria-label={planData.title ? `Plan: ${planData.title}` : 'Plan document'}
                  onClick={(e) => {
                    if (e.target === e.currentTarget) {
                      setPlanModalOpen(false);
                    }
                  }}
                >
                  <div className={styles.wfModalCard}>
                    <div className={styles.wfModalHead}>
                      <span className={styles.wfModalTitle}>
                        Plan{planData.title ? `: ${planData.title}` : ''}
                      </span>
                      <button
                        type="button"
                        className="dsh-chip"
                        style={{ height: 24, fontSize: 11.5 }}
                        onClick={() => setPlanModalOpen(false)}
                      >
                        Close
                      </button>
                    </div>
                    <div
                      className={`${styles.wfModalBody} dsh-markdown dsh-scroll`}
                      onClick={(e) =>
                        handleRenderedMarkdownClick(e, (file) => {
                          setPlanModalOpen(false);
                          onSelectTab('files');
                          void loadFile(file);
                        })
                      }
                      dangerouslySetInnerHTML={{ __html: planHtml }}
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {activeTab === 'memory' && (
          <MemoryTab
            workspaceId={workspaceId}
            onSendCommand={onSendCommand}
            onToast={onToast}
            onCountsChange={setMemoryAttention}
          />
        )}

        {activeTab === 'terminal' && (
          <div className={styles.terminalHost}>
            <Suspense fallback={<div className={styles.emptyPane}>Starting terminal…</div>}>
              <TerminalTab cwd={worktreePath || cwd} theme={theme} />
            </Suspense>
          </div>
        )}
      </div>
    </aside>
  );
});
