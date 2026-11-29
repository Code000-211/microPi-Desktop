import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { renderMarkdown } from '../lib/markdown';
import type {
  AgentMessage,
  ContentBlock,
  DiffFile,
  ModelSummary,
  RightTab,
  SessionDetail,
  SlashCommandInfo,
  UIResponse,
  WorkflowSnapshot,
} from '../lib/types';
import { ExtensionUIDock } from './ExtensionUIDock';
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  PlusIcon,
  SearchIcon,
  StopIcon,
  TerminalIcon,
} from './Icons';
import { ModelPicker } from './ModelPicker';
import styles from './Chat.module.css';

export interface ActiveToolState {
  toolCallId: string;
  toolName: string;
  toolLabel?: string;
  argsText?: string;
  partialText?: string;
}

export interface ExternalDraftUpdate {
  seq: number;
  mode: 'set' | 'paste';
  text: string;
}

interface ChatViewProps {
  session: SessionDetail;
  workspaceName: string;
  branch: string;
  diffFiles: DiffFile[];
  models: ModelSummary[];
  modelsLoading: boolean;
  commands: SlashCommandInfo[];
  streamingText: string;
  streamingThinking: string;
  thinkingActive: boolean;
  turnThinkingSec: Record<number, number>;
  activeTools: ActiveToolState[];
  composerRefs: string[];
  externalDraft: ExternalDraftUpdate | null;
  composerFocusSeq?: number;
  collapseThinkingDefault: boolean;
  onSyncDraft: (text: string) => void;
  onRemoveRef: (ref: string) => void;
  onSend: (text: string) => void;
  onSteer: (text: string) => void;
  onAbort: () => void;
  onTakeover: () => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onReloadModels: () => void;
  onManageProviders: () => void;
  onOpenRight: (tab: RightTab, filePath?: string) => void;
  onOpenHostModal: () => void;
  onUIResponse: (resp: UIResponse) => void;
  onWorkflowAction: (action: string, payload?: Record<string, unknown>) => void;
}

interface ProcessStep {
  id: string;
  toolName?: string;
  label: string;
  detail?: string;
  running?: boolean;
  isError?: boolean;
  fileHint?: string;
}

interface DisplayTurn {
  id: string;
  index: number;
  userText: string;
  thinkingBlocks: string[];
  thinkingLive?: boolean;
  steps: ProcessStep[];
  assistantMarkdown: string;
  running?: boolean;
}

function normalizeMessage(m: AgentMessage): {
  role: string;
  content: string | ContentBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
} {
  if (m.User) return { role: 'user', content: m.User.content };
  if (m.Assistant) return { role: 'assistant', content: m.Assistant.content };
  if (m.ToolResult) {
    return {
      role: 'toolResult',
      content: m.ToolResult.content,
      toolCallId: m.ToolResult.toolCallId,
      toolName: m.ToolResult.toolName,
      isError: m.ToolResult.isError,
    };
  }
  return {
    role: m.role ?? '',
    content: m.content ?? '',
    toolCallId: m.toolCallId,
    toolName: m.toolName,
    isError: m.isError,
  };
}

