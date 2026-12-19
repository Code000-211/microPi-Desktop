import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, getConnection, getLocalConnection, normPath, setConnection, wsUrl } from './lib/api';
import {
  DEFAULT_KEYBINDINGS,
  matchBinding,
  mergeKeybindings,
  type KeybindingMap,
} from './lib/keybindings';
import { useViewportMode } from './lib/useViewportMode';
import type {
  AgentMessage,
  AppUpdateStatus,
  ChecksSnapshot,
  DaemonInfo,
  DiffFile,
  HeroTarget,
  ImagePayload,
  JobSnapshot,
  ModelSummary,
  RightTab,
  Screen,
  SessionDetail,
  SessionSummary,
  SettingsTab,
  SlashCommandInfo,
  SSHHost,
  UIPrefs,
  UIRequest,
  UIResponse,
  UISnapshot,
  UIWidgetState,
  WorkflowSnapshot,
  Workspace,
  WorktreeLink,
  WorktreeTombstone,
  WSConnectionState,
  WSEnvelope,
} from './lib/types';
import { ChatView, type ActiveToolState, type ExternalDraftUpdate } from './components/ChatView';
import { CommandPalette } from './components/CommandPalette';
import { ForkSessionModal } from './components/ForkSessionModal';
import { HeroScreen } from './components/HeroScreen';
import { HostWorktreeModal } from './components/HostWorktreeModal';
import { CloseIcon, TerminalIcon } from './components/Icons';
import type { SelectedModelRef } from './components/ModelPicker';
import { RightPanel } from './components/RightPanel';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import styles from './components/AppShell.module.css';

const TerminalTab = lazy(() => import('./components/TerminalTab'));
const DEFAULT_TERMINAL_HEIGHT = 220;
const EMPTY_JOBS: JobSnapshot[] = [];
const WS_RECONNECT_BACKOFF_MS = [800, 1600, 3200, 6000, 10000];

