import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HostWorktreeModal } from './HostWorktreeModal';

describe('HostWorktreeModal SSH connecting state', () => {
  it('shows Verbinde… and disables host switch buttons while connecting, then resets on settle', async () => {
    let resolveConnect!: () => void;
    const onConnectSSHHost = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    render(
      <HostWorktreeModal
        workspaces={[]}
        worktrees={[]}
        activeWorkspace={null}
        isGitRepo={false}
        sshHosts={[
          { alias: 'inference', hostName: '10.0.0.5' },
          { alias: 'arm-box', hostName: '10.0.0.6' },
        ]}
        activeHostLabel="Lokal"
        onClose={vi.fn()}
        onAddWorkspace={vi.fn(async () => {})}
        onSelectWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn(async () => {})}
        onCreateWorktree={vi.fn(async () => {})}
        onSelectWorktree={vi.fn()}
        onRemoveWorktree={vi.fn(async () => {})}
        onMergeWorktree={vi.fn(async () => {})}
        onConnectLocal={vi.fn()}
        onConnectSSHHost={onConnectSSHHost}
      />,
    );

    const connectButtons = screen.getAllByRole('button', { name: 'Verbinden' });
    expect(connectButtons).toHaveLength(2);

    fireEvent.click(connectButtons[0]);
    expect(onConnectSSHHost).toHaveBeenCalledWith('inference');

    expect(screen.getByRole('button', { name: 'Verbinde…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Verbinden' })).toBeDisabled();

    resolveConnect();
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Verbinden' })).toHaveLength(2);
    });
  });

  it('marks the currently connected SSH host as Aktiv', () => {
    render(
      <HostWorktreeModal
        workspaces={[]}
        worktrees={[]}
        activeWorkspace={null}
        isGitRepo={false}
        sshHosts={[{ alias: 'inference', hostName: '10.0.0.5' }]}
        activeHostLabel="ssh: inference"
        onClose={vi.fn()}
        onAddWorkspace={vi.fn(async () => {})}
        onSelectWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn(async () => {})}
        onCreateWorktree={vi.fn(async () => {})}
        onSelectWorktree={vi.fn()}
        onRemoveWorktree={vi.fn(async () => {})}
        onMergeWorktree={vi.fn(async () => {})}
        onConnectLocal={vi.fn()}
        onConnectSSHHost={vi.fn(async () => {})}
      />,
    );

    expect(screen.getByRole('button', { name: 'Wechseln' })).toBeInTheDocument();
    expect(screen.getByText('Aktiv')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Verbinden' })).not.toBeInTheDocument();
  });
});
