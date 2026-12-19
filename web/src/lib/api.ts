import type {
  AppUpdateApplyResult,
  AppUpdateStatus,
  ChecksSnapshot,
  ConfiguredPackage,
  CustomModelConfig,
  CustomProviderSummary,
  DaemonInfo,
  DiffFile,
  DiscoveredLocalServer,
  FileNode,
  FSListResponse,
  HubMessage,
  ImagePayload,
  JobSnapshot,
  MemorySettings,
  MemorySnapshot,
  ModelSummary,
  PackageUpdate,
  PiCatalogHit,
  ProjectSearchHit,
  PromptsPayload,
  OAuthFlowSnapshot,
  ProviderAuthStatus,
  ProviderProbeResult,
  ReloadSummary,
  SessionDetail,
  SessionSummary,
  SlashCommandInfo,
  SSHHost,
  TranscriptEntry,
  UIPrefs,
  WorkflowSnapshot,
  Workspace,
  WorktreeLink,
  WorktreeTombstone,
} from './types';

const TOKEN_STORAGE_KEY = 'upi_daemon_token';
const BASE_STORAGE_KEY = 'upi_daemon_base';

export interface DaemonConnection {
  baseUrl: string;
  token: string;
  hostLabel: string;
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage?.getItem === 'function') {
      return localStorage;
    }
  } catch {
    // Node v26+ without --localstorage-file or restricted browser contexts may throw on access
  }
  return null;
}

function storageGet(key: string): string | null {
  try {
    return getStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    const s = getStorage();
    if (s && typeof s.setItem === 'function') s.setItem(key, value);
  } catch {
    // Ignore storage errors
  }
}

function storageRemove(key: string): void {
  try {
    const s = getStorage();
    if (s && typeof s.removeItem === 'function') s.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

function initialConnection(): DaemonConnection {
  if (typeof window === 'undefined') {
    return { baseUrl: '', token: '', hostLabel: 'Local' };
  }
  if (window.__UPI_DAEMON__) {
    return {
      baseUrl: window.__UPI_DAEMON__.baseUrl.replace(/\/$/, ''),
      token: window.__UPI_DAEMON__.token,
      hostLabel: window.__UPI_DAEMON__.hostLabel ?? 'Local',
    };
  }
  const params = new URLSearchParams(window.location.search);
  const urlToken = params.get('token');
  const urlBase = params.get('base');
  if (urlToken) {
    storageSet(TOKEN_STORAGE_KEY, urlToken);
    if (!urlBase) {
      storageRemove(BASE_STORAGE_KEY);
    }
    params.delete('token');
    const clean = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (clean ? '?' + clean : ''));
  }
  if (urlBase) {
    storageSet(BASE_STORAGE_KEY, urlBase.replace(/\/$/, ''));
  }
  return {
    baseUrl: (urlBase ?? storageGet(BASE_STORAGE_KEY) ?? '').replace(/\/$/, ''),
    token: urlToken ?? storageGet(TOKEN_STORAGE_KEY) ?? '',
    hostLabel: 'Local',
  };
}

let conn: DaemonConnection = initialConnection();
let localConn: DaemonConnection = { ...conn };

export function getConnection(): DaemonConnection {
  return conn;
}

export function getLocalConnection(): DaemonConnection {
  return localConn;
}

export function setConnection(next: Partial<DaemonConnection>): DaemonConnection {
  conn = {
    baseUrl: next.baseUrl !== undefined ? next.baseUrl.replace(/\/$/, '') : conn.baseUrl,
    token: next.token !== undefined ? next.token : conn.token,
    hostLabel: next.hostLabel !== undefined ? next.hostLabel : conn.hostLabel,
  };
  if (conn.hostLabel === 'Local') {
    localConn = { ...conn };
    if (conn.token) storageSet(TOKEN_STORAGE_KEY, conn.token);
    if (conn.baseUrl) storageSet(BASE_STORAGE_KEY, conn.baseUrl);
    else storageRemove(BASE_STORAGE_KEY);
  }
  return conn;
}

export function normPath(p?: string): string {
  const s = (p ?? '').trim().replace(/\/+$/, '');
  return s || (p?.trim().startsWith('/') ? '/' : '');
}

export interface ApiErrorData extends Record<string, unknown> {
  error?: string;
  code?: 'worktree_dirty' | 'session_running' | 'merge_conflict' | 'cli_locked' | 'cwd_missing' | string;
  dirtyCount?: number;
  conflicts?: string[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly data?: ApiErrorData;
  constructor(status: number, message: string, data?: ApiErrorData | Record<string, unknown>) {
    super(message);
    this.status = status;
    this.data = data as ApiErrorData | undefined;
  }
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  target: DaemonConnection = conn,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (target.token) headers['Authorization'] = `Bearer ${target.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${target.baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }
  if (!res.ok) {
    const obj =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as ApiErrorData)
        : undefined;
    const msg = obj && 'error' in obj ? String(obj.error) : `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, obj);
  }
  return parsed as T;
}

