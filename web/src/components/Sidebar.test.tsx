import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary, Workspace, WorktreeLink, WorktreeTombstone } from '../lib/types';
import { Sidebar } from './Sidebar';

const WORKSPACES: Workspace[] = [
  {
    id: 'ws-1',
    name: 'microPi',
    path: '/repo/microPi',
    addedAt: '2026-01-01T00:00:00Z',
    lastUsed: '2026-01-01T00:00:00Z',
  },
];

const SESSIONS: SessionSummary[] = [
  {
    id: 'sess-alpha',
    path: '/tmp/alpha.jsonl',
    cwd: '/repo/microPi',
    name: 'Refactor parser',
    messageCount: 4,
    created: '2026-01-01T00:00:00Z',
    modified: '2026-01-02T00:00:00Z',
    active: false,
    running: false,
    readOnly: false,
  },
  {
    id: 'sess-cli',
    path: '/tmp/cli.jsonl',
    cwd: '/repo/microPi',
    name: 'Live CLI session',
    messageCount: 2,
    created: '2026-01-01T00:00:00Z',
    modified: '2026-01-01T00:00:00Z',
    active: true,
    running: false,
    readOnly: true,
  },
];

describe('Sidebar filter and session deletion', () => {
  it('filters sessions by query and clears filter', () => {
    render(
      <Sidebar
        workspaces={WORKSPACES}
        worktrees={[]}
        sessions={SESSIONS}
        activeSessionId="sess-alpha"
        activeWorkspaceId="ws-1"
        agentDir="/home/user/.micropi/agent"
        onNewSession={vi.fn()}
        onNewSessionInWorkspace={vi.fn()}
        onSelectSession={vi.fn()}
        onUpdateWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onOpenWorkspaceHost={vi.fn()}
        onOpenWorkspaceSettings={vi.fn()}
        onUpdateSessionMeta={vi.fn()}
        onRenameSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenHostModal={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByText('~/.micropi/agent')).toBeInTheDocument();
    expect(screen.queryByText(/Local/)).not.toBeInTheDocument();
    expect(screen.getByText('Refactor parser')).toBeInTheDocument();
    expect(screen.getByText('Live CLI session')).toBeInTheDocument();

    const input = screen.getByLabelText('Filter sessions');
    fireEvent.change(input, { target: { value: 'parser' } });

    expect(screen.getByText('Refactor parser')).toBeInTheDocument();
    expect(screen.queryByText('Live CLI session')).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Clear filter'));
    expect(screen.getByText('Live CLI session')).toBeInTheDocument();
  });

  it('requires two-step confirmation before calling onDeleteSession and blocks readOnly sessions', () => {
    const onDeleteSession = vi.fn();
    render(
      <Sidebar
        workspaces={WORKSPACES}
        worktrees={[]}
        sessions={SESSIONS}
        activeSessionId={null}
        activeWorkspaceId="ws-1"
        agentDir="/home/user/.micropi/agent"
        onNewSession={vi.fn()}
        onNewSessionInWorkspace={vi.fn()}
        onSelectSession={vi.fn()}
        onUpdateWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onOpenWorkspaceHost={vi.fn()}
        onOpenWorkspaceSettings={vi.fn()}
        onUpdateSessionMeta={vi.fn()}
        onRenameSession={vi.fn()}
        onDeleteSession={onDeleteSession}
        onOpenHostModal={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const menuButtons = screen.getAllByLabelText('Session options');
    // First session: writable
    fireEvent.click(menuButtons[0]);
    const deleteBtn = screen.getByRole('menuitem', { name: 'Delete' });
    fireEvent.click(deleteBtn);
    expect(onDeleteSession).not.toHaveBeenCalled();

    const confirmBtn = screen.getByRole('menuitem', { name: 'Confirm delete?' });
    fireEvent.click(confirmBtn);
    expect(onDeleteSession).toHaveBeenCalledWith('sess-alpha');

    // Second session: readOnly (CLI locked)
    fireEvent.click(menuButtons[1]);
    const disabledDelete = screen.getByRole('menuitem', { name: 'Delete' });
    expect(disabledDelete).toBeDisabled();
  });

  it('lets Shift-click skip the delete confirmation', () => {
    const onDeleteSession = vi.fn();
    render(
      <Sidebar
        workspaces={WORKSPACES}
        worktrees={[]}
        sessions={SESSIONS}
        activeSessionId={null}
        activeWorkspaceId="ws-1"
        agentDir="/home/user/.micropi/agent"
        onNewSession={vi.fn()}
        onNewSessionInWorkspace={vi.fn()}
        onSelectSession={vi.fn()}
        onUpdateWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onOpenWorkspaceHost={vi.fn()}
        onOpenWorkspaceSettings={vi.fn()}
        onUpdateSessionMeta={vi.fn()}
        onRenameSession={vi.fn()}
        onDeleteSession={onDeleteSession}
        onOpenHostModal={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(screen.getAllByLabelText('Session options')[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }), { shiftKey: true });

    expect(onDeleteSession).toHaveBeenCalledWith('sess-alpha');
  });
});

describe('Sidebar worktrees, tombstones, cwdMissing, and fork menu', () => {
  const WS_LIST: Workspace[] = [
    ...WORKSPACES,
    {
      id: 'ws-2',
      name: 'other-repo',
      path: '/repo/other-repo',
      addedAt: '2026-01-01T00:00:00Z',
      lastUsed: '2026-01-01T00:00:00Z',
    },
  ];

  const WORKTREES: WorktreeLink[] = [
    {
      workspaceId: 'ws-1',
      branch: 'feat/auth',
      path: '/home/user/.micropi/app/worktrees/microPi-123/feat-auth',
      createdAt: '2026-01-02T00:00:00Z',
    },
  ];

  const TOMBSTONES: WorktreeTombstone[] = [
    {
      workspaceId: 'ws-1',
      branch: 'wt/old-fix',
      path: '/home/user/.micropi/app/worktrees/microPi-123/old-fix',
      deletedAt: '2026-01-03T00:00:00Z',
    },
  ];

  const WT_SESSIONS: SessionSummary[] = [
    ...SESSIONS,
    {
      id: 'sess-wt',
      path: '/tmp/wt.jsonl',
      cwd: '/home/user/.micropi/app/worktrees/microPi-123/feat-auth/',
      name: 'Auth worktree task',
      messageCount: 3,
      created: '2026-01-02T00:00:00Z',
      modified: '2026-01-03T00:00:00Z',
      active: false,
      running: true,
      readOnly: false,
    },
    {
      id: 'sess-tomb',
      path: '/tmp/tomb.jsonl',
      cwd: '/home/user/.micropi/app/worktrees/microPi-123/old-fix',
      name: 'Deleted worktree session',
      messageCount: 5,
      created: '2026-01-01T00:00:00Z',
      modified: '2026-01-02T12:00:00Z',
      active: false,
      running: false,
      readOnly: true,
      readOnlyReason: 'cwd_missing',
      cwdMissing: true,
    },
    {
      id: 'sess-other-main',
      path: '/tmp/other.jsonl',
      cwd: '/repo/other-repo',
      name: 'Other main session',
      messageCount: 2,
      created: '2026-01-01T00:00:00Z',
      modified: '2026-01-02T00:00:00Z',
      active: false,
      running: false,
      readOnly: false,
    },
  ];

  const baseProps = {
    workspaces: WS_LIST,
    worktrees: WORKTREES,
    worktreeTombstones: TOMBSTONES,
    sessions: WT_SESSIONS,
    activeSessionId: null,
    activeWorkspaceId: 'ws-1',
    agentDir: '/home/user/.micropi/agent',
    onNewSession: vi.fn(),
    onNewSessionInWorkspace: vi.fn(),
    onSelectSession: vi.fn(),
    onUpdateWorkspace: vi.fn(),
    onRemoveWorkspace: vi.fn(),
    onOpenWorkspaceHost: vi.fn(),
    onOpenWorkspaceSettings: vi.fn(),
    onUpdateSessionMeta: vi.fn(),
    onRenameSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onForkSession: vi.fn(),
    onOpenHostModal: vi.fn(),
    onOpenSettings: vi.fn(),
  };

  it('groups tombstone sessions under parent workspace and renders branch pills and Removed vs CLI badges', () => {
    render(<Sidebar {...baseProps} />);

    // Tombstone & live worktree sessions must NOT orphan into "Other sessions"
    expect(screen.queryByText('Other sessions')).not.toBeInTheDocument();
    expect(screen.getByText('Auth worktree task')).toBeInTheDocument();
    expect(screen.getByText('Deleted worktree session')).toBeInTheDocument();

    // Branch pills with full branch name + path title
    const authPill = screen.getByText('feat/auth').closest('[title]');
    expect(authPill).toHaveAttribute(
      'title',
      'feat/auth\n/home/user/.micropi/app/worktrees/microPi-123/feat-auth/',
    );
    const tombPill = screen.getByText('wt/old-fix').closest('[title]');
    expect(tombPill).toHaveAttribute(
      'title',
      'wt/old-fix (removed)\n/home/user/.micropi/app/worktrees/microPi-123/old-fix',
    );

    // Removed badge for cwdMissing vs CLI badge for cli_locked
    expect(screen.getByText('Removed')).toBeInTheDocument();
    expect(screen.getByText('CLI')).toBeInTheDocument();
  });

  it('toggles Worktrees filter, hides non-worktree workspaces/sessions, and searches by branch name', () => {
    render(<Sidebar {...baseProps} />);

    const toggle = screen.getByRole('button', { name: 'Worktrees' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');

    // Only worktree & tombstone sessions visible; main sessions & empty workspace hidden
    expect(screen.getByText('Auth worktree task')).toBeInTheDocument();
    expect(screen.getByText('Deleted worktree session')).toBeInTheDocument();
    expect(screen.queryByText('Refactor parser')).not.toBeInTheDocument();
    expect(screen.queryByText('Live CLI session')).not.toBeInTheDocument();
    expect(screen.queryByText('Other main session')).not.toBeInTheDocument();
    expect(screen.queryByText('other-repo')).not.toBeInTheDocument();

    // Search by branch name while Worktrees filter is active
    const input = screen.getByLabelText('Filter sessions');
    fireEvent.change(input, { target: { value: 'old-fix' } });
    expect(screen.getByText('Deleted worktree session')).toBeInTheDocument();
    expect(screen.queryByText('Auth worktree task')).not.toBeInTheDocument();
  });

  it('enables Delete for cwdMissing sessions, keeps Delete disabled for CLI-locked, and wires Fork to worktree…', () => {
    const onDeleteSession = vi.fn();
    const onForkSession = vi.fn();
    render(
      <Sidebar
        {...baseProps}
        onDeleteSession={onDeleteSession}
        onForkSession={onForkSession}
      />,
    );

    // Open menu on running worktree session -> Fork to worktree… is disabled
    const wtRow = screen.getByText('Auth worktree task').closest('[data-selected]')!;
    const wtMenuBtn = wtRow.querySelector('[aria-label="Session options"]')!;
    fireEvent.click(wtMenuBtn);
    const forkDisabled = screen.getByRole('menuitem', { name: 'Fork to worktree…' });
    expect(forkDisabled).toBeDisabled();

    // Open menu on cwdMissing tombstone session -> Delete enabled & Fork enabled
    const tombRow = screen.getByText('Deleted worktree session').closest('[data-selected]')!;
    const tombMenuBtn = tombRow.querySelector('[aria-label="Session options"]')!;
    fireEvent.click(tombMenuBtn);

    const forkItem = screen.getByRole('menuitem', { name: 'Fork to worktree…' });
    expect(forkItem).not.toBeDisabled();
    fireEvent.click(forkItem);
    expect(onForkSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sess-tomb' }),
    );

    // Re-open menu on cwdMissing session and delete with two-step confirm
    fireEvent.click(tombMenuBtn);
    const delItem = screen.getByRole('menuitem', { name: 'Delete' });
    expect(delItem).not.toBeDisabled();
    fireEvent.click(delItem);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Confirm delete?' }));
    expect(onDeleteSession).toHaveBeenCalledWith('sess-tomb');

    // CLI-locked session still has Delete disabled
    const cliRow = screen.getByText('Live CLI session').closest('[data-selected]')!;
    fireEvent.click(cliRow.querySelector('[aria-label="Session options"]')!);
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeDisabled();
  });
});

describe('Sidebar ariaHidden, pointerdown dismiss, and capture-phase Escape', () => {
  const a11yBaseProps = {
    workspaces: WORKSPACES,
    worktrees: [] as WorktreeLink[],
    sessions: SESSIONS,
    activeSessionId: 'sess-alpha',
    activeWorkspaceId: 'ws-1',
    agentDir: '/home/user/.micropi/agent',
    onNewSession: vi.fn(),
    onNewSessionInWorkspace: vi.fn(),
    onSelectSession: vi.fn(),
    onUpdateWorkspace: vi.fn(),
    onRemoveWorkspace: vi.fn(),
    onOpenWorkspaceHost: vi.fn(),
    onOpenWorkspaceSettings: vi.fn(),
    onUpdateSessionMeta: vi.fn(),
    onRenameSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onOpenHostModal: vi.fn(),
    onOpenSettings: vi.fn(),
  };

  it('sets aria-hidden="true" and inert when ariaHidden={true}, and omits both when false or omitted', () => {
    const { container, rerender } = render(<Sidebar {...a11yBaseProps} />);
    const aside = container.querySelector('aside')!;

    expect(aside).not.toHaveAttribute('aria-hidden');
    expect(aside).not.toHaveAttribute('inert');

    rerender(<Sidebar {...a11yBaseProps} ariaHidden={false} />);
    expect(aside).not.toHaveAttribute('aria-hidden');
    expect(aside).not.toHaveAttribute('inert');

    rerender(<Sidebar {...a11yBaseProps} ariaHidden={true} />);
    expect(aside).toHaveAttribute('aria-hidden', 'true');
    expect(aside).toHaveAttribute('inert');
  });

  it('dismisses open context menu on pointerdown outside, but not inside menu or on menu trigger', () => {
    render(<Sidebar {...a11yBaseProps} />);

    const trigger = screen.getAllByLabelText('Session options')[0];
    expect(trigger).toHaveAttribute('data-menu-trigger', 'true');

    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    expect(menu).toBeInTheDocument();

    // Pointerdown inside menu should keep it open
    fireEvent.pointerDown(screen.getByRole('menuitem', { name: 'Rename' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();

    // Pointerdown on a menu trigger should keep it open (so click handler can toggle cleanly)
    fireEvent.pointerDown(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    // Pointerdown outside menu & trigger dismisses the menu
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('closes open context menu on Escape in capture phase and stops propagation to bubble window listener', () => {
    const bubbleKeySpy = vi.fn();
    window.addEventListener('keydown', bubbleKeySpy);
    try {
      render(<Sidebar {...a11yBaseProps} />);

      fireEvent.click(screen.getAllByLabelText('Session options')[0]);
      expect(screen.getByRole('menu')).toBeInTheDocument();

      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(bubbleKeySpy).not.toHaveBeenCalled();

      // Once menu is closed, Escape reaches the bubble-phase window listener
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(bubbleKeySpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', bubbleKeySpy);
    }
  });
});

describe('Sidebar full name headers and tooltips', () => {
  const LONG_WS_NAME = 'acme-platform-monorepo-billing-service-v2';
  const LONG_WS_PATH = '/home/developer/projects/acme-platform-monorepo-billing-service-v2';
  const ARCHIVED_WS_NAME = 'acme-platform-monorepo-legacy-archive';
  const ARCHIVED_WS_PATH = '/home/developer/projects/acme-platform-monorepo-legacy-archive';
  const LONG_BRANCH = 'feat/oauth2-pkce-callback-token-rotation-v2';
  const LONG_WT_PATH = '/home/developer/.micropi/app/worktrees/acme-1234/feat-oauth2-pkce-callback';
  const TOMB_BRANCH = 'feat/oauth2-pkce-removed-experiment';
  const TOMB_PATH = '/home/developer/.micropi/app/worktrees/acme-1234/feat-oauth2-removed';
  const LONG_PROMPT =
    'Investigate intermittent token refresh race condition across concurrent WebSocket reconnects when multiple browser tabs resume from sleep after 30 minutes of idle time';

  const FULL_WORKSPACES: Workspace[] = [
    {
      id: 'ws-long',
      name: LONG_WS_NAME,
      path: LONG_WS_PATH,
      addedAt: '2026-01-01T00:00:00Z',
      lastUsed: '2026-01-01T00:00:00Z',
    },
    {
      id: 'ws-arch',
      name: ARCHIVED_WS_NAME,
      path: ARCHIVED_WS_PATH,
      archived: true,
      addedAt: '2026-01-01T00:00:00Z',
      lastUsed: '2026-01-01T00:00:00Z',
    },
  ];

  const FULL_WORKTREES: WorktreeLink[] = [
    {
      workspaceId: 'ws-long',
      branch: LONG_BRANCH,
      path: LONG_WT_PATH,
      createdAt: '2026-01-02T00:00:00Z',
    },
  ];

  const FULL_TOMBSTONES: WorktreeTombstone[] = [
    {
      workspaceId: 'ws-long',
      branch: TOMB_BRANCH,
      path: TOMB_PATH,
      deletedAt: '2026-01-03T00:00:00Z',
    },
  ];

  const FULL_SESSIONS: SessionSummary[] = [
    {
      id: 'sess-main-unnamed',
      path: '/tmp/main.jsonl',
      cwd: LONG_WS_PATH,
      firstMessage: LONG_PROMPT,
      messageCount: 2,
      created: '2026-01-01T00:00:00Z',
      modified: '2026-01-04T00:00:00Z',
      active: false,
      running: false,
      readOnly: false,
    },
    {
      id: 'sess-wt-long',
      path: '/tmp/wt.jsonl',
      cwd: LONG_WT_PATH,
      name: 'Implement OAuth2 PKCE token rotation and refresh queue',
      messageCount: 5,
      created: '2026-01-02T00:00:00Z',
      modified: '2026-01-03T00:00:00Z',
      active: false,
      running: false,
      readOnly: false,
    },
    {
      id: 'sess-tomb-long',
      path: '/tmp/tomb.jsonl',
      cwd: TOMB_PATH,
      name: 'Experiment with refresh retry backoff',
      messageCount: 3,
      created: '2026-01-02T00:00:00Z',
      modified: '2026-01-02T12:00:00Z',
      active: false,
      running: false,
      readOnly: true,
      readOnlyReason: 'cwd_missing',
      cwdMissing: true,
    },
    {
      id: 'sess-ungrouped',
      path: '/tmp/ungr.jsonl',
      cwd: '/tmp/scratch-outside-workspace',
      name: 'Ad-hoc scratch check',
      messageCount: 1,
      created: '2026-01-01T00:00:00Z',
      modified: '2026-01-02T00:00:00Z',
      active: false,
      running: false,
      readOnly: false,
    },
  ];

  const fullProps = {
    workspaces: FULL_WORKSPACES,
    worktrees: FULL_WORKTREES,
    worktreeTombstones: FULL_TOMBSTONES,
    sessions: FULL_SESSIONS,
    activeSessionId: null,
    activeWorkspaceId: 'ws-long',
    agentDir: '/home/developer/.micropi/agent',
    onNewSession: vi.fn(),
    onNewSessionInWorkspace: vi.fn(),
    onSelectSession: vi.fn(),
    onUpdateWorkspace: vi.fn(),
    onRemoveWorkspace: vi.fn(),
    onOpenWorkspaceHost: vi.fn(),
    onOpenWorkspaceSettings: vi.fn(),
    onUpdateSessionMeta: vi.fn(),
    onRenameSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onForkSession: vi.fn(),
    onOpenHostModal: vi.fn(),
    onOpenSettings: vi.fn(),
  };

  it('shows full wrapped workspace name and path in workspace context menu and complete tooltips', () => {
    render(<Sidebar {...fullProps} />);

    // Active workspace tooltip includes name + path
    const wsBtn = screen.getByText(LONG_WS_NAME).closest('button')!;
    expect(wsBtn).toHaveAttribute('title', `${LONG_WS_NAME}\n${LONG_WS_PATH}`);

    // Open workspace menu and verify full name + path in header
    fireEvent.click(screen.getByLabelText(`Project options (${LONG_WS_NAME})`));
    const menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent(LONG_WS_NAME);
    expect(menu).toHaveTextContent(LONG_WS_PATH);

    // Close menu, expand Archive, and verify archived workspace tooltip includes name + path + restore hint
    fireEvent.pointerDown(document.body);
    fireEvent.click(screen.getByTitle('Expand archive'));
    const archBtn = screen.getByText(ARCHIVED_WS_NAME).closest('button')!;
    expect(archBtn).toHaveAttribute(
      'title',
      `${ARCHIVED_WS_NAME}\n${ARCHIVED_WS_PATH}\nClick to restore`,
    );
  });

  it('shows full session title, branch, and conditional CWD in session menus and complete row tooltips', () => {
    render(<Sidebar {...fullProps} />);

    const expectedFullUnnamed = `${LONG_PROMPT.slice(0, 159)}…`;

    // 1. Standard main-checkout unnamed session: full 160-char title in menu, redundant CWD omitted
    const mainRow = screen.getByText(LONG_PROMPT.slice(0, 64)).closest('button')!;
    expect(mainRow).toHaveAttribute('title', `${expectedFullUnnamed}\n${LONG_WS_PATH}`);

    const sessionMenuBtns = screen.getAllByLabelText('Session options');
    fireEvent.click(sessionMenuBtns[0]);
    let menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent(expectedFullUnnamed);
    expect(menu).not.toHaveTextContent(LONG_WS_PATH);

    // 2. Worktree session: row tooltip has full name + Worktree branch + CWD; menu shows all three
    const wtRow = screen
      .getByText('Implement OAuth2 PKCE token rotation and refresh queue')
      .closest('button')!;
    expect(wtRow).toHaveAttribute(
      'title',
      `Implement OAuth2 PKCE token rotation and refresh queue\nWorktree: ${LONG_BRANCH}\n${LONG_WT_PATH}`,
    );
    fireEvent.click(sessionMenuBtns[1]);
    menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent('Implement OAuth2 PKCE token rotation and refresh queue');
    expect(menu).toHaveTextContent(LONG_BRANCH);
    expect(menu).toHaveTextContent(LONG_WT_PATH);

    // 3. Removed tombstone worktree session: marks (removed) in tooltip and menu header + shows CWD
    const tombRow = screen.getByText('Experiment with refresh retry backoff').closest('button')!;
    expect(tombRow).toHaveAttribute(
      'title',
      `Experiment with refresh retry backoff\nWorktree: ${TOMB_BRANCH} (removed)\n${TOMB_PATH}`,
    );
    fireEvent.click(sessionMenuBtns[2]);
    menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent('Experiment with refresh retry backoff');
    expect(menu).toHaveTextContent(`${TOMB_BRANCH} (removed)`);
    expect(menu).toHaveTextContent(TOMB_PATH);

    // 4. Ungrouped session: shows CWD in menu header since it's outside registered workspaces
    fireEvent.click(sessionMenuBtns[3]);
    menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent('Ad-hoc scratch check');
    expect(menu).toHaveTextContent('/tmp/scratch-outside-workspace');
  });
});
