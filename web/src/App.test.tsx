import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { ApiError, api } from './lib/api';
import type { SessionDetail, SessionSummary, Workspace, WorktreeLink, WorktreeTombstone } from './lib/types';

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = FakeWebSocket.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  close = vi.fn();
  send = vi.fn();
  constructor(_url: string) {}
}

const WS_MAIN: Workspace = {
  id: 'ws-1',
  name: 'RepoOne',
  path: '/repo/one',
  addedAt: '2026-01-01T00:00:00Z',
  lastUsed: '2026-01-01T00:00:00Z',
};

const WS_TWO: Workspace = {
  id: 'ws-2',
  name: 'RepoTwo',
  path: '/repo/two',
  addedAt: '2026-01-01T00:00:00Z',
  lastUsed: '2026-01-01T00:00:00Z',
};

const WT_ALPHA: WorktreeLink = {
  workspaceId: 'ws-1',
  branch: 'wt/alpha',
  path: '/home/user/.micropi/app/worktrees/one-123/alpha',
  createdAt: '2026-01-02T00:00:00Z',
};

const TOMB_OLD: WorktreeTombstone = {
  workspaceId: 'ws-1',
  branch: 'wt/old',
  path: '/home/user/.micropi/app/worktrees/one-123/old',
  deletedAt: '2026-01-03T00:00:00Z',
};

function makeSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-main',
    path: '/tmp/sess-main.jsonl',
    cwd: '/repo/one',
    name: 'Main session',
    messageCount: 2,
    created: '2026-01-01T00:00:00Z',
    modified: '2026-01-02T00:00:00Z',
    active: false,
    running: false,
    readOnly: false,
    ...overrides,
  };
}

function makeSessionDetail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: 'sess-main',
    path: '/tmp/sess-main.jsonl',
    cwd: '/repo/one',
    name: 'Main session',
    readOnly: false,
    running: false,
    hydrating: false,
    messages: [],
    jobs: [],
    ...overrides,
  };
}

function setupDefaultApiMocks(opts?: {
  workspaces?: Workspace[];
  worktrees?: WorktreeLink[];
  worktreeTombstones?: WorktreeTombstone[];
  sessions?: SessionSummary[];
}) {
  vi.spyOn(api, 'info').mockResolvedValue({
    hostname: 'localhost',
    agentDir: '/home/user/.micropi/agent',
    microPiVersion: '0.5.0',
    pigVersion: '0.1.0',
  });
  vi.spyOn(api, 'checkAppUpdate').mockResolvedValue({
    currentVersion: '0.3.30',
    updateAvailable: false,
    canUpdate: false,
    restartRequired: false,
    checkedAt: '2026-01-01T00:00:00Z',
  });
  vi.spyOn(api, 'listWorkspaces').mockResolvedValue({
    workspaces: opts?.workspaces ?? [WS_MAIN, WS_TWO],
    worktrees: opts?.worktrees ?? [WT_ALPHA],
    worktreeTombstones: opts?.worktreeTombstones ?? [TOMB_OLD],
  });
  vi.spyOn(api, 'listSessions').mockResolvedValue({
    sessions: opts?.sessions ?? [],
  });
  vi.spyOn(api, 'getSettings').mockResolvedValue({
    scope: 'global',
    path: '/tmp/settings.json',
    settings: {},
    prefs: { rightPanelOpen: true },
  });
  vi.spyOn(api, 'getKeybindings').mockResolvedValue({
    path: '/tmp/keybindings.json',
    keybindings: {},
  });
  vi.spyOn(api, 'sshHosts').mockResolvedValue({ hosts: [] });
  vi.spyOn(api, 'getModels').mockResolvedValue({ models: [] });
  vi.spyOn(api, 'getSessionCommands').mockResolvedValue({ commands: [] });
  vi.spyOn(api, 'workspaceMemory').mockResolvedValue({
    enabled: false,
    settings: {
      enabled: false,
      autoRecall: false,
      autoRecallLimit: 5,
      autoRecallMaxChars: 2000,
      reviewIntervalDays: 30,
      includeSystemInRecall: false,
      checkFileStaleness: false,
    },
    scope_key: 'ws-1',
    pending_count: 0,
    due_count: 0,
    candidates: [],
    verified: [],
    due_for_review: [],
    tombstones: [],
    audit: [],
  });
  vi.spyOn(api, 'workspaceDiff').mockResolvedValue({
    isGit: true,
    branch: 'main',
    files: [],
  });
}

