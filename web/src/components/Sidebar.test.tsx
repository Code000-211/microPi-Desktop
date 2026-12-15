import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary, Workspace } from '../lib/types';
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
