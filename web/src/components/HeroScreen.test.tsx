import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import type { Workspace, WorktreeLink } from '../lib/types';
import { HeroScreen } from './HeroScreen';

const WORKSPACE: Workspace = {
  id: 'ws-test',
  name: 'Test',
  path: '/tmp/Test',
  addedAt: '2026-01-01T00:00:00Z',
  lastUsed: '2026-01-01T00:00:00Z',
};

const WORKTREES: WorktreeLink[] = [
  {
    workspaceId: 'ws-test',
    branch: 'wt/alpha',
    path: '/tmp/wt/alpha',
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    workspaceId: 'ws-other',
    branch: 'wt/foreign',
    path: '/tmp/wt/foreign',
    createdAt: '2026-01-01T00:00:00Z',
  },
];

function renderHero(overrides: Partial<React.ComponentProps<typeof HeroScreen>> = {}) {
  return render(
    <HeroScreen
      theme="dark"
      workspace={WORKSPACE}
      isGitRepo={false}
      target={{ mode: 'main' }}
      worktrees={[]}
      busy={false}
      models={[]}
      modelsLoading={false}
      selectedModel={null}
      thinkingLevel="high"
      onChangeTarget={vi.fn()}
      onOpenHostModal={vi.fn()}
      onOpenPromptSettings={vi.fn()}
      onSelectModel={vi.fn()}
      onSelectThinking={vi.fn()}
      onReloadModels={vi.fn()}
      onManageProviders={vi.fn()}
      onToast={vi.fn()}
      onStartSession={vi.fn()}
      {...overrides}
    />,
  );
}

describe('HeroScreen meta bar', () => {
  it('does not render a redundant workspace chip above the composer when a workspace is active', () => {
    renderHero({ workspace: WORKSPACE, isGitRepo: false });

    expect(screen.queryByRole('button', { name: 'Test' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select workspace' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Describe a task for Test/)).toBeInTheDocument();
  });

  it('shows Select workspace when no workspace is selected', () => {
    renderHero({ workspace: null, isGitRepo: false });

    expect(screen.getByRole('button', { name: 'Select workspace' })).toBeInTheDocument();
  });

  it('shows Direct in repo and Worktree toggle when active workspace is a Git repository', () => {
    const onChangeTarget = vi.fn();
    renderHero({
      workspace: WORKSPACE,
      isGitRepo: true,
      target: { mode: 'main' },
      onChangeTarget,
    });

    expect(screen.queryByRole('button', { name: 'Test' })).not.toBeInTheDocument();
    const directBtn = screen.getByRole('button', { name: 'Direct in repo' });
    const worktreeBtn = screen.getByRole('button', { name: 'Worktree' });
    expect(directBtn).toHaveAttribute('aria-pressed', 'true');
    expect(worktreeBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(worktreeBtn);
    expect(onChangeTarget).toHaveBeenCalledWith({ mode: 'new_worktree', branch: '' });
  });

  it('renders inline branch input and workspace-scoped existing worktree selector when Worktree is active', () => {
    const onChangeTarget = vi.fn();
    renderHero({
      workspace: WORKSPACE,
      isGitRepo: true,
      target: { mode: 'new_worktree', branch: 'wt/feat' },
      worktrees: WORKTREES,
      onChangeTarget,
    });

    const branchInput = screen.getByPlaceholderText('wt/feature-name (optional)') as HTMLInputElement;
    expect(branchInput.value).toBe('wt/feat');
    fireEvent.change(branchInput, { target: { value: 'wt/updated' } });
    expect(onChangeTarget).toHaveBeenCalledWith({ mode: 'new_worktree', branch: 'wt/updated' });

    const select = screen.getByRole('combobox', { name: 'Existing worktree' }) as HTMLSelectElement;
    const optionTexts = Array.from(select.options).map((o) => o.textContent);
    expect(optionTexts).toContain('wt/alpha');
    expect(optionTexts).not.toContain('wt/foreign');

    fireEvent.change(select, { target: { value: '/tmp/wt/alpha' } });
    expect(onChangeTarget).toHaveBeenCalledWith({ mode: 'existing_worktree', path: '/tmp/wt/alpha' });
  });
});

describe('HeroScreen @-mention autocomplete', () => {
  it('queries workspaceFiles with target worktree and inserts file on Enter without submitting', async () => {
    const spy = vi
      .spyOn(api, 'workspaceFiles')
      .mockResolvedValue({ files: ['internal/daemon/worktrees.go', 'web/src/App.tsx'] });
    const onStartSession = vi.fn();

    renderHero({
      workspace: WORKSPACE,
      isGitRepo: true,
      target: { mode: 'existing_worktree', path: '/tmp/wt/alpha' },
      worktrees: WORKTREES,
      onStartSession,
    });

    const textarea = screen.getByPlaceholderText(/Describe a task for Test/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'inspect @work' } });

    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith('ws-test', 'work', '/tmp/wt/alpha', 20);
    });
    expect(await screen.findByText('worktrees.go')).toBeInTheDocument();

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onStartSession).not.toHaveBeenCalled();
    expect(textarea.value).toBe('inspect @internal/daemon/worktrees.go ');

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onStartSession).toHaveBeenCalledWith('inspect @internal/daemon/worktrees.go', undefined);

    spy.mockRestore();
  });
});