function extractPlainText(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function summarizeToolArgs(name: string, args?: Record<string, unknown>): { label: string; fileHint?: string } {
  const pathArg =
    typeof args?.path === 'string'
      ? args.path
      : typeof args?.file === 'string'
        ? args.file
        : undefined;
  const cmdArg = typeof args?.command === 'string' ? args.command : undefined;
  const queryArg =
    typeof args?.query === 'string'
      ? args.query
      : typeof args?.pattern === 'string'
        ? args.pattern
        : undefined;

  if (pathArg) {
    if (name === 'edit' || name === 'write') {
      return { label: `Bearbeitet ${pathArg}`, fileHint: pathArg };
    }
    return { label: `${name} · ${pathArg}`, fileHint: pathArg };
  }
  if (cmdArg) {
    const short = cmdArg.length > 68 ? cmdArg.slice(0, 68) + '…' : cmdArg;
    return { label: `${name} · ${short}` };
  }
  if (queryArg) {
    return { label: `${name} · ${queryArg}` };
  }
  return { label: name };
}

function buildSettledTurns(messages: AgentMessage[]): DisplayTurn[] {
  const resultMap = new Map<string, { text: string; isError: boolean }>();
  for (const raw of messages) {
    const m = normalizeMessage(raw);
    if (m.role === 'toolResult' && m.toolCallId) {
      resultMap.set(m.toolCallId, {
        text: extractPlainText(m.content),
        isError: Boolean(m.isError),
      });
    }
  }

  const turns: DisplayTurn[] = [];
  let cur: DisplayTurn | null = null;

  for (let i = 0; i < messages.length; i++) {
    const m = normalizeMessage(messages[i]);
    if (m.role === 'user') {
      const idx = turns.length;
      cur = {
        id: `turn-${idx}`,
        index: idx,
        userText: extractPlainText(m.content),
        thinkingBlocks: [],
        steps: [],
        assistantMarkdown: '',
      };
      turns.push(cur);
      continue;
    }
    if (m.role === 'assistant') {
      if (!cur) {
        const idx = turns.length;
        cur = {
          id: `turn-${idx}`,
          index: idx,
          userText: '',
          thinkingBlocks: [],
          steps: [],
          assistantMarkdown: '',
        };
        turns.push(cur);
      }
      if (typeof m.content === 'string') {
        cur.assistantMarkdown = [cur.assistantMarkdown, m.content].filter(Boolean).join('\n\n');
      } else if (Array.isArray(m.content)) {
        for (let bi = 0; bi < m.content.length; bi++) {
          const b = m.content[bi];
          if (b.type === 'thinking' && b.thinking) {
            const trimmed = b.thinking.trim();
            if (trimmed) cur.thinkingBlocks.push(trimmed);
          } else if (b.type === 'toolCall' && b.name) {
            const { label, fileHint } = summarizeToolArgs(b.name, b.arguments);
            const res = b.id ? resultMap.get(b.id) : undefined;
            const argStr = b.arguments ? JSON.stringify(b.arguments, null, 2) : '';
            const detail = [argStr, res?.text].filter(Boolean).join('\n\n---\n\n');
            cur.steps.push({
              id: b.id ?? `tool-${i}-${bi}`,
              toolName: b.name,
              label,
              detail,
              isError: res?.isError,
              fileHint,
            });
          } else if (b.type === 'text' && b.text) {
            cur.assistantMarkdown = [cur.assistantMarkdown, b.text].filter(Boolean).join('\n\n');
          }
        }
      }
    }
  }

  return turns;
}

function attachLiveOverlay(
  settled: DisplayTurn[],
  streamingText: string,
  streamingThinking: string,
  thinkingActive: boolean,
  activeTools: ActiveToolState[],
  running: boolean,
): DisplayTurn[] {
  if (!running && !streamingText && !streamingThinking && !thinkingActive && activeTools.length === 0) {
    return settled;
  }
  const extraSteps: ProcessStep[] = [];
  for (const t of activeTools) {
    extraSteps.push({
      id: `live-${t.toolCallId}`,
      toolName: t.toolName,
      label: t.toolLabel || `${t.toolName} läuft…`,
      detail: [t.argsText, t.partialText].filter(Boolean).join('\n\n'),
      running: true,
    });
  }
  const liveThinking = streamingThinking.trim();
  if (settled.length === 0) {
    return [
      {
        id: 'turn-0',
        index: 0,
        userText: '',
        thinkingBlocks: liveThinking ? [liveThinking] : [],
        thinkingLive: thinkingActive,
        steps: extraSteps,
        assistantMarkdown: streamingText,
        running: true,
      },
    ];
  }
  // Keep references of turns 0..N-2 unchanged so React.memo skips them completely during streaming.
  const last = settled[settled.length - 1];
  const mergedLast: DisplayTurn = {
    ...last,
    running: true,
    thinkingLive: thinkingActive,
    thinkingBlocks: liveThinking ? [...last.thinkingBlocks, liveThinking] : last.thinkingBlocks,
    steps: extraSteps.length > 0 ? [...last.steps, ...extraSteps] : last.steps,
    assistantMarkdown: streamingText
      ? [last.assistantMarkdown, streamingText].filter(Boolean).join('\n\n')
      : last.assistantMarkdown,
  };
  return [...settled.slice(0, -1), mergedLast];
}

function iconForStep(step: ProcessStep): React.ReactNode {
  const n = (step.toolName ?? '').toLowerCase();
  if (n === 'edit' || n === 'write') return <EditIcon />;
  if (n === 'bash' || n === 'wait') return <TerminalIcon />;
  if (n.includes('search') || n === 'grep' || n === 'find' || n === 'read') return <SearchIcon />;
  if (!step.running && !step.isError) {
    return <CheckIcon />;
  }
  return <SearchIcon />;
}

interface TurnItemProps {
  turn: DisplayTurn;
  collapseThinkingDefault: boolean;
  thinkingDurationSec?: number;
  workingMessage?: string | null;
  setRef: (id: string, el: HTMLDivElement | null) => void;
  onOpenFile: (filePath: string) => void;
  onMarkdownClick: (e: React.MouseEvent<HTMLDivElement>) => void;
}

const TurnItem: React.FC<TurnItemProps> = memo(({
  turn,
  collapseThinkingDefault,
  thinkingDurationSec,
  workingMessage,
  setRef,
  onOpenFile,
  onMarkdownClick,
}) => {
  const [thinkingOverride, setThinkingOverride] = useState<boolean | undefined>(undefined);
  const [stepsOverride, setStepsOverride] = useState<boolean | undefined>(undefined);
  const [openStepDetail, setOpenStepDetail] = useState<Record<string, boolean>>({});
  const thinkingBodyRef = useRef<HTMLDivElement | null>(null);
  const thinkingPinnedRef = useRef(true);

  const hasThinking = turn.thinkingBlocks.length > 0 || Boolean(turn.thinkingLive);
  // Streams open while thinking is active (unless hideThinkingBlock is enabled); auto-collapses to 1 line when answer/tools start.
  const thinkingOpen =
    thinkingOverride !== undefined
      ? thinkingOverride
      : Boolean(turn.thinkingLive) && !collapseThinkingDefault;

  const stepsExpanded =
    stepsOverride !== undefined ? stepsOverride : Boolean(turn.running);

  useEffect(() => {
    if (!turn.thinkingLive || !thinkingOpen || !thinkingPinnedRef.current) return;
    const el = thinkingBodyRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [turn.thinkingLive, turn.thinkingBlocks, thinkingOpen]);

  const renderedHtml = useMemo(
    () => (turn.assistantMarkdown ? renderMarkdown(turn.assistantMarkdown) : ''),
    [turn.assistantMarkdown],
  );

  const thinkingLabel = turn.thinkingLive
    ? 'Denkt nach…'
    : thinkingDurationSec && thinkingDurationSec > 0
      ? `Gedacht · ${thinkingDurationSec} s`
      : turn.thinkingBlocks.length > 1
        ? 'Überlegungen'
        : 'Überlegung';

  return (
    <div
      ref={(el) => setRef(turn.id, el)}
      style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
    >
      {turn.userText && (
        <div className={styles.userRow}>
          <div className={styles.userBubble}>{turn.userText}</div>
        </div>
      )}

      {(hasThinking || turn.steps.length > 0 || renderedHtml || turn.running) && (
        <div className={styles.assistantBlock}>
          {hasThinking && (
            <div className={styles.thinkingWrap}>
              <button
                type="button"
                className={styles.thinkingToggle}
                onClick={() => setThinkingOverride(!thinkingOpen)}
              >
                <span className={styles.leadBox}>
                  <ChevronRightIcon
                    style={{
                      transform: thinkingOpen ? 'rotate(90deg)' : undefined,
                    }}
                  />
                </span>
                <span className={turn.thinkingLive ? 'shimmer' : undefined}>
                  {thinkingLabel}
                </span>
              </button>

              {thinkingOpen && turn.thinkingBlocks.length > 0 && (
                <div
                  ref={thinkingBodyRef}
                  onScroll={() => {
                    const el = thinkingBodyRef.current;
                    if (!el) return;
                    thinkingPinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                  }}
                  className={
                    turn.thinkingLive
                      ? `${styles.thinkingBody} ${styles.thinkingBodyLive} dsh-scroll`
                      : styles.thinkingBody
                  }
                >
                  {turn.thinkingBlocks.map((block, idx) => (
                    <React.Fragment key={idx}>
                      {idx > 0 && <hr className={styles.thinkingSep} />}
                      {block}
                    </React.Fragment>
                  ))}
                </div>
              )}
            </div>
          )}

          {turn.steps.length > 0 && (
            <div className={styles.procWrap}>
              <button
                type="button"
                className={`${styles.procRow} ${styles.procSummary}`}
                onClick={() => setStepsOverride(!stepsExpanded)}
              >
                <span className={styles.leadBox}>
                  <ChevronRightIcon
                    style={{
                      transform: stepsExpanded ? 'rotate(90deg)' : undefined,
                    }}
                  />
                </span>
                <span className={turn.running && !turn.thinkingLive ? 'shimmer' : undefined}>
                  {turn.steps.length === 1 ? '1 Schritt' : `${turn.steps.length} Schritte`}
                  {turn.running && workingMessage ? ` · ${workingMessage}` : ''}
                </span>
              </button>

              {stepsExpanded && (
                <div className={styles.procList}>
                  {turn.steps.map((step) => {
                    const showDetail = Boolean(openStepDetail[step.id]);
                    return (
                      <div key={step.id}>
                        <button
                          type="button"
                          className={styles.procRow}
                          onClick={() => {
                            if (step.fileHint) {
                              onOpenFile(step.fileHint);
                            }
                            if (step.detail) {
                              setOpenStepDetail((prev) => ({
                                ...prev,
                                [step.id]: !prev[step.id],
                              }));
                            }
                          }}
                        >
                          <span className={styles.leadBox}>
                            <span
                              className={styles.leadIco}
                              style={{
                                color: step.isError
                                  ? 'var(--red)'
                                  : !step.running
                                    ? 'var(--ink-tertiary)'
                                    : undefined,
                              }}
                            >
                              {iconForStep(step)}
                            </span>
                            <span className={styles.leadChev}>
                              <ChevronRightIcon />
                            </span>
                          </span>
                          <span
                            className={`${styles.procText} ${step.running ? 'shimmer' : ''}`}
                          >
                            {step.label}
                          </span>
                        </button>
                        {showDetail && step.detail && (
                          <pre className={`${styles.procDetail} dsh-scroll`}>
                            {step.detail}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {turn.running && !hasThinking && turn.steps.length === 0 && !renderedHtml && (
            <div className={styles.procRow}>
              <span className="shimmer">{workingMessage || 'µPi arbeitet…'}</span>
            </div>
          )}

          {renderedHtml && (
            <div
              className={styles.markdown}
              onClick={onMarkdownClick}
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          )}
        </div>
      )}
    </div>
  );
});

const DEFAULT_SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: 'grill-me', description: 'Strukturiertes Design-Interview per ask_question', source: 'extension' },
  { name: 'plan', description: 'Read-Only Planungsmodus mit Plan-Artifact & Approval Gate', source: 'extension' },
  { name: 'goal', description: 'Autonome Ziel-Schleife mit Verifikation & Guardrails', source: 'extension' },
  { name: 'deep', description: 'Deep Reasoning (Max Thinking + Parallel-Analyse + Critic)', source: 'extension' },
  { name: 'teamwork', description: '3-Tier Multi-Agent Team (Sentinel -> Orchestrator -> Worker)', source: 'extension' },
];

interface ChatComposerProps {
  sessionId: string;
  readOnly: boolean;
  running: boolean;
  branch: string;
  thinkingLevel?: string;
  availableThinkingLevels?: string[];
  model?: { provider: string; id: string; name?: string };
  models: ModelSummary[];
  modelsLoading: boolean;
  commands: SlashCommandInfo[];
  workflow?: WorkflowSnapshot;
  composerRefs: string[];
  externalDraft: ExternalDraftUpdate | null;
  focusSeq?: number;
  onSyncDraft: (text: string) => void;
  onRemoveRef: (ref: string) => void;
  onSend: (text: string) => void;
  onSteer: (text: string) => void;
  onAbort: () => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onReloadModels: () => void;
  onManageProviders: () => void;
  onOpenHostModal: () => void;
  onWorkflowAction: (action: string, payload?: Record<string, unknown>) => void;
}

const ChatComposer: React.FC<ChatComposerProps> = memo(({
  sessionId,
  readOnly,
  running,
  branch,
  thinkingLevel,
  availableThinkingLevels,
  model,
  models,
  modelsLoading,
  commands,
  workflow,
  composerRefs,
  externalDraft,
  focusSeq,
  onSyncDraft,
  onRemoveRef,
  onSend,
  onSteer,
  onAbort,
  onSelectModel,
  onSelectThinking,
  onReloadModels,
  onManageProviders,
  onOpenHostModal,
  onWorkflowAction,
}) => {
  const [draft, setDraft] = useState('');
  const [slashForceOpen, setSlashForceOpen] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const syncTimerRef = useRef<number>(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setDraft('');
    setSlashForceOpen(false);
    setSlashIdx(0);
  }, [sessionId]);

  useEffect(() => {
    if (!focusSeq || readOnly) return;
    const raf = requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [focusSeq, readOnly, sessionId]);

  useEffect(() => {
    if (!externalDraft) return;
    if (externalDraft.mode === 'set') {
      setDraft(externalDraft.text);
    } else if (externalDraft.mode === 'paste') {
      setDraft((prev) => prev + externalDraft.text);
    }
  }, [externalDraft]);

  useEffect(() => {
    return () => window.clearTimeout(syncTimerRef.current);
  }, []);

  const handleDraftChange = (next: string) => {
    setDraft(next);
    setSlashIdx(0);
    if (!next.startsWith('/')) {
      setSlashForceOpen(false);
    }
    window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => onSyncDraft(next), 150);
  };

  const allCommands = useMemo(() => {
    const byName = new Map<string, SlashCommandInfo>();
    for (const c of DEFAULT_SLASH_COMMANDS) byName.set(c.name, c);
    for (const c of commands) byName.set(c.name, c);
    return Array.from(byName.values());
  }, [commands]);

  const slashQuery = useMemo(() => {
    if (draft.startsWith('/') && !draft.includes('\n')) {
      const spaceIdx = draft.indexOf(' ');
      if (spaceIdx === -1) {
        return draft.slice(1).toLowerCase();
      }
      return null;
    }
    return slashForceOpen ? '' : null;
  }, [draft, slashForceOpen]);

  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    const q = slashQuery.trim();
    const list = q
      ? allCommands.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            (c.description ?? '').toLowerCase().includes(q),
        )
      : allCommands;
    return list.slice(0, 20);
  }, [allCommands, slashQuery]);

  const slashOpen = !readOnly && slashQuery !== null && slashMatches.length > 0;
  const thinkingLevels = availableThinkingLevels?.length
    ? availableThinkingLevels
    : ['off', 'minimal', 'low', 'medium', 'high'];

  const cycleThinking = () => {
    const cur = thinkingLevel ?? 'medium';
    const idx = thinkingLevels.indexOf(cur);
    const next = thinkingLevels[(idx + 1) % thinkingLevels.length];
    onSelectThinking(next);
  };

  const applySlashCommand = (cmd: SlashCommandInfo) => {
    const next = `/${cmd.name} `;
    setDraft(next);
    setSlashForceOpen(false);
    setSlashIdx(0);
    onSyncDraft(next);
  };

  const handleSubmit = () => {
    const refPrefix = composerRefs.length > 0 ? composerRefs.map((r) => `@${r}`).join(' ') + '\n' : '';
    const full = (refPrefix + draft).trim();
    if (!full || readOnly) return;
    window.clearTimeout(syncTimerRef.current);
    setDraft('');
    setSlashForceOpen(false);
    onSyncDraft('');
    if (running) {
      onSteer(full);
    } else {
      onSend(full);
    }
  };

  return (
    <div className={styles.composerCard}>
      {slashOpen && (
        <div className={`${styles.slashPopover} dsh-scroll`}>
          {slashMatches.map((cmd, idx) => (
            <button
              key={cmd.name}
              type="button"
              className={styles.slashItem}
              data-active={String(idx === slashIdx)}
              onMouseEnter={() => setSlashIdx(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                applySlashCommand(cmd);
              }}
            >
              <span className="mono" style={{ fontWeight: 500, color: 'var(--accent)', flex: 'none' }}>
                /{cmd.name}
              </span>
              <span
                style={{
                  fontSize: 11.5,
                  color: 'var(--ink-tertiary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  flex: 1,
                }}
              >
                {cmd.description || cmd.source}
              </span>
            </button>
          ))}
        </div>
      )}

      {composerRefs.length > 0 && (
        <div className={styles.refChips}>
          {composerRefs.map((ref) => (
            <span key={ref} className={styles.refChip}>
              <span>{ref}</span>
              <button
                type="button"
                className={styles.refChipClose}
                onClick={() => onRemoveRef(ref)}
                title="Referenz entfernen"
              >
                <CloseIcon size={10} />
              </button>
            </span>
          ))}
        </div>
      )}

      <textarea
        ref={textareaRef}
        className={styles.textarea}
        rows={2}
        value={draft}
        disabled={readOnly}
        placeholder={
          readOnly
            ? 'Session im upi-CLI aktiv — oben auf „Übernehmen“ klicken…'
            : running
              ? 'Steer-Nachricht während des Laufs senden (Enter)…'
              : 'Aufgabe schreiben oder / für Befehle (/grill-me, /plan, /goal, /deep, /teamwork)…'
        }
        onChange={(e) => handleDraftChange(e.target.value)}
        onKeyDown={(e) => {
          if (slashOpen) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSlashIdx((i) => (i + 1) % slashMatches.length);
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
              return;
            }
            if (e.key === 'Tab') {
              e.preventDefault();
              applySlashCommand(slashMatches[slashIdx] ?? slashMatches[0]);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setSlashForceOpen(false);
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              const exact = slashMatches.find((c) => `/${c.name}` === draft.trim());
              if (!exact) {
                e.preventDefault();
                applySlashCommand(slashMatches[slashIdx] ?? slashMatches[0]);
                return;
              }
            }
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleSubmit();
          }
        }}
      />

      <div className={styles.composerBar}>
        <div className={styles.barGroup}>
          <button
            type="button"
            className="dsh-icon-btn"
            style={{
              borderRadius: '50%',
              background: 'var(--bg-selector)',
              color: 'var(--ink-primary)',
            }}
            title="Host & Worktree"
            onClick={onOpenHostModal}
          >
            <PlusIcon size={14} />
          </button>
          <button
            type="button"
            className="dsh-chip mono"
            disabled={readOnly}
            data-on={String(slashOpen)}
            title="Slash-Befehle (/grill-me, /plan, /goal, /deep, /teamwork)"
            onClick={() => setSlashForceOpen((v) => !v)}
          >
            /
          </button>
          {branch && (
            <button
              type="button"
              className="dsh-chip"
              data-on={String(branch.startsWith('wt/'))}
              title={branch}
              onClick={onOpenHostModal}
            >
              <span className={styles.branchChipText}>
                {branch.startsWith('wt/') ? 'Worktree' : branch}
              </span>
            </button>
          )}
          <button
            type="button"
            className="dsh-chip"
            disabled={readOnly}
            onClick={cycleThinking}
            title="Thinking-Tiefe wechseln"
          >
            <span>Thinking: {thinkingLevel ?? 'medium'}</span>
          </button>
          <button
            type="button"
            className="dsh-chip"
            disabled={readOnly}
            data-on={String(Boolean(workflow?.deepReasoning))}
            onClick={() => onWorkflowAction('deep_toggle')}
            title="Deep Reasoning umschalten (Max Thinking + Parallel-Analyse + Critic)"
          >
            <span>Deep{workflow?.deepPhase ? `: ${workflow.deepPhase}` : ''}</span>
          </button>
        </div>

        <div className={`${styles.barGroup} ${styles.barGroupRight}`}>
          <ModelPicker
            model={model}
            models={models}
            loading={modelsLoading}
            disabled={readOnly}
            resetKey={sessionId}
            onSelect={onSelectModel}
            onReload={onReloadModels}
            onManageProviders={onManageProviders}
          />

          {running && !draft.trim() ? (
            <button
              type="button"
              className={`${styles.sendBtn} ${styles.stopBtn}`}
              title="Lauf abbrechen (Esc)"
              onClick={onAbort}
            >
              <StopIcon />
            </button>
          ) : (
            <button
              type="button"
              className={styles.sendBtn}
              disabled={readOnly || (!draft.trim() && composerRefs.length === 0)}
              title={running ? 'Steer senden' : 'Senden (Enter)'}
              onClick={handleSubmit}
            >
              <ArrowUpIcon />
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

export const ChatView: React.FC<ChatViewProps> = memo(({
  session,
  workspaceName,
  branch,
  diffFiles,
  models,
  modelsLoading,
  commands,
  streamingText,
  streamingThinking,
  thinkingActive,
  turnThinkingSec,
  activeTools,
  composerRefs,
  externalDraft,
  composerFocusSeq,
  collapseThinkingDefault,
  onSyncDraft,
  onRemoveRef,
  onSend,
  onSteer,
  onAbort,
  onTakeover,
  onSelectModel,
  onSelectThinking,
  onReloadModels,
  onManageProviders,
  onOpenRight,
  onOpenHostModal,
  onUIResponse,
  onWorkflowAction,
}) => {
  const [activeTurnIdx, setActiveTurnIdx] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const scrollRafRef = useRef<number>(0);
  const turnRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const settledTurns = useMemo(
    () => buildSettledTurns(session.messages ?? []),
    [session.messages],
  );

  const turns = useMemo(
    () =>
      attachLiveOverlay(
        settledTurns,
        streamingText,
        streamingThinking,
        thinkingActive,
        activeTools,
        session.running,
      ),
    [settledTurns, streamingText, streamingThinking, thinkingActive, activeTools, session.running],
  );

  useEffect(() => {
    pinnedToBottomRef.current = true;
    setActiveTurnIdx(Math.max(0, turns.length - 1));
  }, [session.id]);

  useEffect(() => {
    setActiveTurnIdx(Math.max(0, turns.length - 1));
    if (!pinnedToBottomRef.current) return;
    cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(scrollRafRef.current);
  }, [turns.length, streamingText, streamingThinking, activeTools.length]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, []);

  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const f of diffFiles) {
      added += f.added;
      removed += f.removed;
    }
    return { added, removed };
  }, [diffFiles]);

  const diffFilesRef = useRef(diffFiles);
  diffFilesRef.current = diffFiles;

  const handleMarkdownClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const origin = e.target as HTMLElement;

      const copyBtn = origin.closest<HTMLButtonElement>('[data-code-copy]');
      if (copyBtn) {
        e.preventDefault();
        const block = copyBtn.closest<HTMLElement>('.upi-code-block');
        const lines = block
          ? Array.from(block.querySelectorAll<HTMLElement>('.upi-code-line')).map(
              (el) => el.textContent ?? '',
            )
          : [];
        const text =
          lines.length > 0
            ? lines.join('\n')
            : block?.querySelector('code')?.textContent ?? '';
        const markCopied = () => {
          copyBtn.dataset.copied = 'true';
          const labelEl = copyBtn.querySelector<HTMLElement>('[data-copy-label]');
          if (labelEl) labelEl.textContent = 'Kopiert';
          const prevTimer = Number(copyBtn.dataset.copyTimer ?? '0');
          if (prevTimer) window.clearTimeout(prevTimer);
          const timer = window.setTimeout(() => {
            delete copyBtn.dataset.copied;
            if (labelEl) labelEl.textContent = 'Kopieren';
          }, 1800);
          copyBtn.dataset.copyTimer = String(timer);
        };
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).then(markCopied, () => {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            markCopied();
          });
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          markCopied();
        }
        return;
      }

      const wrapBtn = origin.closest<HTMLButtonElement>('[data-code-wrap]');
      if (wrapBtn) {
        e.preventDefault();
        const block = wrapBtn.closest<HTMLElement>('.upi-code-block');
        if (block) {
          const next = block.dataset.wrap !== 'true';
          block.dataset.wrap = String(next);
          wrapBtn.dataset.active = String(next);
        }
        return;
      }

      const target = origin.closest<HTMLElement>('[data-file-ref]');
      if (!target) return;
      e.preventDefault();
      const file = target.dataset.fileRef;
      if (file) {
        const inDiff = diffFilesRef.current.some((f) => f.path === file);
        onOpenRight(inDiff ? 'diff' : 'files', file);
      }
    },
    [onOpenRight],
  );

  const handleOpenFile = useCallback(
    (filePath: string) => onOpenRight('files', filePath),
    [onOpenRight],
  );

  const setTurnRef = useCallback((id: string, el: HTMLDivElement | null) => {
    turnRefs.current[id] = el;
  }, []);

  const scrollToTurn = (id: string, idx: number) => {
    setActiveTurnIdx(idx);
    pinnedToBottomRef.current = idx === turns.length - 1;
    turnRefs.current[id]?.scrollIntoView({ behavior: 'auto', block: 'start' });
  };

  const displayTitle = session.ui?.title || session.name || 'Neue Session';
  const statusEntries = Object.entries(session.ui?.statuses ?? {});
  const tokensUsed = session.contextUsage?.tokens;
  const contextWin = session.contextUsage?.contextWindow;
  const wf = session.workflow;
  const hasWorkflowActivity = Boolean(wf?.activeMode || wf?.deepReasoning);

  return (
    <div className={styles.chatWrap}>
      {/* 40px hairline-aligned header */}
      <div className={styles.chatHeader}>
        <div className={styles.breadcrumb}>
          <span className={styles.crumbMuted}>{workspaceName || 'Session'}</span>
          <span style={{ color: 'var(--ink-caption)' }}>/</span>
          <span className={styles.crumbTitle}>{displayTitle}</span>
        </div>
        {(diffFiles.length > 0 || branch) && (
          <div className={styles.headerMeta}>
            {diffFiles.length > 0 && (
              <button
                type="button"
                className={`dsh-icon-btn ${styles.diffStatBtn}`}
                onClick={() => onOpenRight('diff')}
                title="Änderungen öffnen"
              >
                <span style={{ color: 'var(--green)' }}>+{totals.added}</span>
                <span style={{ color: 'var(--red)' }}>-{totals.removed}</span>
              </button>
            )}
            {branch && (
              <button
                type="button"
                className={styles.branchLink}
                title={branch}
                onClick={onOpenHostModal}
              >
                {branch}
              </button>
            )}
          </div>
        )}
      </div>

      {session.readOnly && (
        <div className={styles.readOnlyBanner}>
          <span>Im upi-CLI aktiv — nur Lesen (Live-Updates über fsnotify)</span>
          <button type="button" className="dsh-primary-btn" onClick={onTakeover}>
            Übernehmen
          </button>
        </div>
      )}

      {/* Left Turn Navigator Rail */}
      {turns.length > 1 && (
        <div className={styles.turnRail} aria-label="Turn-Navigator">
          {turns.map((turn, idx) => (
            <button
              key={turn.id}
              type="button"
              className={styles.turnTick}
              data-active={String(idx === activeTurnIdx)}
              data-busy={String(Boolean(turn.running))}
              title={`Turn ${idx + 1}${turn.running ? ' (läuft)' : ''}`}
              onClick={() => scrollToTurn(turn.id, idx)}
            />
          ))}
        </div>
      )}

      {/* Message stream */}
      <div ref={scrollRef} onScroll={handleScroll} className={`${styles.scrollArea} dsh-scroll`}>
        <div className={styles.thread}>
          {turns.length === 0 && (
            <div style={{ textAlign: 'center', color: 'var(--ink-tertiary)', fontSize: 12.5, paddingTop: 48 }}>
              Bereit. Schreibe unten eine Aufgabe an µPi oder tippe / für Workflows.
            </div>
          )}

          {turns.map((turn) => (
            <TurnItem
              key={turn.id}
              turn={turn}
              collapseThinkingDefault={collapseThinkingDefault}
              thinkingDurationSec={turnThinkingSec[turn.index]}
              workingMessage={turn.running ? session.ui?.workingMessage : undefined}
              setRef={setTurnRef}
              onOpenFile={handleOpenFile}
              onMarkdownClick={handleMarkdownClick}
            />
          ))}
        </div>
      </div>

      {/* Composer seat + Extension UI Dock */}
      <div className={styles.composerSeat}>
        <div className={styles.composerInner}>
          <ExtensionUIDock ui={session.ui} placement="aboveEditor" onRespond={onUIResponse} />

          {hasWorkflowActivity && wf && (
            <div className={styles.workflowStrip}>
              <div className={styles.workflowPills}>
                {wf.activeMode === 'plan' && (
                  <span className={styles.modePill}>
                    {wf.plan?.executing
                      ? 'Plan läuft'
                      : wf.plan?.awaitApprove
                        ? 'Plan bereit'
                        : 'Plan (Nur Lesen)'}
                  </span>
                )}
                {wf.activeMode === 'goal' && (
                  <span className={styles.modePill}>
                    Goal {wf.goal ? `${wf.goal.round}/${wf.goal.maxRounds}` : ''}
                  </span>
                )}
                {wf.activeMode === 'teamwork' && (
                  <span className={styles.modePill}>
                    Teamwork{wf.teamwork?.orchestratorId ? ` · ${wf.teamwork.orchestratorId}` : ''}
                  </span>
                )}
                {wf.activeMode === 'grill' && <span className={styles.modePill}>Grill-Me</span>}
                {wf.deepReasoning && (
                  <span className={styles.modePill}>
                    Deep{wf.deepPhase ? `: ${wf.deepPhase}` : ''}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                {wf.activeMode === 'plan' && wf.plan?.awaitApprove && (
                  <button
                    type="button"
                    className="dsh-primary-btn"
                    style={{ height: 22, fontSize: 11, padding: '0 8px' }}
                    onClick={() => onWorkflowAction('plan_approve')}
                  >
                    Plan starten
                  </button>
                )}
                <button
                  type="button"
                  className="dsh-chip"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => onOpenRight(wf.activeMode === 'teamwork' ? 'jobs' : 'workflow')}
                >
                  Details
                </button>
                {wf.activeMode && (
                  <button
                    type="button"
                    className="dsh-chip"
                    style={{ height: 22, fontSize: 11, color: 'var(--red)' }}
                    onClick={() => {
                      const stopMap: Record<string, string> = {
                        plan: 'plan_exit',
                        goal: 'goal_stop',
                        teamwork: 'teamwork_stop',
                        grill: 'grill_stop',
                      };
                      const act = stopMap[wf.activeMode ?? ''];
                      if (act) onWorkflowAction(act);
                    }}
                  >
                    Stop
                  </button>
                )}
              </div>
            </div>
          )}

          <ChatComposer
            sessionId={session.id}
            readOnly={session.readOnly}
            running={session.running}
            branch={branch}
            thinkingLevel={session.thinkingLevel}
            availableThinkingLevels={session.availableThinkingLevels}
            model={session.model}
            models={models}
            modelsLoading={modelsLoading}
            commands={commands}
            workflow={session.workflow}
            composerRefs={composerRefs}
            externalDraft={externalDraft}
            focusSeq={composerFocusSeq}
            onSyncDraft={onSyncDraft}
            onRemoveRef={onRemoveRef}
            onSend={onSend}
            onSteer={onSteer}
            onAbort={onAbort}
            onSelectModel={onSelectModel}
            onSelectThinking={onSelectThinking}
            onReloadModels={onReloadModels}
            onManageProviders={onManageProviders}
            onOpenHostModal={onOpenHostModal}
            onWorkflowAction={onWorkflowAction}
          />

          <ExtensionUIDock ui={session.ui} placement="belowEditor" onRespond={onUIResponse} />

          {/* Bottom centered stats & extension SetStatus dock */}
          <div className={styles.statsDock}>
            <span>{turns.length} {turns.length === 1 ? 'Turn' : 'Turns'}</span>
            {tokensUsed !== undefined && contextWin ? (
              <>
                <span>·</span>
                <span>
                  {Math.round(tokensUsed / 1000)}k / {Math.round(contextWin / 1000)}k
                </span>
              </>
            ) : null}
            {session.checksEnabled && (
              <>
                <span>·</span>
                <span className={session.checksBusy ? 'shimmer' : undefined}>
                  {session.checksBusy ? 'Checks laufen…' : 'Checks aktiv'}
                </span>
              </>
            )}
            {statusEntries.map(([k, val]) => (
              <React.Fragment key={k}>
                <span>·</span>
                <span className="mono" style={{ color: 'var(--ink-secondary)' }}>
                  {val}
                </span>
              </React.Fragment>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
});
