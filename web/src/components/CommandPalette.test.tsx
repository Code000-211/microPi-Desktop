import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { DEFAULT_KEYBINDINGS } from '../lib/keybindings';
import { CommandPalette } from './CommandPalette';

describe('CommandPalette', () => {
  it('lists matching files, sessions, and actions and runs the chosen item', async () => {
    const filesSpy = vi
      .spyOn(api, 'workspaceFiles')
      .mockResolvedValue({ files: ['internal/daemon/git_stage.go', 'web/src/App.tsx'] });

    const onOpenFile = vi.fn();
    const onSelectSession = vi.fn();
    const onToggleTerminal = vi.fn();
    const onClose = vi.fn();

    render(
      <CommandPalette
        workspaceId="ws-1"
        sessions={[
          {
            id: 's-1',
            path: '/tmp/s1.jsonl',
            cwd: '/repo/microPi-Desktop',
            name: 'Fix git staging',
            messageCount: 4,
            created: '2026-01-01T00:00:00Z',
            modified: '2026-01-01T00:00:00Z',
            active: false,
            running: false,
            readOnly: false,
          },
        ]}
        bindings={DEFAULT_KEYBINDINGS}
        hasActiveSession={true}
        checksEnabled={true}
        theme="dark"
        onClose={onClose}
        onOpenFile={onOpenFile}
        onSelectSession={onSelectSession}
        onNewSession={vi.fn()}
        onOpenRight={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTerminal={onToggleTerminal}
        onToggleChecks={vi.fn()}
        onToggleTheme={vi.fn()}
        onOpenHostModal={vi.fn()}
        onOpenSettings={vi.fn()}
        onCompact={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('git_stage.go')).toBeInTheDocument();
    });
    expect(screen.getByText('Fix git staging')).toBeInTheDocument();

    fireEvent.click(screen.getByText('git_stage.go'));
    expect(onOpenFile).toHaveBeenCalledWith('internal/daemon/git_stage.go');
    expect(onClose).toHaveBeenCalled();

    filesSpy.mockRestore();
  });
});