describe('App coherent worktrees & session forking wiring', () => {
  const origWS = globalThis.WebSocket;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.scrollTo = vi.fn();
  });

  afterEach(() => {
    globalThis.WebSocket = origWS;
    window.matchMedia = origMatchMedia;
    vi.restoreAllMocks();
  });

  it('routes Sidebar + button to HeroScreen on that workspace and creates new worktree on prompt submit', async () => {
    setupDefaultApiMocks();
    const createWtSpy = vi.spyOn(api, 'createWorktree').mockResolvedValue({
      workspaceId: 'ws-2',
      branch: 'wt/feat-two',
      path: '/home/user/.micropi/app/worktrees/two-456/feat-two',
      createdAt: '2026-01-03T00:00:00Z',
    });
    const createSessSpy = vi.spyOn(api, 'createSession').mockResolvedValue(
      makeSessionDetail({
        id: 'sess-new-wt',
        cwd: '/home/user/.micropi/app/worktrees/two-456/feat-two',
      }),
    );
    const sendPromptSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });

    render(<App />);

    const newInTwoBtn = await screen.findByLabelText('New session in RepoTwo');
    fireEvent.click(newInTwoBtn);

    expect(createSessSpy).not.toHaveBeenCalled();
    expect(await screen.findByPlaceholderText(/Describe a task for RepoTwo/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Worktree' }));
    fireEvent.change(screen.getByPlaceholderText('wt/feature-name (optional)'), {
      target: { value: 'wt/feat-two' },
    });

    const heroInput = screen.getByPlaceholderText(/Describe a task for RepoTwo/);
    fireEvent.change(heroInput, { target: { value: 'Build feature two' } });
    fireEvent.keyDown(heroInput, { key: 'Enter' });

    await waitFor(() => {
      expect(createWtSpy).toHaveBeenCalledWith('ws-2', 'wt/feat-two');
      expect(createSessSpy).toHaveBeenCalledWith(
        '/home/user/.micropi/app/worktrees/two-456/feat-two',
        expect.any(Object),
      );
      expect(sendPromptSpy).toHaveBeenCalledWith('sess-new-wt', 'Build feature two', undefined);
    });
  });

  it('derives activeWorktreePath from activeSession, clears it on cwdMissing, and avoids leaking workspace on ungrouped sessions', async () => {
    const wtSess = makeSessionSummary({
      id: 'sess-wt',
      cwd: `${WT_ALPHA.path}/`,
      name: 'Alpha WT task',
    });
    const missingSess = makeSessionSummary({
      id: 'sess-missing',
      cwd: TOMB_OLD.path,
      name: 'Removed WT task',
      readOnly: true,
      readOnlyReason: 'cwd_missing',
      cwdMissing: true,
    });
    const ungroupedSess = makeSessionSummary({
      id: 'sess-ungrouped',
      cwd: '/tmp/outside-any-workspace',
      name: 'Standalone task',
    });

    setupDefaultApiMocks({ sessions: [wtSess, missingSess, ungroupedSess] });
    const diffSpy = vi.spyOn(api, 'workspaceDiff').mockResolvedValue({
      isGit: true,
      branch: 'wt/alpha',
      files: [],
    });
    vi.spyOn(api, 'getSession').mockImplementation(async (id) => {
      if (id === 'sess-wt') return makeSessionDetail({ id, cwd: `${WT_ALPHA.path}/`, name: 'Alpha WT task' });
      if (id === 'sess-missing') {
        return makeSessionDetail({
          id,
          cwd: TOMB_OLD.path,
          name: 'Removed WT task',
          readOnly: true,
          readOnlyReason: 'cwd_missing',
          cwdMissing: true,
        });
      }
      return makeSessionDetail({ id, cwd: '/tmp/outside-any-workspace', name: 'Standalone task' });
    });

    const { container } = render(<App />);
    const sidebar = container.querySelector('aside')!;

    // 1. Open worktree session -> derives worktree path
    fireEvent.click(await within(sidebar).findByText('Alpha WT task'));
    await waitFor(() => {
      expect(diffSpy).toHaveBeenCalledWith('ws-1', WT_ALPHA.path);
    });

    // 2. Open cwdMissing tombstone session -> derives undefined worktree path (targets Main)
    diffSpy.mockClear();
    fireEvent.click(within(sidebar).getByText('Removed WT task'));
    await waitFor(() => {
      expect(screen.getByText('Worktree / directory no longer exists — read-only')).toBeInTheDocument();
      expect(diffSpy).toHaveBeenCalledWith('ws-1', undefined);
    });

    // 3. Open ungrouped session -> does NOT leak ws-1 onto RightPanel / TopBar
    fireEvent.click(within(sidebar).getByText('Standalone task'));
    await waitFor(() => {
      expect(screen.getByText('No active workspace.')).toBeInTheDocument();
    });
  });

  it('handles 409 worktree_dirty retry, archivedSessionIds eviction, and refreshDiff(wsId, null) on worktree delete', async () => {
    const wtSess = makeSessionSummary({
      id: 'sess-wt',
      cwd: WT_ALPHA.path,
      name: 'Alpha WT task',
    });
    setupDefaultApiMocks({ sessions: [wtSess] });
    vi.spyOn(api, 'getSession').mockResolvedValue(
      makeSessionDetail({ id: 'sess-wt', cwd: WT_ALPHA.path, name: 'Alpha WT task' }),
    );
    const diffSpy = vi.spyOn(api, 'workspaceDiff').mockResolvedValue({
      isGit: true,
      branch: 'wt/alpha',
      files: [],
    });
    const removeSpy = vi
      .spyOn(api, 'removeWorktree')
      .mockRejectedValueOnce(
        new ApiError(409, 'worktree has uncommitted changes', {
          code: 'worktree_dirty',
          dirtyCount: 2,
        }),
      )
      .mockResolvedValueOnce({
        removed: true,
        archivedSessionIds: ['sess-wt'],
        branchDeleted: false,
      });

    const { container } = render(<App />);
    const sidebar = container.querySelector('aside')!;

    fireEvent.click(await within(sidebar).findByText('Alpha WT task'));
    await screen.findByRole('button', { name: 'Fork' });

    fireEvent.click(screen.getAllByRole('button', { name: 'wt/alpha' })[0]);
    const deleteBtn = await screen.findByRole('button', { name: 'Delete' });
    fireEvent.click(deleteBtn);

    expect(await screen.findByText('2 uncommitted change(s) — Force delete?')).toBeInTheDocument();
    diffSpy.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Force delete' }));

    await waitFor(() => {
      expect(removeSpy).toHaveBeenNthCalledWith(2, 'ws-1', WT_ALPHA.path, { force: true });
      // Active session belonged to deleted worktree -> returned to Hero and refreshed diff on Main (undefined)
      expect(screen.getByPlaceholderText(/Describe a task for RepoOne/)).toBeInTheDocument();
      expect(diffSpy).toHaveBeenCalledWith('ws-1', undefined);
    });
  });

  it('wires ForkSessionModal from ChatView Fork CTA and switches to forked session', async () => {
    const mainSess = makeSessionSummary({
      id: 'sess-main',
      cwd: WS_MAIN.path,
      name: 'Main task',
    });
    setupDefaultApiMocks({ sessions: [mainSess] });
    vi.spyOn(api, 'getSession').mockResolvedValue(
      makeSessionDetail({ id: 'sess-main', cwd: WS_MAIN.path, name: 'Main task' }),
    );
    vi.spyOn(api, 'workspaceDiff').mockResolvedValue({
      isGit: true,
      branch: 'main',
      files: [{ path: 'README.md', status: 'M', added: 1, removed: 0, patch: '' }],
    });
    const forkSpy = vi.spyOn(api, 'forkSession').mockResolvedValue({
      session: makeSessionDetail({
        id: 'sess-forked',
        cwd: '/home/user/.micropi/app/worktrees/one-123/forked',
        name: 'Main task (wt/forked)',
      }),
      worktree: {
        workspaceId: 'ws-1',
        branch: 'wt/forked',
        path: '/home/user/.micropi/app/worktrees/one-123/forked',
        createdAt: '2026-01-04T00:00:00Z',
      },
    });

    const { container } = render(<App />);
    const sidebar = container.querySelector('aside')!;

    fireEvent.click(await within(sidebar).findByText('Main task'));
    const forkBtn = await screen.findByRole('button', { name: 'Fork' });
    fireEvent.click(forkBtn);

    expect(await screen.findByRole('dialog', { name: 'Fork session' })).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('wt/feature-name'), {
      target: { value: 'wt/forked' },
    });
    fireEvent.click(screen.getByLabelText(/Copy uncommitted changes/i));
    fireEvent.click(screen.getByRole('button', { name: 'Fork session' }));

    await waitFor(() => {
      expect(forkSpy).toHaveBeenCalledWith('sess-main', {
        createWorktree: { workspaceId: 'ws-1', branch: 'wt/forked' },
        uncommittedMode: 'copy',
      });
      expect(screen.queryByRole('dialog', { name: 'Fork session' })).not.toBeInTheDocument();
      expect(screen.getByText('Main task (wt/forked)')).toBeInTheDocument();
    });
  });

  it('resets heroTarget when switching workspaces so RepoTwo never starts a session inside RepoOne worktree', async () => {
    setupDefaultApiMocks();
    const createSessSpy = vi.spyOn(api, 'createSession').mockResolvedValue(
      makeSessionDetail({ id: 'sess-two', cwd: WS_TWO.path }),
    );
    vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });

    render(<App />);

    // Select an existing worktree on RepoOne in Hero
    const wtToggle = await screen.findByRole('button', { name: 'Worktree' });
    fireEvent.click(wtToggle);
    fireEvent.change(screen.getByRole('combobox', { name: 'Existing worktree' }), {
      target: { value: WT_ALPHA.path },
    });

    // Switch active workspace to RepoTwo via HostWorktreeModal and close modal with Escape
    fireEvent.click(screen.getByRole('button', { name: /Local/ }));
    fireEvent.click(await screen.findByText('/repo/two'));
    fireEvent.keyDown(window, { key: 'Escape' });

    const heroInput = await screen.findByPlaceholderText(/Describe a task for RepoTwo/);
    expect(screen.getByRole('button', { name: 'Direct in repo' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.change(heroInput, { target: { value: 'Run in RepoTwo main' } });
    fireEvent.keyDown(heroInput, { key: 'Enter' });

    await waitFor(() => {
      expect(createSessSpy).toHaveBeenCalledWith(WS_TWO.path, expect.any(Object));
    });
  });

  it('scopes activeWorktreePath to activeWorkspaceId in chat so switching workspace in HostWorktreeModal does not pass ws-1 worktree to ws-2 workspaceDiff', async () => {
    const wtSess = makeSessionSummary({
      id: 'sess-wt',
      cwd: WT_ALPHA.path,
      name: 'Alpha WT task',
    });
    setupDefaultApiMocks({ sessions: [wtSess] });
    vi.spyOn(api, 'getSession').mockResolvedValue(
      makeSessionDetail({ id: 'sess-wt', cwd: WT_ALPHA.path, name: 'Alpha WT task' }),
    );
    const diffSpy = vi.spyOn(api, 'workspaceDiff').mockResolvedValue({
      isGit: true,
      branch: 'wt/alpha',
      files: [],
    });

    const { container } = render(<App />);
    const sidebar = container.querySelector('aside')!;

    fireEvent.click(await within(sidebar).findByText('Alpha WT task'));
    await waitFor(() => {
      expect(diffSpy).toHaveBeenCalledWith('ws-1', WT_ALPHA.path);
    });

    diffSpy.mockClear();

    // Open HostWorktreeModal and select RepoTwo while viewing ws-1's worktree chat session
    fireEvent.click(screen.getAllByRole('button', { name: 'wt/alpha' })[0]);
    fireEvent.click(await screen.findByText('/repo/two'));

    await waitFor(() => {
      expect(diffSpy).toHaveBeenCalledWith('ws-2', undefined);
      expect(diffSpy).not.toHaveBeenCalledWith('ws-2', WT_ALPHA.path);
    });
  });
});

