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

  it('toggles per-session auto-approve when onToggleAutoApprove is provided', () => {
    const onToggleAutoApprove = vi.fn();
    renderChat(
      makeSession({
        ui: { workingVisible: false, autoApprove: false, statuses: {}, widgets: {}, pending: [] },
      }),
      { onToggleAutoApprove },
    );

    const btn = screen.getByRole('button', { name: 'Auto-approve off' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(btn);
    expect(onToggleAutoApprove).toHaveBeenCalledWith(true);
  });
});

describe('ChatView ergonomics: @-mentions, inline edit diff, reuse, and cost/context meter', () => {
  it('supports @-file mention autocomplete and inserts selected path', async () => {
    const { api } = await import('../lib/api');
    const spy = vi
      .spyOn(api, 'workspaceFiles')
      .mockResolvedValue({ files: ['internal/daemon/git_stage.go', 'web/src/App.tsx'] });

    renderChat(makeSession(), { workspaceId: 'ws-1' });
    const textarea = screen.getByPlaceholderText(/Describe a task/);
    fireEvent.change(textarea, { target: { value: 'inspect @git' } });

    const item = await screen.findByText('git_stage.go');
    fireEvent.mouseDown(item);
    expect((textarea as HTMLTextAreaElement).value).toBe('inspect @internal/daemon/git_stage.go ');

    spy.mockRestore();
  });

  it('renders inline diff preview for edit tool steps, cost/context bar, and loads user prompt into composer on Edit', () => {
    const session = makeSession({
      contextUsage: { tokens: 17000, contextWindow: 200000, percent: 8.5 },
      stats: { cost: 0.042 },
      messages: [
        { role: 'user', content: 'Harden StageFiles' },
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'tc-1',
              name: 'edit',
              arguments: {
                path: 'internal/daemon/git_stage.go',
                oldText: 'return nil',
                newText: 'return validate(p)',
              },
            },
            { type: 'text', text: 'Done.' },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'edit',
          content: [{ type: 'text', text: 'Updated' }],
        },
      ],
    });

    renderChat(session);

    // Context + session cost visible in stats dock
    expect(screen.getByText('17k / 200k')).toBeInTheDocument();
    expect(screen.getByText('$0.04')).toBeInTheDocument();

    // Expand tool steps -> expand edit step -> inline diff visible
    fireEvent.click(screen.getByRole('button', { name: /1 step/ }));
    fireEvent.click(screen.getByRole('button', { name: /Edited internal\/daemon\/git_stage\.go/ }));
    expect(screen.getByText(/-1/)).toBeInTheDocument();
    expect(screen.getByText(/\+1/)).toBeInTheDocument();

    // Clicking Edit on user prompt loads it into composer
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const textarea = screen.getByPlaceholderText(/Describe a task/) as HTMLTextAreaElement;
    expect(textarea.value).toBe('Harden StageFiles');
  });
});

