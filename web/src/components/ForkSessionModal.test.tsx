import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary, Workspace, WorktreeLink } from '../lib/types';
import { ForkSessionModal } from './ForkSessionModal';

const WORKSPACE: Workspace = {
  id: 'ws-1',
  name: 'Repo',
  path: '/tmp/repo',
  addedAt: '2026-01-01T00:00:00Z',
  lastUsed: '2026-01-01T00:00:00Z',
};

const WORKTREES: WorktreeLink[] = [
  {
    workspaceId: 'ws-1',
    branch: 'wt/alpha',
    path: '/tmp/worktrees/alpha',
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    workspaceId: 'ws-1',
    branch: 'wt/beta',
    path: '/tmp/worktrees/beta',
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    workspaceId: 'ws-other',
    branch: 'wt/other',
    path: '/tmp/worktrees/other',
    createdAt: '2026-01-01T00:00:00Z',
  },
];

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    path: '/tmp/sess-1.jsonl',
    cwd: '/tmp/repo/',
    name: 'Source session',
    messageCount: 3,
    created: '2026-01-01T00:00:00Z',
    modified: '2026-01-01T00:00:00Z',
    active: true,
    running: false,
    readOnly: false,
    ...overrides,
  };
}

describe('ForkSessionModal', () => {
  it('defaults to New worktree, shows Clean HEAD vs Copy uncommitted changes when dirty, and submits copy payload', async () => {
    const onFork = vi.fn(async () => {});
    render(
      <ForkSessionModal
        sourceSession={makeSession()}
        workspace={WORKSPACE}
        worktrees={WORKTREES}
        hasUncommittedChanges={true}
        onClose={vi.fn()}
        onFork={onFork}
      />,
    );

    const branchInput = screen.getByPlaceholderText('wt/feature-name');
    fireEvent.change(branchInput, { target: { value: 'wt/my-fork' } });

    const cleanRadio = screen.getByLabelText(/Clean HEAD/i) as HTMLInputElement;
    const copyRadio = screen.getByLabelText(/Copy uncommitted changes/i) as HTMLInputElement;
    expect(cleanRadio.checked).toBe(true);
    expect(screen.getByText('Source checkout is left untouched')).toBeInTheDocument();

    fireEvent.click(copyRadio);
    expect(copyRadio.checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Fork session' }));

    await waitFor(() => {
      expect(onFork).toHaveBeenCalledWith({
        createWorktree: { workspaceId: 'ws-1', branch: 'wt/my-fork' },
        uncommittedMode: 'copy',
      });
    });
  });

  it('hides uncommitted changes options when clean or in existing target mode, and excludes sourceSession.cwd', async () => {
    const onFork = vi.fn(async () => {});
    render(
      <ForkSessionModal
        sourceSession={makeSession({ cwd: '/tmp/worktrees/alpha/' })}
        workspace={WORKSPACE}
        worktrees={WORKTREES}
        hasUncommittedChanges={true}
        onClose={vi.fn()}
        onFork={onFork}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Existing worktree / Main repo' }));
    expect(screen.queryByLabelText(/Clean HEAD/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Copy uncommitted changes/i)).not.toBeInTheDocument();

    const select = screen.getByRole('combobox') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((o) => o.value);
    expect(optionValues).toEqual(['/tmp/repo', '/tmp/worktrees/beta']);
    expect(optionValues).not.toContain('/tmp/worktrees/alpha');

    fireEvent.change(select, { target: { value: '/tmp/worktrees/beta' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fork session' }));

    await waitFor(() => {
      expect(onFork).toHaveBeenCalledWith({ cwd: '/tmp/worktrees/beta' });
    });
  });

  it('pre-selects Existing worktree / Main repo when defaultTargetCwd is provided', () => {
    render(
      <ForkSessionModal
        sourceSession={makeSession({ cwd: '/tmp/repo' })}
        workspace={WORKSPACE}
        worktrees={WORKTREES}
        defaultTargetCwd="/tmp/worktrees/beta/"
        hasUncommittedChanges={false}
        onClose={vi.fn()}
        onFork={vi.fn(async () => {})}
      />,
    );

    const existingTab = screen.getByRole('tab', { name: 'Existing worktree / Main repo' });
    expect(existingTab).toHaveAttribute('aria-selected', 'true');
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    expect(select.value).toBe('/tmp/worktrees/beta');
  });

  it('shows missing-dir note and hides uncommitted options when cwdMissing is true', () => {
    render(
      <ForkSessionModal
        sourceSession={makeSession({ cwdMissing: true, readOnly: true, readOnlyReason: 'cwd_missing' })}
        workspace={WORKSPACE}
        worktrees={WORKTREES}
        hasUncommittedChanges={true}
        onClose={vi.fn()}
        onFork={vi.fn(async () => {})}
      />,
    );

    expect(
      screen.getByText('Original directory no longer exists — forking transcript cleanly into target.'),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(/Copy uncommitted changes/i)).not.toBeInTheDocument();
  });

  it('shows busy state while forking and renders inline error on rejection', async () => {
    let rejectFork!: (err: Error) => void;
    const onFork = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectFork = reject;
        }),
    );

    render(
      <ForkSessionModal
        sourceSession={makeSession()}
        workspace={WORKSPACE}
        worktrees={WORKTREES}
        hasUncommittedChanges={false}
        onClose={vi.fn()}
        onFork={onFork}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Fork session' }));
    expect(screen.getByRole('button', { name: 'Forking…' })).toBeDisabled();

    rejectFork(new Error('branch already exists'));
    expect(await screen.findByRole('alert')).toHaveTextContent('branch already exists');
    expect(screen.getByRole('button', { name: 'Fork session' })).not.toBeDisabled();
  });
});