function resolveTheme(pref?: UIPrefs['theme']): 'dark' | 'light' {
  if (pref === 'light') return 'light';
  if (pref === 'dark') return 'dark';
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

interface ForkModalState {
  open: boolean;
  session: SessionSummary | SessionDetail;
  workspace: Workspace;
  defaultTargetCwd?: string;
  hasUncommittedChanges: boolean;
}

function defaultUISnapshot(): UISnapshot {
  return {
    workingVisible: true,
    statuses: {},
    widgets: {},
    pending: [],
  };
}

export const App: React.FC = () => {
  const [daemonInfo, setDaemonInfo] = useState<DaemonInfo | null>(null);
  const [appUpdate, setAppUpdate] = useState<AppUpdateStatus | null>(null);
  const [appUpdateChecking, setAppUpdateChecking] = useState(false);
  const [appUpdating, setAppUpdating] = useState(false);
  const [appRestarting, setAppRestarting] = useState(false);
  const [sshUpdatingAlias, setSshUpdatingAlias] = useState<string | null>(null);
  const [authNeeded, setAuthNeeded] = useState(false);
  const [tokenInput, setTokenInput] = useState(getConnection().token);
  const [baseInput, setBaseInput] = useState(getConnection().baseUrl);
  const [hostLabel, setHostLabel] = useState(getConnection().hostLabel);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeLink[]>([]);
  const [worktreeTombstones, setWorktreeTombstones] = useState<WorktreeTombstone[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [heroTarget, setHeroTarget] = useState<HeroTarget>({ mode: 'main' });

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<SessionDetail | null>(null);
  const [sessionCommands, setSessionCommands] = useState<SlashCommandInfo[]>([]);
  const [screen, setScreen] = useState<Screen>('hero');

  const [diffFiles, setDiffFiles] = useState<DiffFile[]>([]);
  const [branch, setBranch] = useState('');
  const [isGitRepo, setIsGitRepo] = useState(false);
  const [models, setModels] = useState<ModelSummary[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [heroModel, setHeroModel] = useState<SelectedModelRef | null>(null);
  const [heroThinking, setHeroThinking] = useState('medium');
  const [sshHosts, setSshHosts] = useState<SSHHost[]>([]);

  const [prefs, setPrefs] = useState<UIPrefs>({
    theme: 'dark',
    fontSize: 13.5,
    notifications: true,
    sidebarHidden: false,
    rightPanelOpen: true,
  });
  const [collapseThinkingDefault, setCollapseThinkingDefault] = useState(false);
  const [bindings, setBindings] = useState<KeybindingMap>(DEFAULT_KEYBINDINGS);

  const [rightTab, setRightTab] = useState<RightTab>('diff');
  const [selectedRightFile, setSelectedRightFile] = useState<string | null>(null);
  const { isSidebarOverlay, isRightOverlay } = useViewportMode();
  const [sidebarOverlayOpen, setSidebarOverlayOpen] = useState(false);
  const [rightOverlayOpen, setRightOverlayOpen] = useState(false);
  const [modal, setModal] = useState<null | 'settings' | 'host' | 'palette'>(null);

  useEffect(() => {
    setSidebarOverlayOpen(false);
  }, [isSidebarOverlay]);

  useEffect(() => {
    setRightOverlayOpen(false);
  }, [isRightOverlay]);
  const [forkModalState, setForkModalState] = useState<ForkModalState | null>(null);
  const [terminalDragHeight, setTerminalDragHeight] = useState<number | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [settingsScope, setSettingsScope] = useState<'global' | 'project'>('global');

  // Live streaming & composer state
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState('');
  const [thinkingActive, setThinkingActive] = useState(false);
  const [turnThinkingSec, setTurnThinkingSec] = useState<Record<number, number>>({});
  const [activeTools, setActiveTools] = useState<ActiveToolState[]>([]);
  const [queuedSteering, setQueuedSteering] = useState<string[]>([]);
  const [queuedFollowUp, setQueuedFollowUp] = useState<string[]>([]);
  const [compacting, setCompacting] = useState(false);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [composerRefs, setComposerRefs] = useState<string[]>([]);
  const [externalDraft, setExternalDraft] = useState<ExternalDraftUpdate | null>(null);
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  const [startingSession, setStartingSession] = useState(false);
  const [wsReconnectSeq, setWsReconnectSeq] = useState(0);
  const [wsState, setWsState] = useState<WSConnectionState>('idle');

  const [toastState, setToastState] = useState<{
    visible: boolean;
    msg: string;
    kind: 'info' | 'warning' | 'error';
  }>({ visible: false, msg: '', kind: 'info' });
  const toastTimerRef = useRef<number>(0);
  const wsRef = useRef<WebSocket | null>(null);
  const draftSeqRef = useRef<number>(0);
  const skipSnapshotRef = useRef<boolean>(false);
  const sessionCacheRef = useRef<Map<string, SessionDetail>>(new Map());
  const openReqSeqRef = useRef<number>(0);
  const forkOpenSeqRef = useRef<number>(0);
  const startingSessionRef = useRef<boolean>(false);

  useEffect(() => {
    if (!activeSession) return;
    const cache = sessionCacheRef.current;
    cache.delete(activeSession.id);
    cache.set(activeSession.id, activeSession);
    if (cache.size > 25) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }, [activeSession]);

  const showToast = useCallback((msg: string, kind: 'info' | 'warning' | 'error' = 'info') => {
    window.clearTimeout(toastTimerRef.current);
    setToastState({ visible: true, msg, kind });
    toastTimerRef.current = window.setTimeout(() => {
      setToastState((p) => ({ ...p, visible: false }));
    }, 2600);
  }, []);

  const notifyDesktop = useCallback(
    (title: string, body: string) => {
      if (prefs.notifications === false || !document.hidden) return;
      void api.notify(title, body).catch(() => {});
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body });
      }
    },
    [prefs.notifications],
  );

  const resolvedTheme = useMemo(() => resolveTheme(prefs.theme), [prefs.theme]);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
  }, [resolvedTheme]);

  useEffect(() => {
    const size = prefs.fontSize && prefs.fontSize >= 11 && prefs.fontSize <= 18 ? prefs.fontSize : 13.5;
    document.documentElement.style.setProperty('--font-size-chat', `${size}px`);
  }, [prefs.fontSize]);

  useEffect(() => {
    const widthMap: Record<string, string> = {
      compact: '700px',
      wide: '960px',
      xwide: '1120px',
      full: '100%',
    };
    const val = (prefs.chatWidth && widthMap[prefs.chatWidth]) || '960px';
    document.documentElement.style.setProperty('--chat-max-width', val);
  }, [prefs.chatWidth]);

  const activeWorkspace = useMemo(() => {
    if (activeWorkspaceId) {
      const found = workspaces.find((w) => w.id === activeWorkspaceId);
      if (found) return found;
    }
    if (screen === 'chat' && activeSession) {
      return null;
    }
    return workspaces.find((w) => !w.archived) ?? workspaces[0] ?? null;
  }, [workspaces, activeWorkspaceId, screen, activeSession]);

  const activeCwdMissing = Boolean(
    activeSession?.cwdMissing || activeSession?.readOnlyReason === 'cwd_missing',
  );

  const activeWorktreePath = useMemo(() => {
    if (screen === 'chat' && activeSession) {
      if (activeCwdMissing) return undefined;
      return worktrees.find(
        (wt) =>
          wt.workspaceId === activeWorkspace?.id &&
          normPath(wt.path) === normPath(activeSession.cwd),
      )?.path;
    }
    if (heroTarget.mode === 'existing_worktree') {
      return worktrees.find(
        (wt) =>
          wt.workspaceId === activeWorkspace?.id &&
          normPath(wt.path) === normPath(heroTarget.path),
      )?.path;
    }
    return undefined;
  }, [screen, activeSession, activeCwdMissing, worktrees, heroTarget, activeWorkspace?.id]);

  const resolveWorkspaceForCWD = useCallback(
    (cwd: string): Workspace | undefined => {
      const normCwd = normPath(cwd);
      if (!normCwd) return undefined;
      const direct = workspaces.find((w) => {
        const nw = normPath(w.path);
        if (!nw) return false;
        return normCwd === nw || (nw === '/' ? normCwd.startsWith('/') : normCwd.startsWith(nw + '/'));
      });
      if (direct) return direct;
      const wt = worktrees.find((x) => normPath(x.path) === normCwd);
      if (wt) return workspaces.find((w) => w.id === wt.workspaceId);
      const tomb = worktreeTombstones.find((t) => normPath(t.path) === normCwd);
      if (tomb) return workspaces.find((w) => w.id === tomb.workspaceId);
      return undefined;
    },
    [workspaces, worktrees, worktreeTombstones],
  );

  const refreshWorkspaces = useCallback(async (refresh = false) => {
    try {
      const wsRes = await api.listWorkspaces(refresh);
      setWorkspaces(wsRes.workspaces ?? []);
      setWorktrees(wsRes.worktrees ?? []);
      setWorktreeTombstones(wsRes.worktreeTombstones ?? []);
    } catch {
      // Ignore transient errors during refresh
    }
  }, []);

  const refreshDiff = useCallback(
    async (wsId?: string | null, wtPath: string | null | undefined = activeWorktreePath) => {
      const targetWs = wsId ?? activeWorkspace?.id;
      if (!targetWs) {
        setIsGitRepo(false);
        setDiffFiles([]);
        setBranch('');
        return;
      }
      const effectiveWT = wtPath === null ? undefined : wtPath;
      try {
        const res = await api.workspaceDiff(targetWs, effectiveWT);
        const git = Boolean(res.isGit);
        setIsGitRepo(git);
        setDiffFiles(res.files ?? []);
        setBranch(res.branch ?? '');
        if (!git) {
          setHeroTarget({ mode: 'main' });
        }
      } catch {
        setIsGitRepo(false);
        setDiffFiles([]);
        setBranch('');
      }
    },
    [activeWorkspace?.id, activeWorktreePath],
  );

  const refreshSessions = useCallback(async () => {
    try {
      const res = await api.listSessions();
      setSessions(res.sessions ?? []);
    } catch {
      // Ignore transient errors during refresh
    }
  }, []);

  const loadModels = useCallback(async (cwd?: string) => {
    setModelsLoading(true);
    try {
      const res = await api.getModels(cwd);
      setModels(res.models ?? []);
    } catch {
      // Keep previous model list if refresh fails
    } finally {
      setModelsLoading(false);
    }
  }, []);

  const handleCheckAppUpdate = useCallback(
    async (force = false, silent = false) => {
      setAppUpdateChecking(true);
      try {
        const res = await api.checkAppUpdate(force);
        setAppUpdate(res);
        if (!silent) {
          if (res.restartRequired) {
            showToast(`Updated to ${res.installedVersion || res.latestVersion} — restart to apply`);
          } else if (res.updateAvailable) {
            showToast(`Update available: ${res.latestVersion}`);
          } else {
            showToast(`Up to date (${res.currentVersion})`);
          }
        }
      } catch (err) {
        if (!silent) {
          showToast(err instanceof Error ? err.message : 'Update check failed', 'error');
        }
      } finally {
        setAppUpdateChecking(false);
      }
    },
    [showToast],
  );

  const handleApplyAppUpdate = useCallback(async () => {
    setAppUpdating(true);
    try {
      const res = await api.applyAppUpdate();
      setAppUpdate((prev) => ({
        currentVersion: prev?.currentVersion || res.previousVersion,
        latestVersion: res.installedVersion,
        updateAvailable: false,
        canUpdate: prev?.canUpdate ?? true,
        canRestart: prev?.canRestart ?? false,
        releaseUrl: prev?.releaseUrl,
        notes: prev?.notes,
        assetName: prev?.assetName,
        installedVersion: res.installedVersion,
        restartRequired: true,
        checkedAt: new Date().toISOString(),
      }));
      showToast(`Updated to ${res.installedVersion} — restart upi-daemon to apply`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Update failed', 'error');
    } finally {
      setAppUpdating(false);
    }
  }, [showToast]);

  const handleRestartDaemon = useCallback(async () => {
    setAppRestarting(true);
    try {
      await api.restartApp();
      showToast('Restarting upi-daemon…');
      // Wait for the daemon to re-exec and come back online, then reload the updated web bundle.
      for (let i = 0; i < 30; i += 1) {
        await new Promise((r) => setTimeout(r, 500));
        try {
          await api.health();
          window.location.reload();
          return;
        } catch {
          // Daemon is still restarting; keep polling.
        }
      }
      showToast('Daemon restart requested; reload the page once it is back online.', 'warning');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Restart failed', 'error');
    } finally {
      setAppRestarting(false);
    }
  }, [showToast]);

  const handleUpdateSSHDaemon = useCallback(
    async (alias: string) => {
      setSshUpdatingAlias(alias);
      try {
        await api.updateSSH(alias);
        showToast(`Updated upi-daemon on ${alias}. Reconnect to use the new version.`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : `Failed to update ${alias}`, 'error');
      } finally {
        setSshUpdatingAlias(null);
      }
    },
    [showToast],
  );

  const bootstrap = useCallback(async () => {
    try {
      const [info, wsRes, sessRes, setRes, kbRes, sshRes] = await Promise.all([
        api.info(),
        api.listWorkspaces(),
        api.listSessions(),
        api.getSettings('global'),
        api.getKeybindings(),
        api.sshHosts(),
      ]);
      setAuthNeeded(false);
      setDaemonInfo(info);
      void handleCheckAppUpdate(false, true);
      setWorkspaces(wsRes.workspaces ?? []);
      setWorktrees(wsRes.worktrees ?? []);
      setWorktreeTombstones(wsRes.worktreeTombstones ?? []);
      setSessions(sessRes.sessions ?? []);
      setSshHosts(sshRes.hosts ?? []);
      setBindings(mergeKeybindings(kbRes.keybindings));
      setCollapseThinkingDefault(Boolean(setRes.settings?.hideThinkingBlock));
      const dp =
        typeof setRes.settings?.defaultProvider === 'string'
          ? setRes.settings.defaultProvider.trim()
          : '';
      const dm =
        typeof setRes.settings?.defaultModel === 'string' ? setRes.settings.defaultModel.trim() : '';
      if (dp && dm) {
        setHeroModel((prev) => prev ?? { provider: dp, id: dm });
      }
      const dt =
        typeof setRes.settings?.defaultThinkingLevel === 'string'
          ? setRes.settings.defaultThinkingLevel.trim()
          : '';
      if (dt) {
        setHeroThinking(dt);
      }
      if (setRes.prefs) {
        setPrefs((prev) => ({ ...prev, ...setRes.prefs }));
      }
      if (wsRes.workspaces?.length && !activeWorkspaceId) {
        const firstActive = wsRes.workspaces.find((w) => !w.archived) ?? wsRes.workspaces[0];
        setActiveWorkspaceId(firstActive.id);
      }
      const initialWs =
        wsRes.workspaces?.find((w) => !w.archived) ?? wsRes.workspaces?.[0];
      void loadModels(initialWs?.path);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthNeeded(true);
      } else {
        showToast(err instanceof Error ? err.message : 'Failed to connect to upi-daemon', 'error');
      }
    }
  }, [activeWorkspaceId, loadModels, showToast]);

  useEffect(() => {
    void bootstrap();
  }, []);

  useEffect(() => {
    setHeroTarget({ mode: 'main' });
  }, [activeWorkspaceId]);

  useEffect(() => {
    void refreshDiff(activeWorkspace?.id, activeWorktreePath);
  }, [activeWorkspace?.id, activeWorktreePath, refreshDiff]);

  useEffect(() => {
    if (activeWorkspace?.path) {
      void loadModels(activeWorkspace.path);
    }
  }, [activeWorkspace?.path, loadModels]);

  // Keep latest callbacks in a ref so the session WebSocket only reconnects when activeSessionId changes.
  const wsDepsRef = useRef({ notifyDesktop, refreshDiff, refreshSessions, showToast });
  wsDepsRef.current = { notifyDesktop, refreshDiff, refreshSessions, showToast };

  // Close in-chat search when leaving chat or switching sessions
  const activeSessionId = activeSession?.id ?? null;
  useEffect(() => {
    setChatSearchOpen(false);
    setQueuedSteering([]);
    setQueuedFollowUp([]);
    setCompacting(false);
  }, [activeSessionId, screen]);

  // Connect live WebSocket with exponential-backoff auto-reconnect whenever activeSession.id changes
  useEffect(() => {
    if (!activeSessionId) {
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsState('idle');
      return;
    }

    let disposed = false;
    let retryAttempt = 0;
    let retryTimer = 0;
    let activeWs: WebSocket | null = null;

    // Batch streaming token deltas to at most one React state update per animation frame.
    let pendingText = '';
    let pendingThinking = '';
    let streamRaf = 0;
    let thinkingStartMs = 0;
    let thinkingElapsedMs = 0;

    const currentTurnIdx = (): number => {
      const msgs = keyStateRef.current.activeSession?.messages;
      if (!msgs || msgs.length === 0) return 0;
      let userTurns = 0;
      for (const m of msgs) {
        if (m.User || m.role === 'user') userTurns++;
      }
      return Math.max(0, userTurns - 1);
    };

    const clearPendingStream = () => {
      pendingText = '';
      pendingThinking = '';
      if (streamRaf) {
        cancelAnimationFrame(streamRaf);
        streamRaf = 0;
      }
    };

    const flushPendingThinking = () => {
      if (!pendingThinking) return;
      const chunk = pendingThinking;
      pendingThinking = '';
      setStreamingThinking((prev) => prev + chunk);
    };

    const startThinking = () => {
      if (thinkingStartMs === 0) {
        thinkingStartMs = Date.now();
        setThinkingActive(true);
      }
    };

    const finishThinking = () => {
      flushPendingThinking();
      if (thinkingStartMs > 0) {
        thinkingElapsedMs += Date.now() - thinkingStartMs;
        thinkingStartMs = 0;
        const sec = Math.max(1, Math.round(thinkingElapsedMs / 1000));
        const idx = currentTurnIdx();
        setTurnThinkingSec((prev) => (prev[idx] === sec ? prev : { ...prev, [idx]: sec }));
      }
      setThinkingActive(false);
    };

    const scheduleStreamFlush = () => {
      if (streamRaf) return;
      streamRaf = requestAnimationFrame(() => {
        streamRaf = 0;
        const textChunk = pendingText;
        const thinkingChunk = pendingThinking;
        pendingText = '';
        pendingThinking = '';
        if (textChunk) setStreamingText((prev) => prev + textChunk);
        if (thinkingChunk) setStreamingThinking((prev) => prev + thinkingChunk);
      });
    };

    const handleMessage = (ev: MessageEvent) => {
      let env: WSEnvelope;
      try {
        env = JSON.parse(String(ev.data)) as WSEnvelope;
      } catch {
        return;
      }
      const deps = wsDepsRef.current;

      switch (env.type) {
        case 'snapshot': {
          clearPendingStream();
          thinkingStartMs = 0;
          thinkingElapsedMs = 0;
          const detail = env.payload as SessionDetail;
          setActiveSession(detail);
          setStreamingText('');
          setStreamingThinking('');
          setThinkingActive(false);
          setActiveTools([]);
          setQueuedSteering([]);
          setQueuedFollowUp([]);
          setCompacting(false);
          break;
        }
        case 'session_meta': {
          const meta = env.payload as Partial<SessionDetail> | undefined;
          if (!meta) break;
          setActiveSession((prev) => {
            if (!prev || (meta.id && prev.id !== meta.id)) return prev;
            return {
              ...prev,
              hydrating: false,
              name: meta.name !== undefined ? meta.name : prev.name,
              stats: meta.stats ?? prev.stats,
              contextUsage: meta.contextUsage ?? prev.contextUsage,
              compactionThreshold:
                meta.compactionThreshold !== undefined
                  ? meta.compactionThreshold
                  : prev.compactionThreshold,
              thinkingLevel: meta.thinkingLevel ?? prev.thinkingLevel,
              availableThinkingLevels: meta.availableThinkingLevels ?? prev.availableThinkingLevels,
              jobs: meta.jobs ?? prev.jobs,
              workflow: meta.workflow ?? prev.workflow,
              checksEnabled: meta.checksEnabled ?? prev.checksEnabled,
              checksBusy: meta.checksBusy ?? prev.checksBusy,
              checks: meta.checks ?? prev.checks,
              model: meta.model ?? prev.model,
            };
          });
          api
            .getSessionCommands(activeSessionId)
            .then((res) => {
              if (disposed) return;
              setSessionCommands(res.commands ?? []);
            })
            .catch(() => {});
          break;
        }
        case 'check_report': {
          const payload = env.payload as { checks?: ChecksSnapshot } | undefined;
          if (payload?.checks) {
            const snap = payload.checks;
            setActiveSession((prev) =>
              prev
                ? {
                    ...prev,
                    checksEnabled: snap.enabled,
                    checksBusy: snap.busy,
                    checks: snap,
                  }
                : prev,
            );
          }
          break;
        }
        case 'session_reloaded': {
          const payload = env.payload as { commands?: SlashCommandInfo[] } | undefined;
          if (Array.isArray(payload?.commands)) {
            setSessionCommands(payload.commands);
          }
          break;
        }
        case 'agent_event': {
          const ae = env.payload as Record<string, unknown>;
          const kind = String(ae.type ?? '');
          if (kind === 'agent_start') {
            clearPendingStream();
            thinkingStartMs = 0;
            thinkingElapsedMs = 0;
            setStreamingText('');
            setStreamingThinking('');
            setThinkingActive(false);
            setActiveTools([]);
            setActiveSession((prev) => (prev ? { ...prev, running: true } : prev));
          } else if (kind === 'message_update') {
            const delta = ae.assistantMessageEvent as Record<string, unknown> | undefined;
            const dType = String(delta?.type ?? '');
            if (dType === 'thinking_start') {
              startThinking();
            } else if (dType === 'thinking_delta' && typeof delta?.delta === 'string') {
              startThinking();
              pendingThinking += delta.delta;
              scheduleStreamFlush();
            } else if (dType === 'thinking_end' || dType === 'text_start' || dType === 'toolcall_start') {
              finishThinking();
            } else if (dType === 'text_delta' && typeof delta?.delta === 'string') {
              finishThinking();
              pendingText += delta.delta;
              scheduleStreamFlush();
            }
          } else if (kind === 'message_end') {
            finishThinking();
            clearPendingStream();
            const msg = ae.message as AgentMessage | undefined;
            setStreamingText('');
            setStreamingThinking('');
            if (msg) {
              setActiveSession((prev) =>
                prev ? { ...prev, messages: [...(prev.messages ?? []), msg] } : prev,
              );
            }
          } else if (kind === 'tool_execution_start') {
            finishThinking();
            const id = String(ae.toolCallId ?? '');
            const toolName = String(ae.toolName ?? 'tool');
            const toolLabel = typeof ae.toolLabel === 'string' && ae.toolLabel ? ae.toolLabel : undefined;
            const argsText = ae.args ? JSON.stringify(ae.args, null, 2) : undefined;
            setActiveTools((prev) => [...prev.filter((t) => t.toolCallId !== id), { toolCallId: id, toolName, toolLabel, argsText }]);
          } else if (kind === 'tool_execution_update') {
            const id = String(ae.toolCallId ?? '');
            setActiveTools((prev) =>
              prev.map((t) =>
                t.toolCallId === id
                  ? { ...t, partialText: typeof ae.partialResult === 'string' ? ae.partialResult : JSON.stringify(ae.partialResult) }
                  : t,
              ),
            );
          } else if (kind === 'tool_execution_end') {
            const id = String(ae.toolCallId ?? '');
            const toolName = String(ae.toolName ?? '');
            setActiveTools((prev) => prev.filter((t) => t.toolCallId !== id));
            if (toolName === 'edit' || toolName === 'write' || toolName === 'bash') {
              void deps.refreshDiff();
            }
          } else if (kind === 'queue_update') {
            const steering = Array.isArray(ae.steering)
              ? ae.steering.filter((s): s is string => typeof s === 'string')
              : [];
            const followUp = Array.isArray(ae.followUp)
              ? ae.followUp.filter((s): s is string => typeof s === 'string')
              : [];
            setQueuedSteering(steering);
            setQueuedFollowUp(followUp);
          } else if (kind === 'compaction_start') {
            setCompacting(true);
          } else if (kind === 'compaction_end') {
            setCompacting(false);
            api
              .getSession(activeSessionId)
              .then((fresh) => {
                if (disposed) return;
                setActiveSession((prev) => (prev && prev.id === activeSessionId ? fresh : prev));
              })
              .catch(() => {});
          } else if (kind === 'agent_end') {
            finishThinking();
            clearPendingStream();
            setStreamingText('');
            setStreamingThinking('');
            setActiveTools([]);
          } else if (kind === 'agent_settled') {
            finishThinking();
            clearPendingStream();
            setStreamingText('');
            setStreamingThinking('');
            setActiveTools([]);
            setQueuedSteering([]);
            setQueuedFollowUp([]);
            api
              .getSession(activeSessionId)
              .then((fresh) => {
                if (disposed) return;
                setActiveSession((prev) => (prev && prev.id === activeSessionId ? fresh : prev));
              })
              .catch(() => {
                if (disposed) return;
                setActiveSession((prev) =>
                  prev && prev.id === activeSessionId ? { ...prev, running: false } : prev,
                );
              });
            void deps.refreshDiff();
            void deps.refreshSessions();
            deps.notifyDesktop('microPi', 'Agent turn finished');
          } else if (kind === 'session_info_changed') {
            const name = String(ae.name ?? '');
            setActiveSession((prev) => (prev ? { ...prev, name } : prev));
            void deps.refreshSessions();
          } else if (kind === 'thinking_level_changed') {
            const level = String(ae.level ?? '');
            setActiveSession((prev) => (prev ? { ...prev, thinkingLevel: level } : prev));
          }
          break;
        }
        case 'job_event': {
          const payload = env.payload as { event: string; job?: JobSnapshot };
          if (!payload?.job?.id) break;
          const job = payload.job;
          setActiveSession((prev) => {
            if (!prev) return prev;
            const existing = prev.jobs ?? [];
            const idx = existing.findIndex((j) => j.id === job.id);
            const next =
              idx >= 0
                ? existing.map((j, i) => (i === idx ? job : j))
                : [...existing, job];
            return { ...prev, jobs: next };
          });
          if (payload.event === 'end') {
            deps.notifyDesktop('microPi Hub', `${job.id} finished (${job.status})`);
          }
          break;
        }
        case 'workflow_event': {
          const wf = env.payload as WorkflowSnapshot;
          setActiveSession((prev) => (prev ? { ...prev, workflow: wf } : prev));
          break;
        }
        case 'readonly_updated': {
          api
            .getSession(activeSessionId)
            .then((fresh) => {
              if (disposed) return;
              setActiveSession((prev) => (prev && prev.id === activeSessionId ? fresh : prev));
            })
            .catch(() => {});
          break;
        }
        case 'prompt_error': {
          finishThinking();
          const errMsg = String((env.payload as { error?: string })?.error ?? 'Prompt failed');
          deps.showToast(errMsg, 'error');
          setActiveSession((prev) => (prev ? { ...prev, running: false } : prev));
          break;
        }
        case 'ui_request': {
          const req = env.payload as UIRequest;
          setActiveSession((prev) => {
            if (!prev) return prev;
            const ui = prev.ui ?? defaultUISnapshot();
            return {
              ...prev,
              ui: { ...ui, pending: [...ui.pending.filter((p) => p.id !== req.id), req] },
            };
          });
          break;
        }
        case 'ui_resolved': {
          const id = String((env.payload as { id?: string })?.id ?? '');
          setActiveSession((prev) => {
            if (!prev || !prev.ui) return prev;
            return { ...prev, ui: { ...prev.ui, pending: prev.ui.pending.filter((p) => p.id !== id) } };
          });
          break;
        }
        case 'ui_auto_approve': {
          const enabled = Boolean((env.payload as { enabled?: boolean })?.enabled);
          setActiveSession((prev) => {
            if (!prev) return prev;
            const ui = prev.ui ?? defaultUISnapshot();
            return { ...prev, ui: { ...ui, autoApprove: enabled } };
          });
          break;
        }
        case 'ui_widget': {
          const w = env.payload as { key: string; lines: string[] | null; placement?: string };
          setActiveSession((prev) => {
            if (!prev) return prev;
            const ui = prev.ui ?? defaultUISnapshot();
            const widgets = { ...ui.widgets };
            if (!w.lines) delete widgets[w.key];
            else widgets[w.key] = { key: w.key, lines: w.lines, placement: w.placement ?? 'aboveEditor' } as UIWidgetState;
            return { ...prev, ui: { ...ui, widgets } };
          });
          break;
        }
        case 'ui_status': {
          const st = env.payload as { key: string; text: string | null };
          setActiveSession((prev) => {
            if (!prev) return prev;
            const ui = prev.ui ?? defaultUISnapshot();
            const statuses = { ...ui.statuses };
            if (!st.text) delete statuses[st.key];
            else statuses[st.key] = st.text;
            return { ...prev, ui: { ...ui, statuses } };
          });
          break;
        }
        case 'ui_working': {
          const wk = env.payload as { message: string | null; visible: boolean };
          setActiveSession((prev) => {
            if (!prev) return prev;
            const ui = prev.ui ?? defaultUISnapshot();
            return { ...prev, ui: { ...ui, workingMessage: wk.message, workingVisible: wk.visible } };
          });
          break;
        }
        case 'ui_title': {
          const title = String((env.payload as { title?: string })?.title ?? '');
          setActiveSession((prev) => {
            if (!prev) return prev;
            const ui = prev.ui ?? defaultUISnapshot();
            return { ...prev, ui: { ...ui, title } };
          });
          break;
        }
        case 'ui_notify': {
          const n = env.payload as { message?: string; kind?: 'info' | 'warning' | 'error' };
          if (n.message) deps.showToast(n.message, n.kind ?? 'info');
          break;
        }
        case 'ui_editor_text': {
          const ed = env.payload as { mode?: string; text?: string };
          if (ed.mode === 'set' || ed.mode === 'paste') {
            draftSeqRef.current += 1;
            setExternalDraft({ seq: draftSeqRef.current, mode: ed.mode, text: ed.text ?? '' });
          }
          break;
        }
      }
    };

    const connect = (isReconnect: boolean) => {
      if (disposed) return;
      window.clearTimeout(retryTimer);
      retryTimer = 0;

      if (activeWs) {
        activeWs.onclose = null;
        activeWs.close();
        if (wsRef.current === activeWs) wsRef.current = null;
        activeWs = null;
      }

      const skipInitialSnapshot = !isReconnect && skipSnapshotRef.current;
      skipSnapshotRef.current = false;
      const wsParams: Record<string, string> = {};
      if (skipInitialSnapshot) wsParams.snapshot = '0';
      if (!isReconnect && keyStateRef.current.activeSession?.hydrating) wsParams.meta = '1';

      setWsState(isReconnect ? 'reconnecting' : 'connecting');
      const ws = new WebSocket(wsUrl(`/ws/sessions/${encodeURIComponent(activeSessionId)}`, wsParams));
      activeWs = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || activeWs !== ws) return;
        retryAttempt = 0;
        setWsState('connected');
      };
      ws.onmessage = handleMessage;
      ws.onclose = () => {
        if (disposed || activeWs !== ws) return;
        activeWs = null;
        if (wsRef.current === ws) wsRef.current = null;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setWsState('offline');
          return;
        }
        setWsState('reconnecting');
        const delay = WS_RECONNECT_BACKOFF_MS[Math.min(retryAttempt, WS_RECONNECT_BACKOFF_MS.length - 1)];
        retryAttempt += 1;
        retryTimer = window.setTimeout(() => connect(true), delay);
      };
    };

    const recoverNow = () => {
      if (disposed) return;
      if (activeWs && (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING)) {
        return;
      }
      retryAttempt = 0;
      connect(true);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') recoverNow();
    };

    window.addEventListener('online', recoverNow);
    document.addEventListener('visibilitychange', onVisibilityChange);
    connect(false);

    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      window.removeEventListener('online', recoverNow);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearPendingStream();
      setThinkingActive(false);
      if (activeWs) {
        activeWs.onclose = null;
        activeWs.close();
        if (wsRef.current === activeWs) wsRef.current = null;
      }
    };
  }, [activeSessionId, wsReconnectSeq]);

  const updatePrefs = useCallback(
    async (patch: UIPrefs) => {
      setPrefs((prev) => ({ ...prev, ...patch }));
      try {
        const res = await api.patchSettings({ prefs: patch }, 'global');
        if (res.prefs) setPrefs((prev) => ({ ...prev, ...res.prefs }));
      } catch {
        // Optimistic UI already updated
      }
    },
    [],
  );

  const openSession = useCallback(
    async (sess: SessionSummary) => {
      const seq = ++openReqSeqRef.current;
      const applyWorkspace = (cwd: string) => {
        const matchedWs = resolveWorkspaceForCWD(cwd);
        setActiveWorkspaceId(matchedWs?.id ?? null);
        setHeroTarget({ mode: 'main' });
      };

      const cached = sessionCacheRef.current.get(sess.id);
      if (cached) {
        skipSnapshotRef.current = true;
        setStreamingText('');
        setStreamingThinking('');
        setThinkingActive(false);
        setTurnThinkingSec({});
        setActiveTools([]);
        setActiveSession(cached);
        setScreen('chat');
        setComposerRefs([]);
        applyWorkspace(cached.cwd);
      }

      try {
        const detail = await api.getSession(sess.id);
        if (seq !== openReqSeqRef.current) return;
        if (!cached) {
          skipSnapshotRef.current = true;
          setStreamingText('');
          setStreamingThinking('');
          setThinkingActive(false);
          setTurnThinkingSec({});
          setActiveTools([]);
          setScreen('chat');
          setComposerRefs([]);
        }
        setActiveSession(detail);
        applyWorkspace(detail.cwd);
      } catch (err) {
        if (seq !== openReqSeqRef.current) return;
        if (!cached) {
          showToast(err instanceof Error ? err.message : 'Failed to open session', 'error');
        }
      }
    },
    [resolveWorkspaceForCWD, showToast],
  );

  const startSessionFromHero = useCallback(
    async (promptText: string, images?: ImagePayload[]) => {
      if (!activeWorkspace) {
        setModal('host');
        showToast('Please add a workspace first', 'warning');
        return;
      }
      if (startingSessionRef.current) return;
      startingSessionRef.current = true;
      setStartingSession(true);
      try {
        let cwd = activeWorkspace.path;
        if (isGitRepo && heroTarget.mode === 'existing_worktree') {
          const matched = worktrees.find(
            (wt) =>
              wt.workspaceId === activeWorkspace.id &&
              normPath(wt.path) === normPath(heroTarget.path),
          );
          if (!matched) {
            setHeroTarget({ mode: 'main' });
            showToast('Selected worktree is no longer available; please choose a target again', 'warning');
            return;
          }
          cwd = matched.path;
        } else if (isGitRepo && heroTarget.mode === 'new_worktree') {
          const wt = await api.createWorktree(activeWorkspace.id, heroTarget.branch.trim());
          setWorktrees((prev) => [...prev.filter((w) => normPath(w.path) !== normPath(wt.path)), wt]);
          cwd = wt.path;
        }
        const created = await api.createSession(cwd, {
          provider: heroModel?.provider,
          modelId: heroModel?.id,
          thinkingLevel: heroThinking,
        });
        skipSnapshotRef.current = true;
        setStreamingText('');
        setStreamingThinking('');
        setThinkingActive(false);
        setTurnThinkingSec({});
        setActiveTools([]);
        setComposerRefs([]);
        setActiveSession(created);
        setScreen('chat');
        setHeroTarget({ mode: 'main' });
        await api.sendPrompt(created.id, promptText, images);
        void refreshSessions();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to start session', 'error');
      } finally {
        startingSessionRef.current = false;
        setStartingSession(false);
      }
    },
    [
      activeWorkspace,
      heroModel,
      heroTarget,
      heroThinking,
      isGitRepo,
      refreshSessions,
      showToast,
      worktrees,
    ],
  );

  const handleUIResponse = useCallback((resp: UIResponse) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'ui_response', payload: resp }));
    }
    setActiveSession((prev) => {
      if (!prev || !prev.ui) return prev;
      return {
        ...prev,
        ui: { ...prev.ui, pending: prev.ui.pending.filter((p) => p.id !== resp.id) },
      };
    });
  }, []);

  const handleSyncDraft = useCallback((text: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'editor_text_sync', payload: { text } }));
    }
  }, []);

  const forkBusyRef = useRef(false);

  const effectiveSidebarHidden = isSidebarOverlay
    ? !sidebarOverlayOpen
    : Boolean(prefs.sidebarHidden);
  const rightAllowed =
    screen === 'chat' || (Boolean(selectedRightFile) && Boolean(activeWorkspace));
  const rightOpen =
    rightAllowed && (isRightOverlay ? rightOverlayOpen : prefs.rightPanelOpen !== false);

  // Configurable global shortcuts (read from keybindings.json — attached once via ref)
  const keyStateRef = useRef({
    bindings,
    modal,
    forkModalOpen: Boolean(forkModalState?.open),
    screen,
    activeSession,
    prefs,
    isSidebarOverlay,
    isRightOverlay,
    sidebarOverlayOpen,
    rightOverlayOpen,
    rightAllowed,
    rightOpen,
    handleUIResponse,
    updatePrefs,
  });
  keyStateRef.current = {
    bindings,
    modal,
    forkModalOpen: Boolean(forkModalState?.open),
    screen,
    activeSession,
    prefs,
    isSidebarOverlay,
    isRightOverlay,
    sidebarOverlayOpen,
    rightOverlayOpen,
    rightAllowed,
    rightOpen,
    handleUIResponse,
    updatePrefs,
  };

  const dismissSidebarOverlay = useCallback(() => {
    if (keyStateRef.current.isSidebarOverlay) {
      setSidebarOverlayOpen(false);
    }
  }, []);

  const dismissRightOverlay = useCallback(() => {
    if (keyStateRef.current.isRightOverlay) {
      setRightOverlayOpen(false);
    }
  }, []);

  const openRightPanel = useCallback(() => {
    if (keyStateRef.current.isRightOverlay) {
      if (keyStateRef.current.isSidebarOverlay) {
        setSidebarOverlayOpen(false);
      }
      setRightOverlayOpen(true);
    } else {
      void updatePrefs({ rightPanelOpen: true });
    }
  }, [updatePrefs]);

  // Stable callbacks for memoized TopBar, Sidebar, HeroScreen, ChatView, RightPanel
  const handleToggleSidebar = useCallback(() => {
    const s = keyStateRef.current;
    if (s.isSidebarOverlay) {
      const next = !s.sidebarOverlayOpen;
      setSidebarOverlayOpen(next);
      if (next) setRightOverlayOpen(false);
      return;
    }
    void updatePrefs({ sidebarHidden: !s.prefs.sidebarHidden });
  }, [updatePrefs]);

  const handleToggleRight = useCallback(() => {
    const s = keyStateRef.current;
    if (s.isRightOverlay) {
      if (!s.rightAllowed && !s.rightOverlayOpen) return;
      const next = !s.rightOverlayOpen;
      setRightOverlayOpen(next);
      if (next && s.isSidebarOverlay) setSidebarOverlayOpen(false);
      return;
    }
    void updatePrefs({ rightPanelOpen: !(s.prefs.rightPanelOpen !== false) });
  }, [updatePrefs]);

  const keyActionsRef = useRef({
    handleToggleSidebar,
    handleToggleRight,
    dismissSidebarOverlay,
  });
  keyActionsRef.current = {
    handleToggleSidebar,
    handleToggleRight,
    dismissSidebarOverlay,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const s = keyStateRef.current;
      if (matchBinding(e, s.bindings, 'abort')) {
        if (s.forkModalOpen) {
          if (forkBusyRef.current) return;
          e.preventDefault();
          setForkModalState(null);
          return;
        }
        if (s.modal) {
          e.preventDefault();
          setModal(null);
          return;
        }
        if (s.isSidebarOverlay && s.sidebarOverlayOpen) {
          e.preventDefault();
          setSidebarOverlayOpen(false);
          return;
        }
        if (s.isRightOverlay && s.rightOpen) {
          e.preventDefault();
          setRightOverlayOpen(false);
          return;
        }
        const pending = s.activeSession?.ui?.pending;
        if (pending && pending.length > 0) {
          e.preventDefault();
          s.handleUIResponse({ id: pending[0].id, cancelled: true });
          return;
        }
        if (s.activeSession?.running && !s.activeSession.readOnly) {
          e.preventDefault();
          void api.abortSession(s.activeSession.id);
          return;
        }
      }
      if (matchBinding(e, s.bindings, 'toggleSidebar')) {
        e.preventDefault();
        keyActionsRef.current.handleToggleSidebar();
      } else if (matchBinding(e, s.bindings, 'toggleRightPanel')) {
        e.preventDefault();
        keyActionsRef.current.handleToggleRight();
      } else if (matchBinding(e, s.bindings, 'toggleTerminal')) {
        e.preventDefault();
        void s.updatePrefs({ terminalOpen: !s.prefs.terminalOpen });
      } else if (matchBinding(e, s.bindings, 'commandPalette')) {
        e.preventDefault();
        if (s.modal === 'palette') {
          setModal(null);
        } else {
          keyActionsRef.current.dismissSidebarOverlay();
          setModal('palette');
        }
      } else if (matchBinding(e, s.bindings, 'newSession')) {
        e.preventDefault();
        keyActionsRef.current.dismissSidebarOverlay();
        setModal(null);
        setSelectedRightFile(null);
        setScreen('hero');
      } else if (matchBinding(e, s.bindings, 'openHostModal')) {
        e.preventDefault();
        keyActionsRef.current.dismissSidebarOverlay();
        setModal('host');
      } else if (matchBinding(e, s.bindings, 'openSettings')) {
        e.preventDefault();
        keyActionsRef.current.dismissSidebarOverlay();
        setSettingsScope('global');
        setModal('settings');
      } else if (
        matchBinding(e, s.bindings, 'searchChat') &&
        s.screen === 'chat' &&
        !s.modal &&
        s.activeSession
      ) {
        e.preventDefault();
        setChatSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleToggleTerminal = useCallback(() => {
    void updatePrefs({ terminalOpen: !keyStateRef.current.prefs.terminalOpen });
  }, [updatePrefs]);

  const handleOpenCommandPalette = useCallback(() => {
    if (keyStateRef.current.modal === 'palette') {
      setModal(null);
    } else {
      dismissSidebarOverlay();
      setModal('palette');
    }
  }, [dismissSidebarOverlay]);

  const handleToggleTheme = useCallback(() => {
    const next = resolvedTheme === 'dark' ? 'light' : 'dark';
    void updatePrefs({ theme: next });
  }, [resolvedTheme, updatePrefs]);

  const handleCloseRight = useCallback(() => {
    setSelectedRightFile(null);
    if (keyStateRef.current.isRightOverlay) {
      setRightOverlayOpen(false);
    } else {
      void updatePrefs({ rightPanelOpen: false });
    }
  }, [updatePrefs]);

  const handleNewSession = useCallback(() => {
    dismissSidebarOverlay();
    setModal(null);
    setSelectedRightFile(null);
    setScreen('hero');
  }, [dismissSidebarOverlay]);

  const handleOpenHostModal = useCallback(() => {
    dismissSidebarOverlay();
    setModal('host');
  }, [dismissSidebarOverlay]);

  const handleOpenSettings = useCallback(() => {
    dismissSidebarOverlay();
    setSettingsTab('general');
    setSettingsScope('global');
    setModal('settings');
  }, [dismissSidebarOverlay]);

  const handleOpenAppUpdate = useCallback(() => {
    dismissSidebarOverlay();
    setSettingsTab('general');
    setSettingsScope('global');
    setModal('settings');
  }, [dismissSidebarOverlay]);

  const handleOpenPromptSettings = useCallback(() => {
    setSettingsTab('prompt');
    setSettingsScope('global');
    setModal('settings');
  }, []);

  const handleOpenJobs = useCallback(() => {
    setRightTab('jobs');
    openRightPanel();
  }, [openRightPanel]);

  const handleCreateSessionForWorkspace = useCallback((ws: Workspace) => {
    dismissSidebarOverlay();
    setActiveWorkspaceId(ws.id);
    setHeroTarget({ mode: 'main' });
    setModal(null);
    setSelectedRightFile(null);
    setScreen('hero');
  }, [dismissSidebarOverlay]);

  const handleStartSessionInDir = useCallback(
    async (ws: Workspace, wtPath?: string) => {
      if (startingSessionRef.current) return;
      const targetCwd = wtPath || ws.path;
      startingSessionRef.current = true;
      setStartingSession(true);
      try {
        const prev = keyStateRef.current.activeSession;
        const fallbackModel =
          heroModel &&
          models.some(
            (m) => m.provider === heroModel.provider && m.id === heroModel.id && m.available,
          )
            ? heroModel
            : null;
        const created = await api.createSession(targetCwd, {
          provider: prev?.model?.provider || fallbackModel?.provider,
          modelId: prev?.model?.id || fallbackModel?.id,
          thinkingLevel: prev?.thinkingLevel || heroThinking,
        });
        skipSnapshotRef.current = true;
        setStreamingText('');
        setStreamingThinking('');
        setThinkingActive(false);
        setTurnThinkingSec({});
        setActiveTools([]);
        setComposerRefs([]);
        setActiveWorkspaceId(ws.id);
        setHeroTarget({ mode: 'main' });
        setActiveSession(created);
        setScreen('chat');
        setComposerFocusSeq((n) => n + 1);
        void refreshSessions();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to create session', 'error');
      } finally {
        startingSessionRef.current = false;
        setStartingSession(false);
      }
    },
    [heroModel, heroThinking, models, refreshSessions, showToast],
  );

  const handleNewChatSession = useCallback(async () => {
    if (startingSessionRef.current) return;
    const prev = keyStateRef.current.activeSession;
    if (prev?.cwdMissing || prev?.readOnlyReason === 'cwd_missing') {
      if (activeWorkspace) {
        setActiveWorkspaceId(activeWorkspace.id);
      }
      setHeroTarget({ mode: 'main' });
      setModal(null);
      setSelectedRightFile(null);
      setScreen('hero');
      return;
    }
    const cwd = prev?.cwd || activeWorkspace?.path;
    if (!cwd) {
      handleNewSession();
      return;
    }
    startingSessionRef.current = true;
    setStartingSession(true);
    try {
      if (prev?.id && prev.running) {
        void api.abortSession(prev.id).catch(() => {});
      }
      const fallbackModel =
        heroModel &&
        models.some(
          (m) => m.provider === heroModel.provider && m.id === heroModel.id && m.available,
        )
          ? heroModel
          : null;
      const provider = prev?.model?.provider || fallbackModel?.provider;
      const modelId = prev?.model?.id || fallbackModel?.id;
      const thinkingLevel = prev?.thinkingLevel || heroThinking;
      const created = await api.createSession(cwd, {
        provider,
        modelId,
        thinkingLevel,
      });
      skipSnapshotRef.current = true;
      setStreamingText('');
      setStreamingThinking('');
      setThinkingActive(false);
      setTurnThinkingSec({});
      setActiveTools([]);
      setComposerRefs([]);
      setActiveSession(created);
      setScreen('chat');
      setComposerFocusSeq((n) => n + 1);
      void refreshSessions();
      showToast('New session started');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create session', 'error');
    } finally {
      startingSessionRef.current = false;
      setStartingSession(false);
    }
  }, [
    activeWorkspace,
    handleNewSession,
    heroModel,
    heroThinking,
    models,
    refreshSessions,
    showToast,
  ]);

  const handleUpdateWorkspace = useCallback(
    async (id: string, patch: { name?: string; pinned?: boolean; archived?: boolean }) => {
      try {
        const updated = await api.updateWorkspace(id, patch);
        setWorkspaces((prev) => prev.map((w) => (w.id === id ? updated : w)));
        if (patch.archived === true && activeWorkspaceId === id) {
          setActiveWorkspaceId(null);
          setHeroTarget({ mode: 'main' });
        }
        if (patch.name !== undefined) {
          showToast(`Project renamed: "${updated.name}"`);
        } else if (patch.archived !== undefined) {
          showToast(patch.archived ? `Archived "${updated.name}"` : `Restored "${updated.name}"`);
        } else if (patch.pinned !== undefined) {
          showToast(patch.pinned ? `Pinned "${updated.name}"` : `Unpinned "${updated.name}"`);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update project', 'error');
      }
    },
    [activeWorkspaceId, showToast],
  );

  const handleRemoveWorkspace = useCallback(
    async (id: string) => {
      try {
        await api.removeWorkspace(id);
        setWorkspaces((prev) => prev.filter((w) => w.id !== id));
        setWorktrees((prev) => prev.filter((wt) => wt.workspaceId !== id));
        setWorktreeTombstones((prev) => prev.filter((t) => t.workspaceId !== id));
        if (activeWorkspaceId === id) {
          setActiveWorkspaceId(null);
          setHeroTarget({ mode: 'main' });
        }
        showToast('Workspace removed');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Remove failed', 'error');
      }
    },
    [activeWorkspaceId, showToast],
  );

  const handleOpenWorkspaceHost = useCallback((ws: Workspace) => {
    dismissSidebarOverlay();
    setActiveWorkspaceId(ws.id);
    setModal('host');
  }, [dismissSidebarOverlay]);

  const handleOpenWorkspaceSettings = useCallback((ws: Workspace, tab: 'prompt' | 'extensions') => {
    dismissSidebarOverlay();
    setActiveWorkspaceId(ws.id);
    setSettingsTab(tab);
    setSettingsScope('project');
    setModal('settings');
  }, [dismissSidebarOverlay]);

  const handleUpdateSessionMeta = useCallback(
    async (id: string, patch: { pinned?: boolean; archived?: boolean }) => {
      try {
        const res = await api.updateSessionMeta(id, patch);
        setSessions((prev) =>
          prev.map((s) =>
            s.id === id ? { ...s, pinned: res.pinned, archived: res.archived } : s,
          ),
        );
        if (patch.archived !== undefined) {
          showToast(patch.archived ? 'Session archived' : 'Session restored');
        } else if (patch.pinned !== undefined) {
          showToast(patch.pinned ? 'Session pinned' : 'Session unpinned');
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update session', 'error');
      }
    },
    [showToast],
  );

  const handleRenameSession = useCallback(
    async (id: string, name: string) => {
      try {
        const res = await api.renameSession(id, name);
        const nextName = res.name || name;
        setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, name: nextName } : s)));
        setActiveSession((prev) => (prev && prev.id === id ? { ...prev, name: nextName } : prev));
        const cached = sessionCacheRef.current.get(id);
        if (cached) {
          sessionCacheRef.current.set(id, { ...cached, name: nextName });
        }
        showToast(`Session renamed: "${nextName}"`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Rename failed', 'error');
      }
    },
    [showToast],
  );

  const handleDeleteSession = useCallback(
    async (id: string) => {
      try {
        await api.deleteSession(id);
        sessionCacheRef.current.delete(id);
        setSessions((prev) => prev.filter((s) => s.id !== id));
        if (keyStateRef.current.activeSession?.id === id) {
          setActiveSession(null);
          setScreen('hero');
        }
        showToast('Session deleted');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Delete failed', 'error');
      }
    },
    [showToast],
  );

  const handleSelectSession = useCallback((s: SessionSummary) => {
    dismissSidebarOverlay();
    void openSession(s);
  }, [dismissSidebarOverlay, openSession]);

  const handleStartSession = useCallback((prompt: string, images?: ImagePayload[]) => {
    void startSessionFromHero(prompt, images);
  }, [startSessionFromHero]);

  const handleRemoveRef = useCallback((ref: string) => {
    setComposerRefs((prev) => prev.filter((r) => r !== ref));
  }, []);

  const handleInsertRef = useCallback((ref: string) => {
    setComposerRefs((prev) => (prev.includes(ref) ? prev : [...prev, ref]));
    dismissRightOverlay();
    showToast(`Inserted ${ref} into composer`);
  }, [dismissRightOverlay, showToast]);

  const handleSend = useCallback((text: string, images?: ImagePayload[]) => {
    const id = keyStateRef.current.activeSession?.id;
    if (!id) return;
    setComposerRefs([]);
    void api.sendPrompt(id, text, images).catch((err) => {
      showToast(err instanceof Error ? err.message : 'Send failed', 'error');
    });
  }, [showToast]);

  const handleSteer = useCallback((text: string, images?: ImagePayload[]) => {
    const id = keyStateRef.current.activeSession?.id;
    if (!id) return;
    setComposerRefs([]);
    void api
      .steerSession(id, text, images)
      .then(() => {
        showToast('Steer queued');
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : 'Steer failed', 'error');
      });
  }, [showToast]);

  const handleFollowUp = useCallback((text: string, images?: ImagePayload[]) => {
    const id = keyStateRef.current.activeSession?.id;
    if (!id) return;
    setComposerRefs([]);
    void api
      .followUpSession(id, text, images)
      .then(() => {
        showToast('Follow-up queued');
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : 'Follow-up failed', 'error');
      });
  }, [showToast]);

  const handleAbort = useCallback(() => {
    const id = keyStateRef.current.activeSession?.id;
    if (!id) return;
    void api.abortSession(id);
    showToast('Run aborted');
  }, [showToast]);

  const handleRetry = useCallback(() => {
    const id = keyStateRef.current.activeSession?.id;
    if (!id) return;
    void api.retrySession(id).catch((err) => {
      showToast(err instanceof Error ? err.message : 'Retry failed', 'error');
    });
  }, [showToast]);

  const handleCompact = useCallback((instructions?: string) => {
    const id = keyStateRef.current.activeSession?.id;
    if (!id) return;
    setCompacting(true);
    void api
      .compactSession(id, instructions ?? '')
      .then(() => api.getSession(id))
      .then((fresh) => {
        setActiveSession(fresh);
        showToast('Context compacted');
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : 'Compaction failed', 'error');
      })
      .finally(() => {
        setCompacting(false);
      });
  }, [showToast]);

  const handleReconnectWS = useCallback(() => {
    skipSnapshotRef.current = false;
    setWsReconnectSeq((n) => n + 1);
  }, []);

  const handleResizeRightPanel = useCallback(
    (width: number) => {
      void updatePrefs({ rightPanelWidth: width });
    },
    [updatePrefs],
  );

  const handleWorktreeDeleted = useCallback(
    async (workspaceId: string, wtPath: string, archivedSessionIds?: string[]) => {
      const archivedSet = new Set(archivedSessionIds ?? []);
      for (const id of archivedSet) {
        sessionCacheRef.current.delete(id);
      }
      if (archivedSet.size > 0) {
        setSessions((prev) =>
          prev.map((s) =>
            archivedSet.has(s.id)
              ? {
                  ...s,
                  archived: true,
                  cwdMissing: true,
                  readOnly: true,
                  readOnlyReason: 'cwd_missing',
                }
              : s,
          ),
        );
      }

      const normWt = normPath(wtPath);
      setWorktrees((prev) => prev.filter((w) => normPath(w.path) !== normWt));
      setHeroTarget((cur) =>
        cur.mode === 'existing_worktree' && normPath(cur.path) === normWt
          ? { mode: 'main' }
          : cur,
      );

      await refreshWorkspaces(true);

      const curSession = keyStateRef.current.activeSession;
      const activeWasDeleted =
        Boolean(curSession) &&
        (archivedSet.has(curSession!.id) || normPath(curSession!.cwd) === normWt);

      if (activeWasDeleted) {
        setActiveSession(null);
        setScreen('hero');
        if (workspaceId === activeWorkspace?.id) {
          void refreshDiff(workspaceId, null);
        }
      } else if (workspaceId === activeWorkspace?.id) {
        const nextWtPath =
          activeWorktreePath && normPath(activeWorktreePath) !== normWt
            ? activeWorktreePath
            : null;
        void refreshDiff(workspaceId, nextWtPath);
      }
    },
    [activeWorkspace?.id, activeWorktreePath, refreshDiff, refreshWorkspaces],
  );

  const handleRemoveWorktree = useCallback(
    async (
      workspaceId: string,
      wtPath: string,
      opts?: { force?: boolean; deleteBranch?: boolean },
    ) => {
      try {
        const res = await api.removeWorktree(workspaceId, wtPath, opts);
        await handleWorktreeDeleted(workspaceId, wtPath, res.archivedSessionIds);
        if (res.branchDeleteError) {
          showToast(`Worktree deleted; branch delete failed: ${res.branchDeleteError}`, 'warning');
        } else {
          showToast(res.branchDeleted ? 'Worktree and branch deleted' : 'Worktree deleted');
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          if (err.data?.code === 'worktree_dirty') {
            throw err;
          }
          if (err.data?.code === 'session_running') {
            showToast(err.message, 'warning');
            return;
          }
        }
        showToast(err instanceof Error ? err.message : 'Delete failed', 'error');
      }
    },
    [handleWorktreeDeleted, showToast],
  );

  const handleMergeWorktree = useCallback(
    async (
      workspaceId: string,
      wtPath: string,
      opts?: {
        squash?: boolean;
        deleteWorktree?: boolean;
        deleteBranch?: boolean;
        forceDelete?: boolean;
      },
    ) => {
      try {
        const res = await api.gitMerge(workspaceId, { worktreePath: wtPath, ...opts });
        if (res.worktreeDeleted) {
          await handleWorktreeDeleted(workspaceId, wtPath, res.archivedSessionIds);
        } else if (workspaceId === activeWorkspace?.id) {
          void refreshDiff(workspaceId, activeWorktreePath ?? null);
        }
        if (res.worktreeRemoveError) {
          showToast(
            `Merged ${res.sourceBranch} -> ${res.targetBranch}, but worktree removal failed: ${res.worktreeRemoveError}`,
            'warning',
          );
        } else if (res.branchDeleteError) {
          showToast(
            `Merged ${res.sourceBranch} -> ${res.targetBranch}; branch delete failed: ${res.branchDeleteError}`,
            'warning',
          );
        } else {
          showToast(`Merged: ${res.sourceBranch} -> ${res.targetBranch}`);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          if (err.data?.code === 'worktree_dirty') {
            throw err;
          }
          if (err.data?.code === 'session_running') {
            showToast(err.message, 'warning');
            return;
          }
          if (err.data?.code === 'merge_conflict' || Array.isArray(err.data?.conflicts)) {
            const conflicts = Array.isArray(err.data?.conflicts)
              ? err.data.conflicts.filter((c): c is string => typeof c === 'string')
              : [];
            const list = conflicts.length > 0 ? `: ${conflicts.slice(0, 4).join(', ')}` : '';
            showToast(`Merge conflict (automatically aborted)${list}`, 'error');
            return;
          }
        }
        showToast(err instanceof Error ? err.message : 'Merge failed', 'error');
      }
    },
    [activeWorktreePath, handleWorktreeDeleted, refreshDiff, showToast],
  );

  const openForkModal = useCallback(
    async (sess: SessionSummary | SessionDetail, defaultTargetCwd?: string) => {
      if (sess.running) {
        showToast('Cannot fork while session is running', 'warning');
        return;
      }
      const ws = resolveWorkspaceForCWD(sess.cwd);
      if (!ws) {
        showToast('Session directory is not inside a registered workspace', 'warning');
        return;
      }
      const seq = ++forkOpenSeqRef.current;
      let hasUncommittedChanges = false;
      if (!sess.cwdMissing && sess.readOnlyReason !== 'cwd_missing') {
        if (sess.id === keyStateRef.current.activeSession?.id) {
          hasUncommittedChanges = diffFiles.length > 0;
        } else {
          const matchedWt = worktrees.find((wt) => normPath(wt.path) === normPath(sess.cwd));
          try {
            const diffRes = await api.workspaceDiff(ws.id, matchedWt?.path);
            hasUncommittedChanges = (diffRes.files?.length ?? 0) > 0;
          } catch {
            hasUncommittedChanges = false;
          }
        }
      }
      if (seq !== forkOpenSeqRef.current) return;
      dismissSidebarOverlay();
      setForkModalState({
        open: true,
        session: sess,
        workspace: ws,
        defaultTargetCwd,
        hasUncommittedChanges,
      });
    },
    [diffFiles.length, dismissSidebarOverlay, resolveWorkspaceForCWD, showToast, worktrees],
  );

  const handleForkSession = useCallback(
    async (payload: {
      cwd?: string;
      createWorktree?: { workspaceId: string; branch: string; baseBranch?: string };
      uncommittedMode?: 'clean' | 'copy';
    }) => {
      if (!forkModalState) return;
      const targetWsId = payload.createWorktree?.workspaceId ?? forkModalState.workspace.id;
      const res = await api.forkSession(forkModalState.session.id, payload);
      if (res.worktree) {
        const wt = res.worktree;
        setWorktrees((prev) => [...prev.filter((w) => normPath(w.path) !== normPath(wt.path)), wt]);
      }
      skipSnapshotRef.current = true;
      setStreamingText('');
      setStreamingThinking('');
      setThinkingActive(false);
      setTurnThinkingSec({});
      setActiveTools([]);
      setComposerRefs([]);
      setActiveWorkspaceId(targetWsId);
      setHeroTarget({ mode: 'main' });
      setActiveSession(res.session);
      setScreen('chat');
      setComposerFocusSeq((n) => n + 1);
      setForkModalState(null);
      setModal(null);
      void refreshSessions();
      showToast(res.worktree ? `Forked session into ${res.worktree.branch}` : 'Session forked');
    },
    [forkModalState, refreshSessions, showToast],
  );

  const handleTakeover = useCallback(() => {
    const id = keyStateRef.current.activeSession?.id;
    if (!id) return;
    void api
      .takeoverSession(id)
      .then((taken) => {
        skipSnapshotRef.current = true;
        setActiveSession(taken);
        if (!taken.readOnly) {
          setWsReconnectSeq((n) => n + 1);
        }
        showToast(taken.readOnly ? 'CLI still holds the lock' : 'Session taken over');
      })
      .catch((err) =>
        showToast(err instanceof Error ? err.message : 'Takeover failed', 'error'),
      );
  }, [showToast]);

  const handleSelectModel = useCallback((provider: string, id: string) => {
    const sessId = keyStateRef.current.activeSession?.id;
    if (!sessId) return;
    void api
      .setSessionModel(sessId, provider, id)
      .then((m) => {
        setActiveSession((prev) => (prev ? { ...prev, model: m } : prev));
        showToast(`Model: ${m.name}`);
      })
      .catch((err) =>
        showToast(err instanceof Error ? err.message : 'Failed to switch model', 'error'),
      );
  }, [showToast]);

  const handleSelectThinking = useCallback((level: string) => {
    const sessId = keyStateRef.current.activeSession?.id;
    if (!sessId) return;
    void api
      .setSessionThinking(sessId, level)
      .then((res) => {
        setActiveSession((prev) => (prev ? { ...prev, thinkingLevel: res.level } : prev));
      })
      .catch((err) =>
        showToast(err instanceof Error ? err.message : 'Failed to switch thinking level', 'error'),
      );
  }, [showToast]);

  const handleToggleChecks = useCallback(
    (enabled: boolean) => {
      const sess = keyStateRef.current.activeSession;
      if (!sess || sess.readOnly) return;
      void api
        .setSessionChecks(sess.id, enabled)
        .then((res) => {
          setActiveSession((prev) =>
            prev && prev.id === sess.id
              ? {
                  ...prev,
                  checksEnabled: res.checksEnabled,
                  checksBusy: res.checksBusy,
                  checks: res.checks,
                }
              : prev,
          );
          showToast(res.checksEnabled ? 'Background checks enabled' : 'Background checks disabled');
        })
        .catch((err) => {
          showToast(err instanceof Error ? err.message : 'Failed to toggle checks', 'error');
        });
    },
    [showToast],
  );

  const handleToggleAutoApprove = useCallback(
    (enabled: boolean) => {
      const sess = keyStateRef.current.activeSession;
      if (!sess || sess.readOnly) return;
      void api
        .setSessionAutoApprove(sess.id, enabled)
        .then((res) => {
          setActiveSession((prev) => {
            if (!prev || prev.id !== sess.id) return prev;
            const ui = prev.ui ?? defaultUISnapshot();
            return { ...prev, ui: { ...ui, autoApprove: res.autoApprove } };
          });
          showToast(
            res.autoApprove
              ? 'Auto-approve enabled for this session'
              : 'Auto-approve disabled for this session',
          );
        })
        .catch((err) => {
          showToast(err instanceof Error ? err.message : 'Failed to toggle auto-approve', 'error');
        });
    },
    [showToast],
  );

  const handleOpenRight = useCallback((tab: RightTab, filePath?: string) => {
    setRightTab(tab);
    if (filePath) setSelectedRightFile(filePath);
    openRightPanel();
  }, [openRightPanel]);

  const handleRefreshDiffClick = useCallback(() => {
    void refreshDiff();
  }, [refreshDiff]);

  useEffect(() => {
    if (!activeSessionId) {
      setSessionCommands([]);
      return;
    }
    let cancelled = false;
    api
      .getSessionCommands(activeSessionId)
      .then((res) => {
        if (!cancelled) setSessionCommands(res.commands ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeSessionId]);

  const handleKillJob = useCallback((jobId: string) => {
    const sessId = keyStateRef.current.activeSession?.id;
    if (!sessId) return;
    void api.killSessionJob(sessId, jobId).then(() => {
      showToast(`Stopped job ${jobId}`);
    });
  }, [showToast]);

  const handleMessageJob = useCallback(async (jobId: string, text: string) => {
    const sessId = keyStateRef.current.activeSession?.id;
    if (!sessId) return;
    try {
      await api.messageSessionJob(sessId, jobId, text);
      showToast(`Sent message to ${jobId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Send failed', 'error');
    }
  }, [showToast]);

  const handleWorkflowAction = useCallback((action: string, payload?: Record<string, unknown>) => {
    const sessId = keyStateRef.current.activeSession?.id;
    if (!sessId) return;
    void api
      .workflowAction(sessId, action, payload)
      .then((wf) => {
        setActiveSession((prev) => (prev ? { ...prev, workflow: wf } : prev));
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : 'Workflow action failed', 'error');
      });
  }, [showToast]);

  const handlePrefillCommand = useCallback((cmd: string) => {
    draftSeqRef.current += 1;
    setExternalDraft({ seq: draftSeqRef.current, mode: 'set', text: cmd });
    dismissRightOverlay();
  }, [dismissRightOverlay]);

  const handleSelectHeroModel = useCallback((provider: string, id: string) => {
    setHeroModel({ provider, id });
  }, []);

  const handleReloadModels = useCallback(() => {
    void loadModels(activeWorkspace?.path);
  }, [activeWorkspace?.path, loadModels]);

  const handleOpenModelSettings = useCallback(() => {
    setSettingsTab('models');
    setSettingsScope('global');
    setModal('settings');
  }, []);

  const effectiveHeroModel = useMemo<SelectedModelRef | null>(() => {
    if (heroModel) {
      const m = models.find((x) => x.provider === heroModel.provider && x.id === heroModel.id);
      return m ? { provider: m.provider, id: m.id, name: m.name } : heroModel;
    }
    const firstAvail = models.find((m) => m.available);
    if (firstAvail) {
      return { provider: firstAvail.provider, id: firstAvail.id, name: firstAvail.name };
    }
    return null;
  }, [heroModel, models]);

  const runningJobs = (activeSession?.jobs ?? EMPTY_JOBS).filter((j) => j.status === 'running').length;
  const activeCheckErrors = (activeSession?.checks?.diagnostics ?? []).filter(
    (d) => d.severity === 'error',
  ).length;
  const terminalOpen = Boolean(prefs.terminalOpen);
  const effectiveTerminalHeight =
    terminalDragHeight ??
    (prefs.terminalHeight && prefs.terminalHeight >= 120 && prefs.terminalHeight <= 520
      ? prefs.terminalHeight
      : DEFAULT_TERMINAL_HEIGHT);
  const terminalCwd = activeCwdMissing
    ? (activeWorkspace?.path || '')
    : (activeWorktreePath || activeSession?.cwd || activeWorkspace?.path || '');

  const startTerminalResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = effectiveTerminalHeight;
      let latestH = startH;
      setTerminalDragHeight(startH);
      const onMove = (ev: PointerEvent) => {
        const maxH = Math.max(180, Math.min(520, window.innerHeight - 240));
        latestH = Math.round(Math.min(maxH, Math.max(120, startH + (startY - ev.clientY))));
        setTerminalDragHeight(latestH);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        setTerminalDragHeight(null);
        if (latestH !== startH) {
          void updatePrefs({ terminalHeight: latestH });
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [effectiveTerminalHeight, updatePrefs],
  );

  const heroRecentSessions = useMemo(() => {
    if (!activeWorkspace) return [];
    const prefix = normPath(activeWorkspace.path);
    const wsWorktreePaths = new Set(
      worktrees
        .filter((wt) => wt.workspaceId === activeWorkspace.id)
        .map((wt) => normPath(wt.path)),
    );
    const wsTombstonePaths = new Set(
      worktreeTombstones
        .filter((t) => t.workspaceId === activeWorkspace.id)
        .map((t) => normPath(t.path)),
    );
    return sessions.filter((s) => {
      if (s.archived) return false;
      const normCwd = normPath(s.cwd);
      if (!normCwd) return false;
      if (
        prefix &&
        (normCwd === prefix ||
          (prefix === '/' ? normCwd.startsWith('/') : normCwd.startsWith(prefix + '/')))
      ) {
        return true;
      }
      return wsWorktreePaths.has(normCwd) || wsTombstonePaths.has(normCwd);
    });
  }, [activeWorkspace, sessions, worktrees, worktreeTombstones]);

  return (
    <div
      className={styles.stage}
      data-sidebar-hidden={String(effectiveSidebarHidden)}
      data-sidebar-overlay={String(isSidebarOverlay)}
      data-right-overlay={String(isRightOverlay)}
    >
      <TopBar
        sidebarHidden={effectiveSidebarHidden}
        rightOpen={rightOpen}
        terminalOpen={terminalOpen}
        workspaceName={activeWorkspace?.name ?? ''}
        branch={branch}
        hostLabel={hostLabel}
        isRemote={hostLabel !== 'Local'}
        runningJobs={runningJobs}
        wsState={wsState}
        appUpdate={appUpdate}
        bindings={bindings}
        onToggleSidebar={handleToggleSidebar}
        onOpenCommandPalette={handleOpenCommandPalette}
        onOpenHostModal={handleOpenHostModal}
        onOpenJobs={handleOpenJobs}
        onOpenAppUpdate={handleOpenAppUpdate}
        onReconnectWS={handleReconnectWS}
        onToggleTerminal={handleToggleTerminal}
        onToggleRight={handleToggleRight}
        onOpenSettings={handleOpenSettings}
      />

      <div className={styles.body}>
        <Sidebar
          workspaces={workspaces}
          worktrees={worktrees}
          worktreeTombstones={worktreeTombstones}
          sessions={sessions}
          activeSessionId={activeSession?.id ?? null}
          activeWorkspaceId={activeWorkspace?.id ?? null}
          activeWorkspaceDirtyCount={diffFiles.length}
          activeCheckErrors={activeCheckErrors}
          agentDir={daemonInfo?.agentDir ?? '~/.micropi/agent'}
          creatingSession={startingSession}
          onNewSession={handleNewSession}
          onNewSessionInWorkspace={handleCreateSessionForWorkspace}
          onSelectSession={handleSelectSession}
          onUpdateWorkspace={handleUpdateWorkspace}
          onRemoveWorkspace={handleRemoveWorkspace}
          onOpenWorkspaceHost={handleOpenWorkspaceHost}
          onOpenWorkspaceSettings={handleOpenWorkspaceSettings}
          onUpdateSessionMeta={handleUpdateSessionMeta}
          onRenameSession={handleRenameSession}
          onDeleteSession={handleDeleteSession}
          onForkSession={(sess) => void openForkModal(sess)}
          onOpenHostModal={handleOpenHostModal}
          onOpenSettings={handleOpenSettings}
          ariaHidden={effectiveSidebarHidden}
        />

        {isSidebarOverlay && sidebarOverlayOpen && (
          <div
            className={styles.drawerBackdrop}
            data-testid="sidebar-backdrop"
            aria-hidden="true"
            onClick={() => setSidebarOverlayOpen(false)}
          />
        )}

        <div className={styles.workspaceShell}>
          <div className={styles.workspaceMainRow}>
            <main className={styles.mainCol}>
              {screen === 'hero' || !activeSession ? (
                <HeroScreen
                  theme={resolvedTheme}
                  workspace={activeWorkspace}
                  isGitRepo={isGitRepo}
                  branch={branch}
                  changedFilesCount={diffFiles.length}
                  recentSessions={heroRecentSessions}
                  target={heroTarget}
                  worktrees={worktrees}
                  busy={startingSession}
                  models={models}
                  modelsLoading={modelsLoading}
                  selectedModel={effectiveHeroModel}
                  thinkingLevel={heroThinking}
                  onChangeTarget={setHeroTarget}
                  onOpenHostModal={handleOpenHostModal}
                  onOpenPromptSettings={handleOpenPromptSettings}
                  onSelectModel={handleSelectHeroModel}
                  onSelectThinking={setHeroThinking}
                  onReloadModels={handleReloadModels}
                  onManageProviders={handleOpenModelSettings}
                  onSelectSession={handleSelectSession}
                  onToast={showToast}
                  onStartSession={handleStartSession}
                />
              ) : (
                <ChatView
                  session={activeSession}
                  workspaceId={activeWorkspace?.id ?? null}
                  worktreePath={activeWorktreePath}
                  workspaceName={activeWorkspace?.name ?? ''}
                  branch={branch}
                  diffFiles={diffFiles}
                  models={models}
                  modelsLoading={modelsLoading}
                  commands={sessionCommands}
                  streamingText={streamingText}
                  streamingThinking={streamingThinking}
                  thinkingActive={thinkingActive}
                  turnThinkingSec={turnThinkingSec}
                  activeTools={activeTools}
                  queuedSteering={queuedSteering}
                  queuedFollowUp={queuedFollowUp}
                  compacting={compacting}
                  searchOpen={chatSearchOpen}
                  composerRefs={composerRefs}
                  externalDraft={externalDraft}
                  composerFocusSeq={composerFocusSeq}
                  collapseThinkingDefault={collapseThinkingDefault}
                  onSyncDraft={handleSyncDraft}
                  onRemoveRef={handleRemoveRef}
                  onSend={handleSend}
                  onSteer={handleSteer}
                  onFollowUp={handleFollowUp}
                  onAbort={handleAbort}
                  onRetry={handleRetry}
                  onCompact={handleCompact}
                  onNewSession={() => void handleNewChatSession()}
                  onToggleSearch={setChatSearchOpen}
                  onTakeover={handleTakeover}
                  onSelectModel={handleSelectModel}
                  onSelectThinking={handleSelectThinking}
                  onToggleChecks={handleToggleChecks}
                  onToggleAutoApprove={handleToggleAutoApprove}
                  onReloadModels={handleReloadModels}
                  onManageProviders={handleOpenModelSettings}
                  onOpenRight={handleOpenRight}
                  onOpenHostModal={handleOpenHostModal}
                  onForkSession={(defaultTargetCwd) => {
                    if (activeSession) void openForkModal(activeSession, defaultTargetCwd);
                  }}
                  onUIResponse={handleUIResponse}
                  onWorkflowAction={handleWorkflowAction}
                  onToast={showToast}
                />
              )}
            </main>

            {rightOpen && (
              <RightPanel
                sessionId={activeSession?.id ?? null}
                workspaceId={activeWorkspace?.id ?? null}
                cwd={
                  activeCwdMissing
                    ? (activeWorkspace?.path || '')
                    : (activeSession?.cwd || activeWorkspace?.path || '')
                }
                worktreePath={activeCwdMissing ? undefined : activeWorktreePath}
                branch={branch}
                isGitRepo={isGitRepo}
                activeTab={rightTab}
                theme={resolvedTheme}
                width={prefs.rightPanelWidth}
                overlay={isRightOverlay}
                diffFiles={diffFiles}
                jobs={activeSession?.jobs ?? EMPTY_JOBS}
                workflow={activeSession?.workflow}
                checksEnabled={Boolean(activeSession?.checksEnabled)}
                checksBusy={Boolean(activeSession?.checksBusy)}
                checks={activeSession?.checks}
                selectedFile={selectedRightFile}
                sessionRunning={Boolean(activeSession?.running)}
                cwdMissing={activeCwdMissing}
                onSelectTab={setRightTab}
                onResizeWidth={handleResizeRightPanel}
                onClose={handleCloseRight}
                onRefreshDiff={handleRefreshDiffClick}
                onMergeWorktree={handleMergeWorktree}
                onWorktreesChanged={() => refreshWorkspaces(true)}
                onInsertRef={handleInsertRef}
                onKillJob={handleKillJob}
                onMessageJob={handleMessageJob}
                onWorkflowAction={handleWorkflowAction}
                onSendCommand={handlePrefillCommand}
                onToast={showToast}
              />
            )}
          </div>

          {terminalOpen && (
            <section
              className={styles.terminalDrawer}
              style={{ height: effectiveTerminalHeight }}
              aria-label="Bottom terminal"
            >
              <div
                className={styles.terminalResizeHandle}
                title="Resize terminal (double-click to reset)"
                onPointerDown={startTerminalResize}
                onDoubleClick={() => void updatePrefs({ terminalHeight: DEFAULT_TERMINAL_HEIGHT })}
              />
              <div className={styles.terminalDrawerHead}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                  <TerminalIcon size={12.5} />
                  <span style={{ fontWeight: 500, color: 'var(--ink-primary)' }}>Terminal</span>
                  {terminalCwd && (
                    <span
                      className="mono"
                      style={{
                        fontSize: 11,
                        color: 'var(--ink-caption)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {terminalCwd}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="dsh-icon-btn"
                  style={{ width: 22, height: 22 }}
                  title="Close bottom terminal"
                  onClick={handleToggleTerminal}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
              <div className={styles.terminalDrawerBody}>
                {terminalCwd ? (
                  <Suspense fallback={<div style={{ padding: 14, fontSize: 12, color: 'var(--ink-tertiary)' }}>Loading terminal…</div>}>
                    <TerminalTab cwd={terminalCwd} theme={resolvedTheme} />
                  </Suspense>
                ) : (
                  <div style={{ padding: 14, fontSize: 12, color: 'var(--ink-tertiary)' }}>
                    Select a workspace to start a terminal.
                  </div>
                )}
              </div>
            </section>
          )}

          {isRightOverlay && rightOpen && (
            <div
              className={styles.drawerBackdrop}
              data-testid="right-panel-backdrop"
              aria-hidden="true"
              onClick={() => setRightOverlayOpen(false)}
            />
          )}
        </div>
      </div>

      {modal === 'palette' && (
        <CommandPalette
          workspaceId={activeWorkspace?.id ?? null}
          worktreePath={activeWorktreePath}
          sessions={sessions}
          bindings={bindings}
          hasActiveSession={Boolean(activeSession)}
          checksEnabled={Boolean(activeSession?.checksEnabled)}
          theme={resolvedTheme}
          onClose={() => setModal(null)}
          onOpenFile={(relPath) => {
            setSelectedRightFile(relPath);
            setRightTab('files');
            if (activeSession) setScreen('chat');
            openRightPanel();
          }}
          onSelectSession={(id) => {
            const target = sessions.find((s) => s.id === id);
            if (target) handleSelectSession(target);
          }}
          onNewSession={handleNewSession}
          onOpenRight={handleOpenRight}
          onToggleSidebar={handleToggleSidebar}
          onToggleTerminal={handleToggleTerminal}
          onToggleChecks={handleToggleChecks}
          onToggleTheme={handleToggleTheme}
          onOpenHostModal={handleOpenHostModal}
          onOpenSettings={() => {
            dismissSidebarOverlay();
            setSettingsScope('global');
            setModal('settings');
          }}
          onCompact={() => handleCompact()}
        />
      )}

      {modal === 'settings' && (
        <SettingsModal
          initialTab={settingsTab}
          initialScope={settingsScope}
          workspace={activeWorkspace}
          daemonInfo={daemonInfo}
          appUpdate={appUpdate}
          appUpdateChecking={appUpdateChecking}
          appUpdating={appUpdating}
          appRestarting={appRestarting}
          sshUpdatingAlias={sshUpdatingAlias}
          prefs={prefs}
          models={models}
          sshHosts={sshHosts}
          bindings={bindings}
          onClose={() => setModal(null)}
          onUpdatePrefs={(p) => void updatePrefs(p)}
          onSaveKeybindings={(next) => {
            setBindings(next);
            void api
              .putKeybindings(next)
              .then(() => showToast('Keyboard shortcuts saved'))
              .catch(() => showToast('Save failed', 'error'));
          }}
          onOpenHostModal={() => setModal('host')}
          onOpenRepoFile={(relPath) => {
            setSelectedRightFile(relPath);
            setRightTab('files');
            setScreen('chat');
            openRightPanel();
          }}
          onModelsChanged={handleReloadModels}
          onDefaultModelChanged={handleSelectHeroModel}
          onCheckAppUpdate={(force) => void handleCheckAppUpdate(force, false)}
          onApplyAppUpdate={() => void handleApplyAppUpdate()}
          onRestartDaemon={() => void handleRestartDaemon()}
          onUpdateSSHDaemon={(alias) => void handleUpdateSSHDaemon(alias)}
          onToast={showToast}
        />
      )}

      {modal === 'host' && (
        <HostWorktreeModal
          workspaces={workspaces}
          worktrees={worktrees}
          activeWorkspace={activeWorkspace}
          activeWorktreePath={activeWorktreePath}
          inChatSession={screen === 'chat' && Boolean(activeSession)}
          activeSession={activeSession}
          isGitRepo={isGitRepo}
          sshHosts={sshHosts}
          activeHostLabel={hostLabel}
          onClose={() => setModal(null)}
          onAddWorkspace={async (path, name) => {
            try {
              const ws = await api.addWorkspace(path, name);
              setWorkspaces((prev) => [...prev.filter((w) => w.id !== ws.id), ws]);
              setActiveWorkspaceId(ws.id);
              setHeroTarget({ mode: 'main' });
              showToast(`Added workspace "${ws.name}"`);
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Invalid workspace', 'error');
            }
          }}
          onSelectWorkspace={(ws) => {
            setActiveWorkspaceId(ws.id);
            setHeroTarget({ mode: 'main' });
          }}
          onRemoveWorkspace={handleRemoveWorkspace}
          onCreateWorktree={async (wsId, branchName) => {
            try {
              const wt = await api.createWorktree(wsId, branchName);
              setWorktrees((prev) => [...prev.filter((w) => normPath(w.path) !== normPath(wt.path)), wt]);
              const ws = workspaces.find((w) => w.id === wsId);
              if (screen === 'chat' && activeSession && ws) {
                await handleStartSessionInDir(ws, wt.path);
              } else {
                setHeroTarget({ mode: 'existing_worktree', path: wt.path });
              }
              showToast(`Created worktree ${wt.branch}`);
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Failed to create worktree', 'error');
            }
          }}
          onStartSessionInDir={handleStartSessionInDir}
          onSelectHeroTarget={(wtPath) => {
            setHeroTarget(wtPath ? { mode: 'existing_worktree', path: wtPath } : { mode: 'main' });
          }}
          onForkToWorktree={(wtPath) => {
            if (activeSession) void openForkModal(activeSession, wtPath);
          }}
          onRemoveWorktree={handleRemoveWorktree}
          onMergeWorktree={handleMergeWorktree}
          onConnectLocal={() => {
            void api
              .disconnectSSH()
              .catch(() => {})
              .finally(() => {
                const local = setConnection(getLocalConnection());
                sessionCacheRef.current.clear();
                setHostLabel(local.hostLabel);
                setActiveSession(null);
                setActiveWorkspaceId(null);
                setWorktreeTombstones([]);
                setHeroTarget({ mode: 'main' });
                setForkModalState(null);
                setHeroModel(null);
                setScreen('hero');
                setModal(null);
                showToast('Local upi-daemon active');
                void bootstrap();
              });
          }}
          onConnectSSHHost={async (alias) => {
            showToast(`Connecting to ${alias} (installs upi-daemon if needed)…`);
            try {
              const ep = await api.connectSSH(alias);
              setConnection(ep);
              sessionCacheRef.current.clear();
              setHostLabel(ep.hostLabel);
              setActiveSession(null);
              setActiveWorkspaceId(null);
              setWorktreeTombstones([]);
              setHeroTarget({ mode: 'main' });
              setForkModalState(null);
              setHeroModel(null);
              setScreen('hero');
              setModal(null);
              showToast(`Connected to ssh: ${alias}`);
              void bootstrap();
            } catch (err) {
              showToast(err instanceof Error ? err.message : String(err), 'error');
            }
          }}
        />
      )}

      {forkModalState?.open && (
        <ForkSessionModal
          sourceSession={forkModalState.session}
          workspace={forkModalState.workspace}
          worktrees={worktrees}
          defaultTargetCwd={forkModalState.defaultTargetCwd}
          hasUncommittedChanges={forkModalState.hasUncommittedChanges}
          onBusyChange={(busy) => {
            forkBusyRef.current = busy;
          }}
          onClose={() => {
            if (!forkBusyRef.current) setForkModalState(null);
          }}
          onFork={handleForkSession}
        />
      )}

      {authNeeded && (
        <div className={styles.connectOverlay}>
          <div className={styles.connectCard}>
            <div style={{ fontSize: 14.5, fontWeight: 500 }}>Connect to upi-daemon</div>
            <div style={{ fontSize: 12, color: 'var(--ink-tertiary)', lineHeight: '18px' }}>
              Enter the bearer token from <span className="mono">~/.micropi/app/daemon.json</span> (automatic when launched via <span className="mono">upi-desktop</span>).
            </div>
            <input
              type="text"
              className="dsh-input mono"
              placeholder="Base URL (blank = current host)"
              value={baseInput}
              onChange={(e) => setBaseInput(e.target.value)}
            />
            <input
              type="password"
              className="dsh-input mono"
              placeholder="Bearer token"
              value={tokenInput}
              autoFocus
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const next = setConnection({ baseUrl: baseInput, token: tokenInput });
                  setHostLabel(next.hostLabel);
                  void bootstrap();
                }
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="dsh-primary-btn"
                onClick={() => {
                  const next = setConnection({ baseUrl: baseInput, token: tokenInput });
                  setHostLabel(next.hostLabel);
                  void bootstrap();
                }}
              >
                Connect
              </button>
            </div>
          </div>
        </div>
      )}

      <div
        className={styles.toast}
        data-visible={String(toastState.visible)}
        data-kind={toastState.kind}
      >
        {toastState.msg}
      </div>
    </div>
  );
};