function createControllableMatchMedia(initialWidth: number) {
  let currentWidth = initialWidth;
  const listenersByQuery = new Map<string, Set<(e: MediaQueryListEvent) => void>>();

  const evalQuery = (query: string, w: number): boolean => {
    const m = /\(max-width:\s*(\d+)px\)/.exec(query);
    return m ? w <= Number(m[1]) : false;
  };

  const matchMedia = vi.fn().mockImplementation((query: string) => {
    let set = listenersByQuery.get(query);
    if (!set) {
      set = new Set();
      listenersByQuery.set(query, set);
    }
    return {
      get matches() {
        return evalQuery(query, currentWidth);
      },
      media: query,
      onchange: null,
      addListener: vi.fn((cb: (e: MediaQueryListEvent) => void) => set!.add(cb)),
      removeListener: vi.fn((cb: (e: MediaQueryListEvent) => void) => set!.delete(cb)),
      addEventListener: vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
        if (type === 'change' && typeof cb === 'function') {
          set!.add(cb as (e: MediaQueryListEvent) => void);
        }
      }),
      removeEventListener: vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
        if (type === 'change' && typeof cb === 'function') {
          set!.delete(cb as (e: MediaQueryListEvent) => void);
        }
      }),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList;
  });

  const setWidth = (nextWidth: number) => {
    const prevWidth = currentWidth;
    currentWidth = nextWidth;
    for (const [query, listeners] of listenersByQuery.entries()) {
      const prevMatches = evalQuery(query, prevWidth);
      const nextMatches = evalQuery(query, nextWidth);
      if (prevMatches !== nextMatches) {
        const ev = { matches: nextMatches, media: query } as MediaQueryListEvent;
        for (const cb of [...listeners]) cb(ev);
      }
    }
  };

  return { matchMedia, setWidth };
}

