import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Workspace } from '../lib/types';
import { HeroScreen } from './HeroScreen';

const WORKSPACE: Workspace = {
  id: 'ws-test',
  name: 'Test',
  path: '/tmp/Test',
  addedAt: '2026-01-01T00:00:00Z',
  lastUsed: '2026-01-01T00:00:00Z',
};

function renderHero(overrides: Partial<React.ComponentProps<typeof HeroScreen>> = {}) {
  return render(
    <HeroScreen
      theme="dark"
      workspace={WORKSPACE}
      isGitRepo={false}
      useWorktree={false}
      busy={false}
      models={[]}
      modelsLoading={false}
      selectedModel={null}
      thinkingLevel="high"
      onToggleWorktree={vi.fn()}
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
    expect(screen.queryByRole('button', { name: 'Workspace wählen' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Aufgabe für Test beschreiben/)).toBeInTheDocument();
  });

  it('shows Workspace wählen when no workspace is selected', () => {
    renderHero({ workspace: null, isGitRepo: false });

    expect(screen.getByRole('button', { name: 'Workspace wählen' })).toBeInTheDocument();
  });

  it('shows only the worktree toggle when active workspace is a Git repository', () => {
    renderHero({ workspace: WORKSPACE, isGitRepo: true, useWorktree: false });

    expect(screen.queryByRole('button', { name: 'Test' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Direkt im Repo' })).toBeInTheDocument();
  });
});
