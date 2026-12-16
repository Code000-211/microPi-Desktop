import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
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

    // Plan -> As /swarm button
    fireEvent.click(screen.getByRole('button', { name: 'As /swarm' }));
    expect(onWorkflowAction).toHaveBeenCalledWith('plan_execute_swarm');

    // Swarm header actions
    expect(screen.getByText('Audit backend packages')).toBeInTheDocument();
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

    // Quick-start /swarm chip
    fireEvent.click(screen.getByRole('button', { name: '/swarm' }));
    expect(onSendCommand).toHaveBeenCalledWith('/swarm ');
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