describe('App mobile & tablet overlay panels', () => {
  const origWS = globalThis.WebSocket;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.scrollTo = vi.fn();
  });

  afterEach(() => {
    globalThis.WebSocket = origWS;
    window.matchMedia = origMatchMedia;
    vi.restoreAllMocks();
  });

  function setupOverlayApp(width: number, opts?: {
    sessions?: SessionSummary[];
    sessionDetail?: SessionDetail;
    diffFiles?: Array<{ path: string; status: string; added: number; removed: number; patch: string }>;
  }) {
    const mm = createControllableMatchMedia(width);
    window.matchMedia = mm.matchMedia;

    const mainSess = makeSessionSummary({ id: 'sess-main', cwd: WS_MAIN.path, name: 'Main task' });
    setupDefaultApiMocks({ sessions: opts?.sessions ?? [mainSess] });
    vi.spyOn(api, 'getSettings').mockResolvedValue({
      scope: 'global',
      path: '/tmp/settings.json',
      settings: {},
      prefs: { sidebarHidden: false, rightPanelOpen: true },
    });
    const patchSettingsSpy = vi.spyOn(api, 'patchSettings').mockResolvedValue({
      scope: 'global',
      settings: {},
      prefs: { sidebarHidden: false, rightPanelOpen: true },
    });
    vi.spyOn(api, 'getSession').mockResolvedValue(
      opts?.sessionDetail ?? makeSessionDetail({ id: 'sess-main', cwd: WS_MAIN.path, name: 'Main task' }),
    );
    vi.spyOn(api, 'workspaceDiff').mockResolvedValue({
      isGit: true,
      branch: 'main',
      files: opts?.diffFiles ?? [],
    });

    const rendered = render(<App />);
    const stage = rendered.container.firstElementChild as HTMLElement;
    const sidebar = rendered.container.querySelector('aside') as HTMLElement;
    return { ...rendered, stage, sidebar, mm, patchSettingsSpy };
  }

  it('starts both overlays closed at 390px despite open desktop prefs and isolates toggles from patchSettings', async () => {
    const { stage, sidebar, patchSettingsSpy } = setupOverlayApp(390);

    await screen.findByPlaceholderText(/Describe a task for RepoOne/);

    expect(stage).toHaveAttribute('data-sidebar-overlay', 'true');
    expect(stage).toHaveAttribute('data-right-overlay', 'true');
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');
    expect(sidebar).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByTitle('Close panel')).not.toBeInTheDocument();

    // Open Sidebar overlay via TopBar, select a session -> Sidebar auto-dismisses, RightPanel stays closed in chat
    fireEvent.click(screen.getByTitle(/Sidebar/));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'false');
    expect(sidebar).not.toHaveAttribute('aria-hidden');

    fireEvent.click(within(sidebar).getByText('Main task'));
    await screen.findByRole('button', { name: 'Fork' });
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');
    expect(screen.queryByTitle('Close panel')).not.toBeInTheDocument();

    // Toggle Sidebar & RightPanel via TopBar and keyboard shortcuts
    fireEvent.click(screen.getByTitle(/Sidebar/));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'false');
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true });
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');

    fireEvent.click(screen.getByTitle(/Right panel/));
    expect(screen.getByTitle('Close panel')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'j', ctrlKey: true });
    expect(screen.queryByTitle('Close panel')).not.toBeInTheDocument();

    expect(patchSettingsSpy).not.toHaveBeenCalled();
  });

  it('enforces mutual exclusion between Sidebar and RightPanel overlays at <= 768px', async () => {
    const { stage, sidebar } = setupOverlayApp(390);
    await screen.findByPlaceholderText(/Describe a task for RepoOne/);

    // Enter chat session
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(within(sidebar).getByText('Main task'));
    await screen.findByRole('button', { name: 'Fork' });

    // Open Sidebar -> open RightPanel closes Sidebar
    fireEvent.click(screen.getByTitle(/Sidebar/));
    expect(screen.getByTestId('sidebar-backdrop')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle(/Right panel/));
    expect(screen.getByTestId('right-panel-backdrop')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-backdrop')).not.toBeInTheDocument();
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');

    // Open Sidebar -> closes RightPanel
    fireEvent.click(screen.getByTitle(/Sidebar/));
    expect(screen.getByTestId('sidebar-backdrop')).toBeInTheDocument();
    expect(screen.queryByTestId('right-panel-backdrop')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Close panel')).not.toBeInTheDocument();
  });

  it('keeps Sidebar docked and persisted while RightPanel overlays ephemerally at 960px', async () => {
    const { stage, sidebar, patchSettingsSpy } = setupOverlayApp(960);
    await screen.findByPlaceholderText(/Describe a task for RepoOne/);

    // Enter chat session
    fireEvent.click(within(sidebar).getByText('Main task'));
    await screen.findByRole('button', { name: 'Fork' });

    expect(stage).toHaveAttribute('data-sidebar-overlay', 'false');
    expect(stage).toHaveAttribute('data-right-overlay', 'true');
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'false');
    expect(sidebar).not.toHaveAttribute('aria-hidden');
    expect(screen.queryByTitle('Close panel')).not.toBeInTheDocument();

    // Toggling docked Sidebar persists sidebarHidden
    fireEvent.click(screen.getByTitle(/Sidebar/));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');
    expect(patchSettingsSpy).toHaveBeenCalledWith({ prefs: { sidebarHidden: true } }, 'global');

    // Toggling overlay RightPanel does NOT call patchSettings
    patchSettingsSpy.mockClear();
    fireEvent.click(screen.getByTitle(/Right panel/));
    expect(screen.getByTestId('right-panel-backdrop')).toBeInTheDocument();
    expect(screen.getByTitle('Close panel').closest('aside')).toHaveAttribute('data-overlay', 'true');
    expect(patchSettingsSpy).not.toHaveBeenCalled();
  });

  it('handles backdrop dismissal and Escape stacking precedence without aborting running session', async () => {
    const runningDetail = makeSessionDetail({
      id: 'sess-main',
      cwd: WS_MAIN.path,
      name: 'Main task',
      running: true,
      readOnly: false,
    });
    const { stage, sidebar } = setupOverlayApp(390, { sessionDetail: runningDetail });
    const abortSpy = vi.spyOn(api, 'abortSession').mockResolvedValue({ aborted: true });

    await screen.findByPlaceholderText(/Describe a task for RepoOne/);
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(within(sidebar).getByText('Main task'));
    await screen.findByRole('button', { name: 'Fork' });

    // 1. Backdrop click dismisses Sidebar overlay and RightPanel overlay
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(screen.getByTestId('sidebar-backdrop'));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');

    fireEvent.click(screen.getByTitle(/Right panel/));
    fireEvent.click(screen.getByTestId('right-panel-backdrop'));
    expect(screen.queryByTitle('Close panel')).not.toBeInTheDocument();

    // 2. Escape closes open modal before open overlay
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    expect(await screen.findByText('Host, Workspaces & Worktrees')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true });
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'false');

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByText('Host, Workspaces & Worktrees')).not.toBeInTheDocument();
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'false');

    // 3. Escape closes Sidebar context menu before Sidebar overlay
    const menuBtn = within(sidebar).getAllByLabelText('Session options')[0];
    fireEvent.click(menuBtn);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'false');

    // 4. Escape closes Sidebar overlay without aborting running session
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');
    expect(abortSpy).not.toHaveBeenCalled();

    // 5. Escape closes RightPanel overlay without aborting running session
    fireEvent.click(screen.getByTitle(/Right panel/));
    expect(screen.getByTestId('right-panel-backdrop')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('right-panel-backdrop')).not.toBeInTheDocument();
    expect(abortSpy).not.toHaveBeenCalled();

    // 6. Final Escape with no modal/menu/overlay aborts the running session
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(abortSpy).toHaveBeenCalledWith('sess-main');
  });

  it('auto-dismisses Sidebar overlay on navigation/modals and RightPanel overlay on diff-line insert', async () => {
    const { stage, sidebar } = setupOverlayApp(390, {
      diffFiles: [
        {
          path: 'main.go',
          status: 'M',
          added: 1,
          removed: 0,
          patch: '@@ -1,1 +1,2 @@\n package main\n+var x = 1\n',
        },
      ],
    });
    await screen.findByPlaceholderText(/Describe a task for RepoOne/);

    // Sidebar -> New session auto-dismisses
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(within(sidebar).getByRole('button', { name: 'New session' }));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');

    // Sidebar -> Settings modal auto-dismisses
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(within(sidebar).getByTitle('Settings'));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');
    expect(screen.getByRole('button', { name: 'General' })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Escape' });

    // Sidebar -> Host modal auto-dismisses
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(within(sidebar).getByTitle(/Agent directory:/));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');
    expect(screen.getByText('Host, Workspaces & Worktrees')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Escape' });

    // TopBar -> Command palette auto-dismisses open Sidebar overlay
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(screen.getByTitle(/Command palette/));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Escape' });

    // Sidebar -> Select session auto-dismisses, then RightPanel diff line insert auto-dismisses RightPanel overlay
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(within(sidebar).getByText('Main task'));
    await screen.findByRole('button', { name: 'Fork' });
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');

    fireEvent.click(screen.getByTitle(/Right panel/));
    const diffLines = await screen.findAllByTitle('Click to insert file:line into composer');
    fireEvent.click(diffLines[0]);
    expect(screen.queryByTestId('right-panel-backdrop')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Close panel')).not.toBeInTheDocument();
  });

  it('opens RightPanel overlay programmatically from Diff chip and Jobs button without patchSettings', async () => {
    const jobDetail = makeSessionDetail({
      id: 'sess-main',
      cwd: WS_MAIN.path,
      name: 'Main task',
      jobs: [
        {
          id: 'job-1',
          kind: 'bash',
          command: 'make test',
          cwd: WS_MAIN.path,
          pid: 123,
          startedAt: '2026-01-01T00:00:00Z',
          backgroundedAt: '2026-01-01T00:00:00Z',
          status: 'running',
        },
      ],
    });
    const { sidebar, patchSettingsSpy } = setupOverlayApp(390, {
      sessionDetail: jobDetail,
      diffFiles: [
        { path: 'main.go', status: 'M', added: 1, removed: 0, patch: '@@ -1 +1 @@\n+x\n' },
      ],
    });
    await screen.findByPlaceholderText(/Describe a task for RepoOne/);

    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(within(sidebar).getByText('Main task'));
    await screen.findByRole('button', { name: 'Fork' });

    // Click Diff chip in ChatView
    fireEvent.click(screen.getByTitle('Open changes'));
    expect(screen.getByTestId('right-panel-backdrop')).toBeInTheDocument();
    expect(patchSettingsSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('right-panel-backdrop')).not.toBeInTheDocument();

    // Click Jobs button in TopBar
    fireEvent.click(screen.getByTitle('Show background jobs'));
    expect(screen.getByTestId('right-panel-backdrop')).toBeInTheDocument();
    expect(patchSettingsSpy).not.toHaveBeenCalled();
  });

  it('resets open overlays to closed when resizing to desktop and back to mobile', async () => {
    const { stage, sidebar, mm } = setupOverlayApp(390);
    await screen.findByPlaceholderText(/Describe a task for RepoOne/);

    // Open Sidebar overlay at 390px -> resize to 1440px -> resize back to 390px
    fireEvent.click(screen.getByTitle(/Sidebar/));
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'false');

    act(() => {
      mm.setWidth(1440);
    });
    expect(stage).toHaveAttribute('data-sidebar-overlay', 'false');
    expect(stage).toHaveAttribute('data-right-overlay', 'false');

    act(() => {
      mm.setWidth(390);
    });
    expect(stage).toHaveAttribute('data-sidebar-overlay', 'true');
    expect(stage).toHaveAttribute('data-sidebar-hidden', 'true');
    expect(screen.queryByTestId('sidebar-backdrop')).not.toBeInTheDocument();

    // Enter chat, open RightPanel overlay at 390px -> resize to 1440px -> resize back to 390px
    fireEvent.click(screen.getByTitle(/Sidebar/));
    fireEvent.click(within(sidebar).getByText('Main task'));
    await screen.findByRole('button', { name: 'Fork' });

    fireEvent.click(screen.getByTitle(/Right panel/));
    expect(screen.getByTestId('right-panel-backdrop')).toBeInTheDocument();

    act(() => {
      mm.setWidth(1440);
    });
    expect(stage).toHaveAttribute('data-right-overlay', 'false');

    act(() => {
      mm.setWidth(390);
    });
    expect(stage).toHaveAttribute('data-right-overlay', 'true');
    expect(screen.queryByTestId('right-panel-backdrop')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Close panel')).not.toBeInTheDocument();
  });
});
