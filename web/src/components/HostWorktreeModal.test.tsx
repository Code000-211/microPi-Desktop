import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import type { SessionDetail, Workspace, WorktreeLink } from '../lib/types';
import { HostWorktreeModal } from './HostWorktreeModal';

const WS: Workspace = {
  id: 'ws-1',
  name: 'Repo',
  path: '/tmp/repo',
  addedAt: '2026-01-01T00:00:00Z',
  lastUsed: '2026-01-01T00:00:00Z',
};

const WT_ALPHA: WorktreeLink = {
  workspaceId: 'ws-1',
  branch: 'wt/alpha',
  path: '/tmp/wt/alpha',
  createdAt: '2026-01-01T00:00:00Z',
};

const WT_BETA: WorktreeLink = {
  workspaceId: 'ws-1',
  branch: 'wt/beta',
  path: '/tmp/wt/beta',
  createdAt: '2026-01-01T00:00:00Z',
};

function makeSession(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: 'sess-1',
    path: '/tmp/sess-1.jsonl',
    cwd: '/tmp/wt/alpha',
    name: 'Session 1',
    readOnly: false,
    running: false,
    ...overrides,
  };
}

function renderModal(overrides: Partial<React.ComponentProps<typeof HostWorktreeModal>> = {}) {
  return render(
    <HostWorktreeModal
      workspaces={[WS]}
      worktrees={[WT_ALPHA, WT_BETA]}
      activeWorkspace={WS}
      isGitRepo={true}
      sshHosts={[]}
      activeHostLabel="Local"
      onClose={vi.fn()}
      onAddWorkspace={vi.fn(async () => {})}
      onSelectWorkspace={vi.fn()}
      onRemoveWorkspace={vi.fn(async () => {})}
      onCreateWorktree={vi.fn(async () => {})}
      onStartSessionInDir={vi.fn()}
      onSelectHeroTarget={vi.fn()}
      onRemoveWorktree={vi.fn(async () => {})}
      onMergeWorktree={vi.fn(async () => {})}
      onConnectLocal={vi.fn()}
      onConnectSSHHost={vi.fn(async () => {})}
      {...overrides}
    />,
  );
}

