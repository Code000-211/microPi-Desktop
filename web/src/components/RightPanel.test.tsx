import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../lib/api';
import { RightPanel } from './RightPanel';

describe('RightPanel polish: split diff, git log, branch switcher, and multi-file tabs', () => {
  it('toggles Split diff, opens commit log, and switches Git branches', async () => {
    const logSpy = vi.spyOn(api, 'gitLog').mockResolvedValue({
      commits: [
        { hash: 'abc123456', shortHash: 'abc1234', subject: 'feat: polish UI', author: 'Dev', relativeTime: '2m ago' },
      ],
    });
    const brSpy = vi.spyOn(api, 'gitBranches').mockResolvedValue({
      current: 'main',
      branches: [
        { name: 'main', current: true },
        { name: 'feat/polish', current: false },
      ],
    });
    const coSpy = vi.spyOn(api, 'gitCheckout').mockResolvedValue({ branch: 'feat/polish' });
    const onRefreshDiff = vi.fn();

    render(
      <RightPanel
        sessionId="s-1"
        workspaceId="ws-1"
        cwd="/tmp/repo"
        branch="main"
        isGitRepo={true}
        activeTab="diff"
        theme="dark"
        diffFiles={[
          {
            path: 'main.go',
            status: 'M',
            added: 1,
            removed: 1,
            staged: false,
            unstaged: true,
            patch: '@@ -1,2 +1,2 @@\n-oldLine()\n+newLine()\n',
          },
        ]}
        jobs={[]}
        checksEnabled={true}
        checksBusy={false}
        selectedFile={null}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onRefreshDiff={onRefreshDiff}
        onInsertRef={vi.fn()}
        onKillJob={vi.fn()}
        onMessageJob={vi.fn()}
        onWorkflowAction={vi.fn()}
        onSendCommand={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // Toggle split diff mode
    const splitBtn = screen.getByRole('button', { name: 'Split' });
    fireEvent.click(splitBtn);
    expect(splitBtn).toHaveAttribute('data-on', 'true');
    expect(screen.getByText(/oldLine/)).toBeInTheDocument();
    expect(screen.getByText(/newLine/)).toBeInTheDocument();

    // Open commit log drawer
    fireEvent.click(screen.getByRole('button', { name: 'Log' }));
    await waitFor(() => {
      expect(screen.getByText('abc1234')).toBeInTheDocument();
      expect(screen.getByText('feat: polish UI')).toBeInTheDocument();
    });

    // Open branch switcher and checkout feat/polish
    fireEvent.click(screen.getByRole('button', { name: 'main' }));
    const targetBranch = await screen.findByRole('button', { name: 'feat/polish' });
    fireEvent.click(targetBranch);
    await waitFor(() => {
      expect(coSpy).toHaveBeenCalledWith('ws-1', 'feat/polish', false, undefined);
      expect(onRefreshDiff).toHaveBeenCalled();
    });

    logSpy.mockRestore();
    brSpy.mockRestore();
    coSpy.mockRestore();
  });

  it('maintains multiple open file tabs in Files tab and supports closing tabs', async () => {
    const treeSpy = vi.spyOn(api, 'workspaceTree').mockResolvedValue({
      path: '',
      entries: [
        { name: 'a.go', path: 'a.go', isDir: false },
        { name: 'b.go', path: 'b.go', isDir: false },
      ],
    });
    const readSpy = vi.spyOn(api, 'readFile').mockImplementation(async (_ws, p) => ({
      path: p,
      content: `// ${p}`,
      size: 10,
    }));

    render(
      <RightPanel
        sessionId="s-1"
        workspaceId="ws-1"
        cwd="/tmp/repo"
        isGitRepo={true}
        activeTab="files"
        theme="dark"
        diffFiles={[]}
        jobs={[]}
        checksEnabled={true}
        checksBusy={false}
        selectedFile={null}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onRefreshDiff={vi.fn()}
        onInsertRef={vi.fn()}
        onKillJob={vi.fn()}
        onMessageJob={vi.fn()}
        onWorkflowAction={vi.fn()}
        onSendCommand={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // Open first file -> tab appears
    fireEvent.click(await screen.findByRole('button', { name: 'a.go' }));
    expect(await screen.findByRole('tab', { name: /a\.go/ })).toHaveAttribute('aria-selected', 'true');

    // Go back to tree and open second file -> both tabs stay open
    fireEvent.click(screen.getByRole('button', { name: 'Tree' }));
    fireEvent.click(await screen.findByRole('button', { name: 'b.go' }));
    expect(await screen.findByRole('tab', { name: /b\.go/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /a\.go/ })).toBeInTheDocument();

    // Close b.go -> falls back to a.go tab
    fireEvent.click(screen.getByRole('button', { name: 'Close b.go' }));
    expect(screen.queryByRole('tab', { name: /b\.go/ })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /a\.go/ })).toHaveAttribute('aria-selected', 'true');

    treeSpy.mockRestore();
    readSpy.mockRestore();
  });

  it('renders /swarm board with inline unit expand, filter pills, retry/stop actions, synthesis, and Plan As /swarm', () => {
    const onWorkflowAction = vi.fn();
    const onSendCommand = vi.fn();

    render(
      <RightPanel
        sessionId="s-1"
        workspaceId="ws-1"
        cwd="/tmp/repo"
        isGitRepo={true}
        activeTab="workflow"
        theme="dark"
        diffFiles={[]}
        jobs={[]}
        workflow={{
          activeMode: 'swarm',
          deepReasoning: false,
          plan: {
            active: true,
            executing: false,
            awaitApprove: true,
            title: 'Parallel audit',
            steps: [{ step: 1, text: 'Audit A', completed: false }],
          },
          swarm: {
            active: true,
            objective: 'Audit backend packages',
            maxConcurrent: 4,
            maxRetries: 1,
            synthesisPath: '/tmp/swarm/SWARM_SYNTHESIS.md',
            synthesisMarkdown: '## Summary\nAll findings merged.',
            units: [
              {
                id: 'U1',
                title: 'internal/jobs',
                typeName: 'research',
                workspace: 'inherit',
                status: 'done',
                workerId: 'w1',
                summary: 'Detailed findings for U1.',
              },
              {
                id: 'U2',
                title: 'internal/memory',
                typeName: 'implementer',
                workspace: 'worktree',
                worktreeBranch: 'swarm/u2-fix',
                status: 'failed',
                workerId: 'w2',
                retries: 1,
                error: 'HTTP 429 rate limit',
              },
            ],
          },
        }}
        checksEnabled={true}
        checksBusy={false}
        selectedFile={null}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onRefreshDiff={vi.fn()}
        onInsertRef={vi.fn()}
        onKillJob={vi.fn()}
        onMessageJob={vi.fn()}
        onWorkflowAction={onWorkflowAction}
        onSendCommand={onSendCommand}
        onToast={vi.fn()}
      />,
    );

    // Variant 2B selects Swarm sub-tab first (activeMode: 'swarm')
    expect(screen.getByText('Audit backend packages')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'As /swarm' })).not.toBeInTheDocument();

    // Swarm header actions
    fireEvent.click(screen.getByRole('button', { name: 'Retry Failed (1)' }));
    expect(onWorkflowAction).toHaveBeenCalledWith('swarm_retry_failed');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onWorkflowAction).toHaveBeenCalledWith('swarm_stop');

    // Synthesis toggle
    fireEvent.click(screen.getByRole('button', { name: /SWARM_SYNTHESIS\.md/ }));
    expect(screen.getByText(/All findings merged\./)).toBeInTheDocument();

    // Filter to Failed only -> hides U1, keeps U2
    fireEvent.click(screen.getByRole('button', { name: 'Failed (1)' }));
    expect(screen.queryByText('internal/jobs')).not.toBeInTheDocument();
    expect(screen.getByText('internal/memory')).toBeInTheDocument();

    // Expand U2 inline -> reveals worktree branch and single-unit Retry U2 button
    fireEvent.click(screen.getByRole('button', { name: /internal\/memory/ }));
    expect(screen.getByText('swarm/u2-fix')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry U2' }));
    expect(onWorkflowAction).toHaveBeenCalledWith('swarm_retry_failed', { unitId: 'U2' });

    // Interactive 3D mu-Bot card in Swarm stage -> clears filter and inspects U1
    fireEvent.click(screen.getByRole('button', { name: /Inspect swarm worker U1/ }));
    expect(screen.getByText('internal/jobs')).toBeInTheDocument();
    expect(screen.getAllByText('Detailed findings for U1.').length).toBeGreaterThanOrEqual(2);

    // Switch to Plan sub-tab -> As /swarm button
    fireEvent.click(screen.getByRole('button', { name: /Plan/ }));
    fireEvent.click(screen.getByRole('button', { name: 'As /swarm' }));
    expect(onWorkflowAction).toHaveBeenCalledWith('plan_execute_swarm');

    // Open + Start workflow launcher -> /swarm tile
    fireEvent.click(screen.getByRole('button', { name: 'Start workflow' }));
    fireEvent.click(screen.getByRole('button', { name: /\/swarm/ }));
    expect(onSendCommand).toHaveBeenCalledWith('/swarm ');
  });

  it('tucks inactive Plan and Swarm into History (N), supports Plan Steps/Document/Fullscreen, and dismiss/restore', () => {
    render(
      <RightPanel
        sessionId="s-hist"
        workspaceId="ws-1"
        cwd="/tmp/repo"
        isGitRepo={true}
        activeTab="workflow"
        theme="dark"
        diffFiles={[]}
        jobs={[]}
        workflow={{
          activeMode: '',
          deepReasoning: false,
          plan: {
            active: false,
            executing: false,
            awaitApprove: false,
            title: 'Long saved plan',
            markdown: '## Architecture\nDetailed specification document body.',
            steps: Array.from({ length: 7 }, (_, i) => ({
              step: i + 1,
              text: `Step item ${i + 1}`,
              completed: i < 2,
            })),
          },
          swarm: {
            active: false,
            objective: 'Finished audit',
            units: [
              { id: 'U1', title: 'pkg/a', typeName: 'research', status: 'done' },
            ],
          },
        }}
        checksEnabled={true}
        checksBusy={false}
        selectedFile={null}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onRefreshDiff={vi.fn()}
        onInsertRef={vi.fn()}
        onKillJob={vi.fn()}
        onMessageJob={vi.fn()}
        onWorkflowAction={vi.fn()}
        onSendCommand={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // Inactive workflows default into compact History (2) without dumping steps/markdown
    expect(screen.getByRole('button', { name: /History \(2\)/ })).toBeInTheDocument();
    expect(screen.getByText('Plan: Long saved plan')).toBeInTheDocument();
    expect(screen.getByText('Finished audit')).toBeInTheDocument();
    expect(screen.queryByText('1. Step item 1')).not.toBeInTheDocument();

    // Quick Read opens Fullscreen Plan Reader modal directly from History
    fireEvent.click(screen.getByRole('button', { name: 'Read' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Detailed specification document body.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Open Saved Plan inline -> shows first 5 steps, Show all 7 (+2), and Document toggle
    const openButtons = screen.getAllByRole('button', { name: 'Open' });
    fireEvent.click(openButtons[0]);
    expect(screen.getByText('1. Step item 1')).toBeInTheDocument();
    expect(screen.queryByText('7. Step item 7')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all 7 (+2)' }));
    expect(screen.getByText('7. Step item 7')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Document' }));
    expect(screen.getByText('Detailed specification document body.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Return to History, dismiss items, Clear history, and Restore
    fireEvent.click(screen.getByRole('button', { name: '← Back to History' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Plan: Long saved plan from history' }));
    expect(screen.getByRole('button', { name: /History \(1\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    expect(screen.getByRole('button', { name: /History \(0\)/ })).toBeInTheDocument();
    expect(screen.getByText('History cleared.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Restore (2)' }));
    expect(screen.getByRole('button', { name: /History \(2\)/ })).toBeInTheDocument();
    expect(screen.getByText('Plan: Long saved plan')).toBeInTheDocument();
  });

  it('requires confirmation before discarding changes, but Shift-click skips it', async () => {
    const discardSpy = vi.spyOn(api, 'gitDiscard').mockResolvedValue({ discarded: ['main.go'] });
    const onToast = vi.fn();

    render(
      <RightPanel
        sessionId="s-1"
        workspaceId="ws-1"
        cwd="/tmp/repo"
        isGitRepo={true}
        activeTab="diff"
        theme="dark"
        diffFiles={[
          {
            path: 'main.go',
            status: 'M',
            added: 1,
            removed: 1,
            staged: false,
            unstaged: true,
            patch: '@@ -1 +1 @@\n-oldLine()\n+newLine()\n',
          },
        ]}
        jobs={[]}
        checksEnabled={false}
        checksBusy={false}
        selectedFile={null}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onRefreshDiff={vi.fn()}
        onInsertRef={vi.fn()}
        onKillJob={vi.fn()}
        onMessageJob={vi.fn()}
        onWorkflowAction={vi.fn()}
        onSendCommand={vi.fn()}
        onToast={onToast}
      />,
    );

    // Plain click only arms the confirmation and does not discard yet
    fireEvent.click(await screen.findByRole('button', { name: /Discard/ }));
    expect(screen.getByRole('button', { name: 'Confirm discard?' })).toBeInTheDocument();
    expect(discardSpy).not.toHaveBeenCalled();

    // Shift-click runs the discard immediately
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: /Discard/ }), { shiftKey: true });
    await waitFor(() => {
      expect(discardSpy).toHaveBeenCalledWith('ws-1', ['main.go'], undefined);
    });
    expect(screen.queryByRole('button', { name: 'Confirm discard?' })).not.toBeInTheDocument();
    expect(onToast).toHaveBeenCalledWith('Discarded main.go');

    discardSpy.mockRestore();
  });

  it('renders Teamwork board with 3D mu-Bot stage, Nudge action, expandable tasks, and Shared Agent Board', () => {
    const onWorkflowAction = vi.fn();

    render(
      <RightPanel
        sessionId="s-2"
        workspaceId="ws-1"
        cwd="/tmp/repo"
        isGitRepo={true}
        activeTab="workflow"
        theme="dark"
        diffFiles={[]}
        jobs={[
          {
            id: 'orch-1',
            kind: 'subagent',
            role: 'Team Orchestrator',
            agentType: 'orchestrator',
            command: '',
            cwd: '/tmp/repo',
            pid: 0,
            startedAt: '2026-12-16T07:00:00Z',
            backgroundedAt: '2026-12-16T07:00:00Z',
            status: 'running',
            stateDetail: 'Coordinating Wave 1',
          },
        ]}
        workflow={{
          activeMode: 'teamwork',
          deepReasoning: false,
          teamwork: {
            active: true,
            originalObjective: 'Build unified board end-to-end',
            objective: 'Build unified board end-to-end',
            orchestratorId: 'orch-1',
            tasks: [
              {
                id: 'T1',
                title: 'Backend board tools',
                status: 'done',
                role: 'implementer',
                assignee: 'sub1',
                notes: 'Merged cleanly',
              },
              {
                id: 'T2',
                title: 'Desktop 3D bot UI',
                status: 'in_progress',
                role: 'implementer',
                assignee: 'sub2',
              },
            ],
            boardNotes: [
              {
                id: 'N1',
                kind: 'interface',
                topic: 'BoardNote Schema',
                body: 'Includes kind, topic, body, author, createdAt.',
                author: 'sub1',
                createdAt: '2026-12-16T07:01:00Z',
              },
            ],
          },
        }}
        checksEnabled={false}
        checksBusy={false}
        selectedFile={null}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        onRefreshDiff={vi.fn()}
        onInsertRef={vi.fn()}
        onKillJob={vi.fn()}
        onMessageJob={vi.fn()}
        onWorkflowAction={onWorkflowAction}
        onSendCommand={vi.fn()}
        onToast={vi.fn()}
      />,
    );

    // 3D mu-Bot stage + Nudge button
    expect(screen.getByLabelText('Active teamwork agents')).toBeInTheDocument();
    expect(screen.getByText('Team Orchestrator')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Nudge' }));
    expect(onWorkflowAction).toHaveBeenCalledWith('teamwork_nudge');

    // Expand T1 to reveal notes
    fireEvent.click(screen.getByRole('button', { name: /Backend board tools/ }));
    expect(screen.getByText('Merged cleanly')).toBeInTheDocument();

    // Shared Agent Board is visible simultaneously and posts user notes
    expect(screen.getByText('Shared Agent Board')).toBeInTheDocument();
    expect(screen.getByText('BoardNote Schema')).toBeInTheDocument();
    const input = screen.getByPlaceholderText('Post direction or note to agents…');
    fireEvent.change(input, { target: { value: 'Prioritize tests first' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    expect(onWorkflowAction).toHaveBeenCalledWith('board_post', {
      kind: 'user',
      topic: 'Direction',
      body: 'Prioritize tests first',
    });
  });
});



describe('RightPanel worktree guards, checkedOutWorktree, and merge popover', () => {
  const baseRightProps = {
    sessionId: 's-wt',
    workspaceId: 'ws-1',
    cwd: '/tmp/wt-auth',
    worktreePath: '/tmp/wt-auth',
    branch: 'feat/auth',
    isGitRepo: true,
    activeTab: 'diff' as const,
    theme: 'dark' as const,
    diffFiles: [],
    jobs: [],
    checksEnabled: false,
    checksBusy: false,
    selectedFile: null,
    onSelectTab: vi.fn(),
    onClose: vi.fn(),
    onRefreshDiff: vi.fn(),
    onInsertRef: vi.fn(),
    onKillJob: vi.fn(),
    onMessageJob: vi.fn(),
    onWorkflowAction: vi.fn(),
    onSendCommand: vi.fn(),
    onToast: vi.fn(),
  };

  it('disables branch switcher when sessionRunning or cwdMissing is true', () => {
    const { rerender } = render(<RightPanel {...baseRightProps} sessionRunning={true} />);
    expect(screen.getByRole('button', { name: 'feat/auth' })).toBeDisabled();

    rerender(<RightPanel {...baseRightProps} sessionRunning={false} cwdMissing={true} />);
    expect(screen.getByRole('button', { name: 'feat/auth' })).toBeDisabled();
  });

  it('disables branches checked out in another worktree and calls onWorktreesChanged after checkout', async () => {
    const brSpy = vi.spyOn(api, 'gitBranches').mockResolvedValue({
      current: 'feat/auth',
      branches: [
        { name: 'feat/auth', current: true },
        { name: 'main', current: false, checkedOutWorktree: '/tmp/repo' },
        { name: 'feat/free', current: false },
      ],
    });
    const coSpy = vi.spyOn(api, 'gitCheckout').mockResolvedValue({ branch: 'feat/free' });
    const onWorktreesChanged = vi.fn();

    render(
      <RightPanel
        {...baseRightProps}
        onWorktreesChanged={onWorktreesChanged}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'feat/auth' }));

    const inWtBtn = await screen.findByRole('button', { name: /main/ });
    expect(inWtBtn).toBeDisabled();
    expect(inWtBtn).toHaveAttribute('title', 'Checked out in /tmp/repo');
    expect(screen.getByText('in worktree')).toBeInTheDocument();

    const freeBtn = screen.getByRole('button', { name: 'feat/free' });
    expect(freeBtn).not.toBeDisabled();
    fireEvent.click(freeBtn);

    await waitFor(() => {
      expect(coSpy).toHaveBeenCalledWith('ws-1', 'feat/free', false, '/tmp/wt-auth');
      expect(onWorktreesChanged).toHaveBeenCalledTimes(1);
    });

    brSpy.mockRestore();
    coSpy.mockRestore();
  });

  it('supports Merge (keep), Merge & delete with local branch checkbox, Shift-click, and inline 409 worktree_dirty retry', async () => {
    const onMergeWorktree = vi.fn().mockResolvedValue(undefined);

    render(
      <RightPanel
        {...baseRightProps}
        onMergeWorktree={onMergeWorktree}
      />,
    );

    // 1. Merge (keep worktree)
    fireEvent.click(screen.getByRole('button', { name: 'Merge worktree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Merge (keep worktree)' }));
    await waitFor(() => {
      expect(onMergeWorktree).toHaveBeenCalledWith('ws-1', '/tmp/wt-auth', {
        deleteWorktree: false,
      });
    });

    // 2. Shift-click Merge & delete with Delete local branch checked
    fireEvent.click(screen.getByRole('button', { name: 'Merge worktree' }));
    fireEvent.click(screen.getByLabelText('Delete local branch'));
    fireEvent.click(screen.getByRole('button', { name: 'Merge & delete worktree' }), {
      shiftKey: true,
    });
    await waitFor(() => {
      expect(onMergeWorktree).toHaveBeenCalledWith('ws-1', '/tmp/wt-auth', {
        deleteWorktree: true,
        deleteBranch: true,
        forceDelete: true,
      });
    });

    // 3. 409 worktree_dirty -> inline dirty warning -> Force merge & delete retry
    onMergeWorktree.mockReset();
    onMergeWorktree
      .mockRejectedValueOnce(
        new ApiError(409, 'worktree has uncommitted changes', {
          code: 'worktree_dirty',
          dirtyCount: 3,
        }),
      )
      .mockResolvedValueOnce(undefined);

    fireEvent.click(screen.getByRole('button', { name: 'Merge worktree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Merge & delete worktree' }));

    expect(
      await screen.findByText('3 uncommitted changes — Force merge & delete?'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Force merge & delete' }));
    await waitFor(() => {
      expect(onMergeWorktree).toHaveBeenNthCalledWith(2, 'ws-1', '/tmp/wt-auth', {
        deleteWorktree: true,
        deleteBranch: true,
        forceDelete: true,
      });
    });
    expect(
      screen.queryByText('3 uncommitted changes — Force merge & delete?'),
    ).not.toBeInTheDocument();
  });
});

describe('RightPanel overlay mode and capture-phase Escape', () => {
  const overlayBaseProps = {
    sessionId: 's-overlay',
    workspaceId: 'ws-1',
    cwd: '/tmp/wt-auth',
    worktreePath: '/tmp/wt-auth',
    branch: 'feat/auth',
    isGitRepo: true,
    activeTab: 'diff' as const,
    theme: 'dark' as const,
    diffFiles: [],
    jobs: [],
    checksEnabled: false,
    checksBusy: false,
    selectedFile: null,
    onSelectTab: vi.fn(),
    onClose: vi.fn(),
    onRefreshDiff: vi.fn(),
    onInsertRef: vi.fn(),
    onKillJob: vi.fn(),
    onMessageJob: vi.fn(),
    onWorkflowAction: vi.fn(),
    onSendCommand: vi.fn(),
    onToast: vi.fn(),
  };

  it('applies data-overlay="true", omits inline width, and omits resize handle when overlay={true}', () => {
    const { container, rerender } = render(<RightPanel {...overlayBaseProps} width={520} />);
    const aside = container.querySelector('aside')!;

    // Default (overlay omitted / false): docked width and resize handle present
    expect(aside).not.toHaveAttribute('data-overlay');
    expect(aside.style.width).toBe('520px');
    expect(screen.getByTitle('Resize panel (double-click to reset)')).toBeInTheDocument();

    rerender(<RightPanel {...overlayBaseProps} overlay={false} />);
    expect(aside).not.toHaveAttribute('data-overlay');
    expect(aside.style.width).toBe('440px');
    expect(screen.getByTitle('Resize panel (double-click to reset)')).toBeInTheDocument();

    rerender(<RightPanel {...overlayBaseProps} width={520} overlay={true} />);
    expect(aside).toHaveAttribute('data-overlay', 'true');
    expect(aside.style.width).toBe('');
    expect(screen.queryByTitle('Resize panel (double-click to reset)')).not.toBeInTheDocument();
  });

  it('closes branch and merge popovers on Escape in capture phase without propagating to bubble window listener', async () => {
    const brSpy = vi.spyOn(api, 'gitBranches').mockResolvedValue({
      current: 'feat/auth',
      branches: [{ name: 'feat/auth', current: true }],
    });
    const bubbleKeySpy = vi.fn();
    window.addEventListener('keydown', bubbleKeySpy);

    try {
      render(<RightPanel {...overlayBaseProps} onMergeWorktree={vi.fn()} />);

      // Open branch switcher popover -> Escape closes it in capture phase
      fireEvent.click(screen.getByRole('button', { name: 'feat/auth' }));
      expect(await screen.findByPlaceholderText('New branch…')).toBeInTheDocument();

      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByPlaceholderText('New branch…')).not.toBeInTheDocument();
      expect(bubbleKeySpy).not.toHaveBeenCalled();

      // Open merge worktree popover -> Escape closes it in capture phase
      fireEvent.click(screen.getByRole('button', { name: 'Merge worktree' }));
      expect(screen.getByRole('dialog', { name: 'Merge worktree options' })).toBeInTheDocument();

      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: 'Merge worktree options' })).not.toBeInTheDocument();
      expect(bubbleKeySpy).not.toHaveBeenCalled();

      // With no popover open, Escape reaches the bubble-phase window listener
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(bubbleKeySpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', bubbleKeySpy);
      brSpy.mockRestore();
    }
  });

  it('closes fullscreen Plan Reader modal on Escape in capture phase without propagating to bubble window listener', () => {
    const bubbleKeySpy = vi.fn();
    window.addEventListener('keydown', bubbleKeySpy);

    try {
      render(
        <RightPanel
          {...overlayBaseProps}
          activeTab="workflow"
          workflow={{
            activeMode: '',
            deepReasoning: false,
            plan: {
              active: false,
              executing: false,
              awaitApprove: false,
              title: 'Overlay Plan',
              markdown: '## Plan Body\nDetails for fullscreen reader.',
              steps: [{ step: 1, text: 'Step one', completed: false }],
            },
          }}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Read' }));
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(bubbleKeySpy).not.toHaveBeenCalled();

      // Subsequent Escape propagates once modal is closed
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(bubbleKeySpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', bubbleKeySpy);
    }
  });
});