export function wsUrl(path: string, params: Record<string, string> = {}): string {
  const q = new URLSearchParams(params);
  if (conn.token) q.set('token', conn.token);
  if (conn.baseUrl) {
    const u = new URL(conn.baseUrl);
    const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${u.host}${path}?${q.toString()}`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}?${q.toString()}`;
}

export const api = {
  health: () => request<{ ok: boolean }>('GET', '/api/health'),
  info: () => request<DaemonInfo>('GET', '/api/info'),
  checkAppUpdate: (force = false) =>
    request<AppUpdateStatus>('GET', `/api/app/update${force ? '?force=1' : ''}`),
  applyAppUpdate: () => request<AppUpdateApplyResult>('POST', '/api/app/update'),
  restartApp: () => request<{ ok: boolean; restarting: boolean }>('POST', '/api/app/restart'),
  notify: (title: string, body: string) =>
    request<{ ok: boolean }>('POST', '/api/notify', { title, body }, localConn),
  sshHosts: () => request<{ hosts: SSHHost[] }>('GET', '/api/ssh/hosts', undefined, localConn),
  connectSSH: (alias: string) =>
    request<DaemonConnection>('POST', '/api/ssh/connect', { alias }, localConn),
  disconnectSSH: () =>
    request<{ disconnected: boolean }>('POST', '/api/ssh/disconnect', undefined, localConn),
  updateSSH: (alias: string) =>
    request<{ ok: boolean; alias: string }>('POST', '/api/ssh/update', { alias }, localConn),

  listDirs: (dirPath?: string, showHidden = false) => {
    const q = new URLSearchParams();
    if (dirPath) q.set('path', dirPath);
    if (showHidden) q.set('showHidden', '1');
    const qs = q.toString();
    return request<FSListResponse>('GET', `/api/fs/list${qs ? `?${qs}` : ''}`);
  },

  listWorkspaces: (refresh = false) =>
    request<{
      workspaces: Workspace[];
      worktrees: WorktreeLink[];
      worktreeTombstones?: WorktreeTombstone[];
    }>('GET', `/api/workspaces${refresh ? '?refresh=1' : ''}`),
  addWorkspace: (path: string, name?: string) =>
    request<Workspace>('POST', '/api/workspaces', { path, name }),
  updateWorkspace: (
    id: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean },
  ) => request<Workspace>('PATCH', `/api/workspaces/${encodeURIComponent(id)}`, patch),
  removeWorkspace: (id: string) =>
    request<{ removed: boolean }>('DELETE', `/api/workspaces/${encodeURIComponent(id)}`),
  createWorktree: (workspaceId: string, branch: string, baseBranch?: string) =>
    request<WorktreeLink>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/worktrees`,
      { branch, baseBranch },
    ),
  removeWorktree: (
    workspaceId: string,
    path: string,
    opts?: boolean | { force?: boolean; deleteBranch?: boolean },
  ) => {
    const resolved = typeof opts === 'boolean' ? { force: opts } : opts;
    return request<{
      removed: boolean;
      archivedSessionIds?: string[];
      branchDeleted?: boolean;
      branchDeleteError?: string;
    }>('DELETE', `/api/workspaces/${encodeURIComponent(workspaceId)}/worktrees`, {
      path,
      force: Boolean(resolved?.force),
      ...(resolved?.deleteBranch ? { deleteBranch: true } : {}),
    });
  },

  workspaceTree: (workspaceId: string, relPath = '', worktree?: string) => {
    const q = new URLSearchParams();
    if (relPath) q.set('path', relPath);
    if (worktree) q.set('worktree', worktree);
    return request<{ path: string; entries: FileNode[] }>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/tree?${q.toString()}`,
    );
  },
  readFile: (workspaceId: string, relPath: string, worktree?: string, highlight = false) => {
    const q = new URLSearchParams({ path: relPath });
    if (worktree) q.set('worktree', worktree);
    if (highlight) q.set('highlight', '1');
    return request<{ path: string; content: string; size: number; highlightedHtml?: string }>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/file?${q.toString()}`,
    );
  },
  writeFile: (workspaceId: string, relPath: string, content: string, worktree?: string) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ saved: boolean; path: string }>(
      'PUT',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/file${q}`,
      { path: relPath, content },
    );
  },
  workspaceDiff: (workspaceId: string, worktree?: string) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ isGit: boolean; branch: string; files: DiffFile[] }>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/diff${q}`,
    );
  },
  gitStage: (workspaceId: string, paths?: string[], worktree?: string) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ ok: boolean }>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git/stage${q}`,
      paths && paths.length > 0 ? { paths } : {},
    );
  },
  gitUnstage: (workspaceId: string, paths?: string[], worktree?: string) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ ok: boolean }>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git/unstage${q}`,
      paths && paths.length > 0 ? { paths } : {},
    );
  },
  gitDiscard: (workspaceId: string, paths: string[], worktree?: string) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ discarded: string[] }>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git/discard${q}`,
      { paths },
    );
  },
  gitCommit: (
    workspaceId: string,
    message: string,
    paths?: string[],
    worktree?: string,
    stagedOnly = false,
  ) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ output: string }>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git/commit${q}`,
      { message, paths, ...(stagedOnly ? { stagedOnly: true } : {}) },
    );
  },
  gitMerge: (
    workspaceId: string,
    opts: {
      worktreePath?: string;
      branch?: string;
      targetBranch?: string;
      squash?: boolean;
      deleteWorktree?: boolean;
      deleteBranch?: boolean;
      forceDelete?: boolean;
    },
  ) =>
    request<{
      merged: boolean;
      sourceBranch: string;
      targetBranch: string;
      output: string;
      worktreeDeleted?: boolean;
      worktreeRemoveError?: string;
      archivedSessionIds?: string[];
      branchDeleted?: boolean;
      branchDeleteError?: string;
    }>('POST', `/api/workspaces/${encodeURIComponent(workspaceId)}/git/merge`, opts),
  gitPush: (
    workspaceId: string,
    opts?: { remote?: string; branch?: string; setUpstream?: boolean },
    worktree?: string,
  ) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ output: string; remote: string; branch: string }>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git/push${q}`,
      opts ?? {},
    );
  },
  workspaceSearch: (workspaceId: string, query: string, worktree?: string) => {
    const q = new URLSearchParams({ q: query });
    if (worktree) q.set('worktree', worktree);
    return request<{ hits: ProjectSearchHit[]; ready: boolean }>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/search?${q.toString()}`,
    );
  },
  workspaceFiles: (workspaceId: string, query = '', worktree?: string, limit = 80) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (query) q.set('q', query);
    if (worktree) q.set('worktree', worktree);
    return request<{ files: string[] }>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files?${q.toString()}`,
    );
  },
  gitLog: (workspaceId: string, limit = 15, worktree?: string) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (worktree) q.set('worktree', worktree);
    return request<{ commits: import('./types').GitCommitSummary[] }>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git/log?${q.toString()}`,
    );
  },
  gitBranches: (workspaceId: string, worktree?: string) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ current: string; branches: import('./types').GitBranchSummary[] }>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git/branches${q}`,
    );
  },
  gitCheckout: (workspaceId: string, branch: string, create = false, worktree?: string) => {
    const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : '';
    return request<{ branch: string }>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git/checkout${q}`,
      { branch, create },
    );
  },

  listSessions: (cwd?: string) => {
    const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    return request<{ sessions: SessionSummary[] }>('GET', `/api/sessions${q}`);
  },
  createSession: (
    cwd: string,
    opts?: { provider?: string; modelId?: string; thinkingLevel?: string },
  ) =>
    request<SessionDetail>('POST', '/api/sessions', {
      cwd,
      ...(opts?.provider ? { provider: opts.provider } : {}),
      ...(opts?.modelId ? { modelId: opts.modelId } : {}),
      ...(opts?.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
    }),
  getSession: (id: string) =>
    request<SessionDetail>('GET', `/api/sessions/${encodeURIComponent(id)}`),
  deleteSession: (id: string) =>
    request<{ deleted: boolean; id: string }>('DELETE', `/api/sessions/${encodeURIComponent(id)}`),
  takeoverSession: (id: string) =>
    request<SessionDetail>('POST', `/api/sessions/${encodeURIComponent(id)}/takeover`),
  forkSession: (
    id: string,
    payload: {
      cwd?: string;
      createWorktree?: { workspaceId: string; branch: string; baseBranch?: string };
      uncommittedMode?: 'clean' | 'copy';
    },
  ) =>
    request<{ session: SessionDetail; worktree?: WorktreeLink }>(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/fork`,
      payload,
    ),
  sendPrompt: (id: string, prompt: string, images?: ImagePayload[]) =>
    request<{ accepted: boolean }>('POST', `/api/sessions/${encodeURIComponent(id)}/prompt`, {
      prompt,
      ...(images && images.length > 0 ? { images } : {}),
    }),
  steerSession: (id: string, text: string, images?: ImagePayload[]) =>
    request<{ queued: string }>('POST', `/api/sessions/${encodeURIComponent(id)}/steer`, {
      text,
      ...(images && images.length > 0 ? { images } : {}),
    }),
  followUpSession: (id: string, text: string, images?: ImagePayload[]) =>
    request<{ queued: string }>('POST', `/api/sessions/${encodeURIComponent(id)}/followup`, {
      text,
      ...(images && images.length > 0 ? { images } : {}),
    }),
  abortSession: (id: string) =>
    request<{ aborted: boolean }>('POST', `/api/sessions/${encodeURIComponent(id)}/abort`),
  retrySession: (id: string) =>
    request<{ accepted: boolean }>('POST', `/api/sessions/${encodeURIComponent(id)}/retry`),
  compactSession: (id: string, instructions = '') =>
    request<unknown>('POST', `/api/sessions/${encodeURIComponent(id)}/compact`, { instructions }),
  setSessionModel: (id: string, provider: string, modelId: string) =>
    request<{ provider: string; id: string; name: string }>(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/model`,
      { provider, modelId },
    ),
  setSessionThinking: (id: string, level: string) =>
    request<{ level: string }>('POST', `/api/sessions/${encodeURIComponent(id)}/thinking`, {
      level,
    }),
  renameSession: (id: string, name: string) =>
    request<{ name: string }>('POST', `/api/sessions/${encodeURIComponent(id)}/rename`, { name }),
  updateSessionMeta: (id: string, patch: { pinned?: boolean; archived?: boolean }) =>
    request<{ id: string; pinned: boolean; archived: boolean }>(
      'PATCH',
      `/api/sessions/${encodeURIComponent(id)}/meta`,
      patch,
    ),
  getSessionJobs: (id: string) =>
    request<{
      jobs: JobSnapshot[];
      checksEnabled: boolean;
      checksBusy: boolean;
      checks?: ChecksSnapshot;
    }>('GET', `/api/sessions/${encodeURIComponent(id)}/jobs`),
  getSessionChecks: (id: string) =>
    request<ChecksSnapshot>('GET', `/api/sessions/${encodeURIComponent(id)}/checks`),
  setSessionChecks: (id: string, enabled: boolean) =>
    request<{
      checksEnabled: boolean;
      checksBusy: boolean;
      checks: ChecksSnapshot;
    }>('POST', `/api/sessions/${encodeURIComponent(id)}/checks`, { enabled }),
  setSessionAutoApprove: (id: string, enabled: boolean) =>
    request<{ autoApprove: boolean }>(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/auto-approve`,
      { enabled },
    ),
  killSessionJob: (id: string, jobId: string) =>
    request<{ killed: boolean }>(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/kill`,
    ),
  messageSessionJob: (id: string, jobId: string, message: string) =>
    request<{ message: HubMessage }>(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/message`,
      { message },
    ),
  getSessionJobTranscript: (id: string, jobId: string) =>
    request<{ entries: TranscriptEntry[]; messages: HubMessage[] }>(
      'GET',
      `/api/sessions/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/transcript`,
    ),
  getSessionCommands: (id: string) =>
    request<{ commands: SlashCommandInfo[] }>(
      'GET',
      `/api/sessions/${encodeURIComponent(id)}/commands`,
    ),
  getSessionWorkflow: (id: string) =>
    request<WorkflowSnapshot>('GET', `/api/sessions/${encodeURIComponent(id)}/workflow`),
  workflowAction: (id: string, action: string, payload?: Record<string, unknown>) =>
    request<WorkflowSnapshot>(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/workflow/action`,
      { action, payload },
    ),

  getSettings: (scope: 'global' | 'project' = 'global', cwd?: string) => {
    const q = new URLSearchParams({ scope });
    if (cwd) q.set('cwd', cwd);
    return request<{ scope: string; path: string; settings: Record<string, unknown>; prefs: UIPrefs }>(
      'GET',
      `/api/settings?${q.toString()}`,
    );
  },
  patchSettings: (
    patch: { settings?: Record<string, unknown>; prefs?: UIPrefs },
    scope: 'global' | 'project' = 'global',
    cwd?: string,
  ) => {
    const q = new URLSearchParams({ scope });
    if (cwd) q.set('cwd', cwd);
    return request<{ scope: string; settings?: Record<string, unknown>; prefs: UIPrefs }>(
      'PATCH',
      `/api/settings?${q.toString()}`,
      patch,
    );
  },
  getPrompts: (scope: 'global' | 'project' = 'global', cwd?: string) => {
    const q = new URLSearchParams({ scope });
    if (cwd) q.set('cwd', cwd);
    return request<PromptsPayload>('GET', `/api/prompts?${q.toString()}`);
  },
  putPrompts: (
    payload: { system?: string; append?: string },
    scope: 'global' | 'project' = 'global',
    cwd?: string,
  ) => {
    const q = new URLSearchParams({ scope });
    if (cwd) q.set('cwd', cwd);
    return request<{ saved: boolean }>('PUT', `/api/prompts?${q.toString()}`, payload);
  },
  getAuthProviders: () => request<{ providers: ProviderAuthStatus[] }>('GET', '/api/auth/providers'),
  putAuthProvider: (provider: string, apiKey: string) =>
    request<{ providers: ProviderAuthStatus[] }>(
      'PUT',
      `/api/auth/providers/${encodeURIComponent(provider)}`,
      { apiKey },
    ),
  deleteAuthProvider: (provider: string) =>
    request<{ providers: ProviderAuthStatus[] }>(
      'DELETE',
      `/api/auth/providers/${encodeURIComponent(provider)}`,
    ),
  startOAuth: (provider: string) =>
    request<OAuthFlowSnapshot>('POST', '/api/auth/oauth/start', { provider }),
  getOAuthFlow: (id: string) =>
    request<OAuthFlowSnapshot>('GET', `/api/auth/oauth/${encodeURIComponent(id)}`),
  respondOAuthFlow: (id: string, value: string) =>
    request<OAuthFlowSnapshot>('POST', `/api/auth/oauth/${encodeURIComponent(id)}/respond`, {
      value,
    }),
  cancelOAuthFlow: (id: string) =>
    request<{ cancelled: boolean }>('DELETE', `/api/auth/oauth/${encodeURIComponent(id)}`),
  getModels: (cwd?: string) => {
    const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    return request<{ models: ModelSummary[] }>('GET', `/api/models${q}`);
  },
  listCustomProviders: () =>
    request<{ path: string; providers: CustomProviderSummary[] }>('GET', '/api/providers/custom'),
  saveCustomProvider: (
    id: string,
    payload: {
      baseUrl: string;
      api?: string;
      apiKey?: string;
      models: CustomModelConfig[];
    },
  ) =>
    request<{ provider: CustomProviderSummary | null; providers: CustomProviderSummary[] }>(
      'PUT',
      `/api/providers/custom/${encodeURIComponent(id)}`,
      payload,
    ),
  deleteCustomProvider: (id: string) =>
    request<{ removed: boolean; providers: CustomProviderSummary[] }>(
      'DELETE',
      `/api/providers/custom/${encodeURIComponent(id)}`,
    ),
  probeProvider: (payload: { baseUrl: string; api?: string; apiKey?: string }) =>
    request<ProviderProbeResult>('POST', '/api/providers/probe', payload),
  discoverLocalProviders: () =>
    request<{ servers: DiscoveredLocalServer[] }>('GET', '/api/providers/discover'),
  getKeybindings: () =>
    request<{ path: string; keybindings: Record<string, unknown> }>('GET', '/api/keybindings'),
  putKeybindings: (keybindings: Record<string, unknown>) =>
    request<{ saved: boolean }>('PUT', '/api/keybindings', keybindings),

  searchPackages: (q: string, kind = 'all') => {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (kind && kind !== 'all') params.set('kind', kind);
    return request<{ packages: PiCatalogHit[] }>('GET', `/api/packages/search?${params.toString()}`);
  },
  installedPackages: (cwd?: string) => {
    const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    return request<{ packages: ConfiguredPackage[] }>('GET', `/api/packages/installed${q}`);
  },
  installPackage: (source: string, local: boolean, cwd?: string) =>
    request<{ installed: string; packages: ConfiguredPackage[]; reload?: ReloadSummary }>(
      'POST',
      '/api/packages/install',
      { source, local, cwd },
    ),
  removePackage: (source: string, local: boolean, cwd?: string) =>
    request<{ removed: boolean; packages: ConfiguredPackage[]; reload?: ReloadSummary }>(
      'POST',
      '/api/packages/remove',
      { source, local, cwd },
    ),
  updatePackage: (source: string, cwd?: string) =>
    request<{ packages: ConfiguredPackage[]; reload?: ReloadSummary }>(
      'POST',
      '/api/packages/update',
      { source, cwd },
    ),
  checkPackageUpdates: (cwd?: string) => {
    const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    return request<{ updates: PackageUpdate[] }>('POST', `/api/packages/check-updates${q}`);
  },

  // Persistent memory (opt-in, human-curated)
  getMemorySettings: () => request<MemorySettings>('GET', '/api/memory/settings'),
  patchMemorySettings: (patch: Partial<MemorySettings>) =>
    request<MemorySettings>('PATCH', '/api/memory/settings', patch),
  workspaceMemory: (wsId: string) =>
    request<MemorySnapshot>('GET', `/api/workspaces/${encodeURIComponent(wsId)}/memory`),
  approveMemory: (wsId: string, memId: string, supersedesId = '') =>
    request<MemorySnapshot>(
      'POST',
      `/api/workspaces/${encodeURIComponent(wsId)}/memory/${encodeURIComponent(memId)}/approve`,
      { supersedesId },
    ),
  confirmMemory: (wsId: string, memId: string) =>
    request<MemorySnapshot>(
      'POST',
      `/api/workspaces/${encodeURIComponent(wsId)}/memory/${encodeURIComponent(memId)}/confirm`,
    ),
  editMemory: (wsId: string, memId: string, value: string, reason = '') =>
    request<MemorySnapshot>(
      'POST',
      `/api/workspaces/${encodeURIComponent(wsId)}/memory/${encodeURIComponent(memId)}/edit`,
      { value, reason },
    ),
  rejectMemory: (wsId: string, memId: string, reason = '') =>
    request<MemorySnapshot>(
      'POST',
      `/api/workspaces/${encodeURIComponent(wsId)}/memory/${encodeURIComponent(memId)}/reject`,
      { reason },
    ),
  retractMemory: (wsId: string, memId: string, reason = '') =>
    request<MemorySnapshot>(
      'POST',
      `/api/workspaces/${encodeURIComponent(wsId)}/memory/${encodeURIComponent(memId)}/retract`,
      { reason },
    ),
  deleteMemory: (wsId: string, memId: string, reason = '') => {
    const q = reason ? `?reason=${encodeURIComponent(reason)}` : '';
    return request<MemorySnapshot>(
      'DELETE',
      `/api/workspaces/${encodeURIComponent(wsId)}/memory/${encodeURIComponent(memId)}${q}`,
    );
  },
  unblockMemory: (wsId: string, tombId: string, reason = '') => {
    const q = reason ? `?reason=${encodeURIComponent(reason)}` : '';
    return request<MemorySnapshot>(
      'DELETE',
      `/api/workspaces/${encodeURIComponent(wsId)}/memory/tombstones/${encodeURIComponent(tombId)}${q}`,
    );
  },
  rebuildMemory: (wsId: string) =>
    request<MemorySnapshot>('POST', `/api/workspaces/${encodeURIComponent(wsId)}/memory/rebuild`),
  ingestMemory: (
    wsId: string,
    payload: {
      mode: 'prompt' | 'document';
      target: 'project' | 'system';
      prompt?: string;
      filePath?: string;
      content?: string;
    },
  ) =>
    request<{ prompt: string }>(
      'POST',
      `/api/workspaces/${encodeURIComponent(wsId)}/memory/ingest`,
      payload,
    ),
};