describe('HostWorktreeModal SSH connecting state', () => {
  it('shows Connecting… and disables host switch buttons while connecting, then resets on settle', async () => {
    let resolveConnect!: () => void;
    const onConnectSSHHost = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    renderModal({
      workspaces: [],
      worktrees: [],
      activeWorkspace: null,
      isGitRepo: false,
      sshHosts: [
        { alias: 'inference', hostName: '10.0.0.5' },
        { alias: 'arm-box', hostName: '10.0.0.6' },
      ],
      onConnectSSHHost,
    });

    const connectButtons = screen.getAllByRole('button', { name: 'Connect' });
    expect(connectButtons).toHaveLength(2);

    fireEvent.click(connectButtons[0]);
    expect(onConnectSSHHost).toHaveBeenCalledWith('inference');

    expect(screen.getByRole('button', { name: 'Connecting…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();

    resolveConnect();
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Connect' })).toHaveLength(2);
    });
  });

  it('marks the currently connected SSH host as Active', () => {
    renderModal({
      workspaces: [],
      worktrees: [],
      activeWorkspace: null,
      isGitRepo: false,
      sshHosts: [{ alias: 'inference', hostName: '10.0.0.5' }],
      activeHostLabel: 'ssh: inference',
    });

    expect(screen.getByRole('button', { name: 'Switch' })).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
  });
});

describe('HostWorktreeModal worktree actions', () => {
  it('selects workspace without resetting hero target and handles Hero Select + close', () => {
    const onSelectWorkspace = vi.fn();
    const onSelectHeroTarget = vi.fn();
    const onClose = vi.fn();

    renderModal({
      inChatSession: false,
      activeWorktreePath: undefined,
      onSelectWorkspace,
      onSelectHeroTarget,
      onClose,
    });

    fireEvent.click(screen.getByText('Repo'));
    expect(onSelectWorkspace).toHaveBeenCalledWith(WS);
    expect(onSelectHeroTarget).not.toHaveBeenCalled();

    expect(screen.getByText('Selected')).toBeInTheDocument();
    const selectBtns = screen.getAllByRole('button', { name: 'Select' });
    fireEvent.click(selectBtns[0]);
    expect(onSelectHeroTarget).toHaveBeenCalledWith('/tmp/wt/alpha');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows Current session badge, New session, and Fork… in chat mode', () => {
    const onStartSessionInDir = vi.fn();
    const onForkToWorktree = vi.fn();
    const onClose = vi.fn();

    renderModal({
      inChatSession: true,
      activeSession: makeSession({ cwd: '/tmp/wt/alpha/' }),
      activeWorktreePath: '/tmp/wt/alpha',
      onStartSessionInDir,
      onForkToWorktree,
      onClose,
    });

    expect(screen.getByText('Current session')).toBeInTheDocument();
    // Main and wt/beta get Fork… (wt/alpha is current session so 2 Fork… buttons)
    const forkBtns = screen.getAllByRole('button', { name: 'Fork…' });
    expect(forkBtns).toHaveLength(2);
    fireEvent.click(forkBtns[1]);
    expect(onForkToWorktree).toHaveBeenCalledWith('/tmp/wt/beta');
    expect(onClose).toHaveBeenCalledTimes(1);

    const newSessionBtns = screen.getAllByRole('button', { name: 'New session' });
    fireEvent.click(newSessionBtns[0]);
    expect(onStartSessionInDir).toHaveBeenCalledWith(WS, undefined);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('expands Merge… inline controls and handles 409 worktree_dirty confirmation', async () => {
    const onMergeWorktree = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, 'worktree has uncommitted changes', { code: 'worktree_dirty', dirtyCount: 2 }))
      .mockResolvedValueOnce(undefined);

    renderModal({
      worktrees: [WT_ALPHA],
      onMergeWorktree,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Merge…' }));
    const checkbox = screen.getByLabelText('Delete local branch') as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Merge & delete' }));
    await waitFor(() => {
      expect(onMergeWorktree).toHaveBeenNthCalledWith(1, 'ws-1', '/tmp/wt/alpha', {
        deleteWorktree: true,
        deleteBranch: true,
        forceDelete: false,
      });
    });

    expect(await screen.findByText('2 uncommitted change(s) — Force merge & delete?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Force merge & delete' }));

    await waitFor(() => {
      expect(onMergeWorktree).toHaveBeenNthCalledWith(2, 'ws-1', '/tmp/wt/alpha', {
        deleteWorktree: true,
        deleteBranch: true,
        forceDelete: true,
      });
    });
  });

  it('handles Delete dirty confirmation and Shift-click bypass', async () => {
    const onRemoveWorktree = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, 'worktree has uncommitted changes', { code: 'worktree_dirty', dirtyCount: 3 }))
      .mockResolvedValue(undefined);

    renderModal({
      worktrees: [WT_ALPHA],
      onRemoveWorktree,
    });

    const deleteBtn = screen.getByRole('button', { name: 'Delete' });
    fireEvent.click(deleteBtn);
    await waitFor(() => {
      expect(onRemoveWorktree).toHaveBeenNthCalledWith(1, 'ws-1', '/tmp/wt/alpha', { force: false });
    });

    expect(await screen.findByText('3 uncommitted change(s) — Force delete?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Force delete' }));
    await waitFor(() => {
      expect(onRemoveWorktree).toHaveBeenNthCalledWith(2, 'ws-1', '/tmp/wt/alpha', { force: true });
    });

    fireEvent.click(deleteBtn, { shiftKey: true });
    await waitFor(() => {
      expect(onRemoveWorktree).toHaveBeenNthCalledWith(3, 'ws-1', '/tmp/wt/alpha', { force: true });
    });
  });

  it('closes modal after creating a worktree', async () => {
    const onCreateWorktree = vi.fn(async () => {});
    const onClose = vi.fn();
    renderModal({ onCreateWorktree, onClose });

    fireEvent.change(screen.getByPlaceholderText('wt/feature-name'), { target: { value: 'wt/new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(onCreateWorktree).toHaveBeenCalledWith('ws-1', 'wt/new');
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