describe('ChatView /new slash command', () => {
  it('invokes onNewSession and does not send /new to the model', () => {
    const onSend = vi.fn();
    const onSteer = vi.fn();
    const onNewSession = vi.fn();
    renderChat(makeSession(), { onSend, onSteer, onNewSession });

    const input = screen.getByPlaceholderText(/Describe a task/);
    fireEvent.change(input, { target: { value: '/new' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(onSteer).not.toHaveBeenCalled();
  });
});

describe('ChatView interleaved thinking and tool timeline', () => {
  it('renders thinking blocks with visible headings interleaved chronologically with tool calls', () => {
    const session = makeSession({
      messages: [
        { role: 'user', content: 'Fix goal gate' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '**Inspecting goal.go**\nLet me read the file first.' },
            { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'coding/workflows/goal.go' } },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'read',
          content: [{ type: 'text', text: 'file contents' }],
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '**Applying the fix**\nNow editing goalCompleteTool.' },
            { type: 'toolCall', id: 'tc-2', name: 'bash', arguments: { command: 'go test ./coding/workflows/' } },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'tc-2',
          toolName: 'bash',
          content: [{ type: 'text', text: 'ok' }],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'All fixed and verified.' }],
        },
      ],
    });

    renderChat(session);

    const think1Btn = screen.getByRole('button', { name: /Inspecting goal\.go/ });
    const think2Btn = screen.getByRole('button', { name: /Applying the fix/ });
    const stepBtns = screen.getAllByRole('button', { name: /1 step/ });
    const finalText = screen.getByText('All fixed and verified.');

    expect(stepBtns).toHaveLength(2);
    // Verify chronological DOM order: think1 -> tools1 -> think2 -> tools2 -> finalText
    expect(think1Btn.compareDocumentPosition(stepBtns[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stepBtns[0].compareDocumentPosition(think2Btn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(think2Btn.compareDocumentPosition(stepBtns[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stepBtns[1].compareDocumentPosition(finalText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Collapsed by default; clicking expands only that thinking block
    expect(screen.queryByText(/Let me read the file first\./)).not.toBeInTheDocument();
    fireEvent.click(think1Btn);
    expect(screen.getByText(/Let me read the file first\./)).toBeInTheDocument();
    expect(screen.queryByText(/Now editing goalCompleteTool\./)).not.toBeInTheDocument();
  });

  it('attaches text files dropped anywhere on the chat window and includes them on send', async () => {
    const onSend = vi.fn();
    renderChat(makeSession(), { onSend });
    const textarea = screen.getByPlaceholderText(/Describe a task/);
    const chatWrap = textarea.closest('[class*="chatWrap"]') as HTMLElement;
    expect(chatWrap).toBeTruthy();

    const logFile = new File(['panic: nil pointer'], 'error.log', { type: '' });
    fireEvent.dragOver(chatWrap, { dataTransfer: { types: ['Files'] } });
    expect(screen.getByText('Drop files to attach')).toBeInTheDocument();

    fireEvent.drop(chatWrap, { dataTransfer: { types: ['Files'], files: [logFile], items: [] } });
    expect(await screen.findByText('error.log')).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: 'Please inspect this' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toContain('Please inspect this');
    expect(onSend.mock.calls[0][0]).toContain('<attached_file name="error.log">');
    expect(onSend.mock.calls[0][0]).toContain('panic: nil pointer');
  });
});

describe('ChatView worktree branch, Fork CTA, cwdMissing banner, and fork handoff divider', () => {
  it('shows real branch name (not "Worktree") with path tooltip and header Fork CTA', () => {
    const onForkSession = vi.fn();
    renderChat(
      makeSession({ cwd: '/tmp/wt/auth-fix', running: false }),
      { branch: 'wt/auth-fix', worktreePath: '/tmp/wt/auth-fix', onForkSession },
    );

    const branchButtons = screen.getAllByRole('button', { name: 'wt/auth-fix' });
    expect(branchButtons).toHaveLength(2);
    for (const btn of branchButtons) {
      expect(btn).toHaveAttribute('title', 'wt/auth-fix · /tmp/wt/auth-fix');
    }
    expect(screen.queryByRole('button', { name: 'Worktree' })).not.toBeInTheDocument();

    const forkBtn = screen.getByRole('button', { name: 'Fork' });
    expect(forkBtn).not.toBeDisabled();
    fireEvent.click(forkBtn);
    expect(onForkSession).toHaveBeenCalledTimes(1);
  });

  it('disables header Fork CTA while session is running', () => {
    renderChat(makeSession({ running: true }), { onForkSession: vi.fn() });
    expect(screen.getByRole('button', { name: 'Fork' })).toBeDisabled();
  });

  it('renders distinct cwdMissing banner with Fork to new worktree… (no Take over) vs cli_locked banner', () => {
    const onForkSession = vi.fn();
    const { rerender } = render(
      <ChatView
        session={makeSession({ readOnly: true, cwdMissing: true, readOnlyReason: 'cwd_missing' })}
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
        onToggleChecks={vi.fn()}
        onReloadModels={vi.fn()}
        onManageProviders={vi.fn()}
        onOpenRight={vi.fn()}
        onOpenHostModal={vi.fn()}
        onForkSession={onForkSession}
        onUIResponse={vi.fn()}
        onWorkflowAction={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    expect(screen.getByText('Worktree / directory no longer exists — read-only')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Take over' })).not.toBeInTheDocument();
    expect(
      screen.getByPlaceholderText('Directory no longer exists — fork to continue in a new worktree…'),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Fork to new worktree…' }));
    expect(onForkSession).toHaveBeenCalledTimes(1);

    rerender(
      <ChatView
        session={makeSession({ readOnly: true, cwdMissing: false, readOnlyReason: 'cli_locked' })}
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
        onToggleChecks={vi.fn()}
        onReloadModels={vi.fn()}
        onManageProviders={vi.fn()}
        onOpenRight={vi.fn()}
        onOpenHostModal={vi.fn()}
        onForkSession={onForkSession}
        onUIResponse={vi.fn()}
        onWorkflowAction={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    expect(screen.getByText('Active in upi CLI — read-only (live updates via fsnotify)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Take over' })).toBeInTheDocument();
  });

  it('renders worktree-fork-handoff divider pill for both tagged Custom and flat messages', () => {
    const session = makeSession({
      messages: [
        { role: 'user', content: 'First prompt' },
        { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] },
        {
          Custom: {
            role: 'custom',
            customType: 'worktree-fork-handoff',
            content: '[Automatic microPi-Desktop notice: forked]',
            details: { sourceBranch: 'main', targetBranch: 'wt/custom-tagged' },
          },
        },
        { role: 'user', content: 'Second prompt' },
        {
          role: 'custom',
          customType: 'worktree-fork-handoff',
          content: '[Automatic microPi-Desktop notice: forked again]',
          details: { sourceBranch: 'wt/custom-tagged', targetBranch: 'wt/flat-msg' },
        },
      ],
    });

    renderChat(session);

    expect(screen.getByText('Forked to wt/custom-tagged')).toBeInTheDocument();
    expect(screen.getByText('Forked to wt/flat-msg')).toBeInTheDocument();
    expect(screen.queryByText(/Automatic microPi-Desktop notice/)).not.toBeInTheDocument();
  });
});
