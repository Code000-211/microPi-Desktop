import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SessionDetail } from '../lib/types';
import { ChatView } from './ChatView';

function makeSession(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: 'sess-1',
    path: '/tmp/sess-1.jsonl',
    cwd: '/tmp/repo',
    name: 'Test session',
    readOnly: false,
    running: false,
    hydrating: false,
    messages: [],
    jobs: [],
    checksEnabled: true,
    checksBusy: false,
    checks: { enabled: true, busy: false, diagnostics: [] },
    ...overrides,
  };
}

function renderChat(
  session: SessionDetail,
  overrides: Partial<React.ComponentProps<typeof ChatView>> = {},
) {
  const onToggleChecks = vi.fn();
  const onOpenRight = vi.fn();
  render(
    <ChatView
      session={session}
      workspaceName="microPi-Desktop"
      branch="main"
      diffFiles={[]}
      models={[]}
      modelsLoading={false}
      commands={[]}
      streamingText=""
      streamingThinking=""
      thinkingActive={false}
      turnThinkingSec={{}}
      activeTools={[]}
      queuedSteering={[]}
      queuedFollowUp={[]}
      compacting={false}
      searchOpen={false}
      composerRefs={[]}
      externalDraft={null}
      collapseThinkingDefault={true}
      onSyncDraft={vi.fn()}
      onRemoveRef={vi.fn()}
      onSend={vi.fn()}
      onSteer={vi.fn()}
      onFollowUp={vi.fn()}
      onAbort={vi.fn()}
      onRetry={vi.fn()}
      onCompact={vi.fn()}
      onToggleSearch={vi.fn()}
      onTakeover={vi.fn()}
      onSelectModel={vi.fn()}
      onSelectThinking={vi.fn()}
      onToggleChecks={onToggleChecks}
      onReloadModels={vi.fn()}
      onManageProviders={vi.fn()}
      onOpenRight={onOpenRight}
      onOpenHostModal={vi.fn()}
      onUIResponse={vi.fn()}
      onWorkflowAction={vi.fn()}
      onToast={vi.fn()}
      {...overrides}
    />,
  );
  return { onToggleChecks, onOpenRight };
}

describe('ChatView checks toggle button', () => {
  it('toggles background checks off when clicking Checks active', () => {
    const { onToggleChecks } = renderChat(makeSession({ checksEnabled: true }));

    const btn = screen.getByRole('button', { name: 'Checks active' });
    expect(btn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(btn);
    expect(onToggleChecks).toHaveBeenCalledWith(false);
  });

  it('toggles background checks on when clicking Checks off', () => {
    const { onToggleChecks } = renderChat(
      makeSession({
        checksEnabled: false,
        checks: { enabled: false, busy: false, diagnostics: [] },
      }),
    );

    const btn = screen.getByRole('button', { name: 'Checks off' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(btn);
    expect(onToggleChecks).toHaveBeenCalledWith(true);
  });

  it('keeps diagnostics count as a separate Hub button and disables toggle in read-only mode', () => {
    const { onToggleChecks, onOpenRight } = renderChat(
      makeSession({
        readOnly: true,
        checksEnabled: true,
        checks: {
          enabled: true,
          busy: false,
          diagnostics: [
            { checker: 'go', file: 'main.go', line: 10, column: 2, severity: 'error', message: 'undefined foo' },
            { checker: 'go', file: 'main.go', line: 12, column: 1, severity: 'warning', message: 'unused bar' },
          ],
        },
      }),
    );

    const toggleBtn = screen.getByRole('button', { name: 'Checks active' });
    expect(toggleBtn).toBeDisabled();
    fireEvent.click(toggleBtn);
    expect(onToggleChecks).not.toHaveBeenCalled();

    const diagBtn = screen.getByRole('button', { name: '1 error, 1 warn' });
    fireEvent.click(diagBtn);
    expect(onOpenRight).toHaveBeenCalledWith('jobs');
  });
});
