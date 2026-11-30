import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { extractClipboardImages, filesToImageAttachments } from '../lib/images';
import { renderMarkdown } from '../lib/markdown';
import { handleRenderedMarkdownClick } from '../lib/markdownActions';
import type {
  AgentMessage,
  ContentBlock,
  DiffFile,
  ImageAttachment,
  ImagePayload,
  ModelSummary,
  RightTab,
  SessionDetail,
  SlashCommandInfo,
  UIResponse,
  WorkflowSnapshot,
} from '../lib/types';
import { ExtensionUIDock } from './ExtensionUIDock';
import {
  AlertIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  ImageIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  StopIcon,
  TerminalIcon,
} from './Icons';
import { ImageAttachmentsBar } from './ImageAttachmentsBar';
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
  queuedSteering: string[];
  queuedFollowUp: string[];
  compacting: boolean;
  searchOpen: boolean;
  composerRefs: string[];
  externalDraft: ExternalDraftUpdate | null;
  composerFocusSeq?: number;
  collapseThinkingDefault: boolean;
  onSyncDraft: (text: string) => void;
  onRemoveRef: (ref: string) => void;
  onSend: (text: string, images?: ImagePayload[]) => void;
  onSteer: (text: string, images?: ImagePayload[]) => void;
  onFollowUp: (text: string, images?: ImagePayload[]) => void;
  onAbort: () => void;
  onRetry: () => void;
  onCompact: (instructions?: string) => void;
  onToggleSearch: (open: boolean) => void;
  onTakeover: () => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onToggleChecks: (enabled: boolean) => void;
  onReloadModels: () => void;
  onManageProviders: () => void;
  onOpenRight: (tab: RightTab, filePath?: string) => void;
  onOpenHostModal: () => void;
  onUIResponse: (resp: UIResponse) => void;
  onWorkflowAction: (action: string, payload?: Record<string, unknown>) => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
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
  userImages: ImagePayload[];
  thinkingBlocks: string[];
  thinkingLive?: boolean;
  steps: ProcessStep[];
  assistantMarkdown: string;
  stopReason?: string;
  errorMessage?: string;
  running?: boolean;
}

function normalizeMessage(m: AgentMessage): {
  role: string;
  content: string | ContentBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
} {
  if (m.User) return { role: 'user', content: m.User.content };
  if (m.Assistant) {
    return {
      role: 'assistant',
      content: m.Assistant.content,
      stopReason: m.Assistant.stopReason,
      errorMessage: m.Assistant.errorMessage,
    };
  }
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
    stopReason: m.stopReason,
    errorMessage: m.errorMessage,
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

function extractImages(content: string | ContentBlock[]): ImagePayload[] {
  if (!Array.isArray(content)) return [];
  const out: ImagePayload[] = [];
  for (const b of content) {
    if (b.type === 'image' && typeof b.data === 'string' && typeof b.mimeType === 'string' && b.data) {
      out.push({ data: b.data, mimeType: b.mimeType });
    }
  }
  return out;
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
      return { label: `Edited ${pathArg}`, fileHint: pathArg };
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
        userImages: extractImages(m.content),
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
          userImages: [],
          thinkingBlocks: [],
          steps: [],
          assistantMarkdown: '',
        };
        turns.push(cur);
      }
      cur.stopReason = m.stopReason;
      cur.errorMessage = m.errorMessage;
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
      label: t.toolLabel || `Running ${t.toolName}…`,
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
        userImages: [],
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

function turnMatchesQuery(turn: DisplayTurn, q: string): boolean {
  if (!q) return false;
  if (turn.userText.toLowerCase().includes(q)) return true;
  if (turn.assistantMarkdown.toLowerCase().includes(q)) return true;
  if (turn.thinkingBlocks.some((b) => b.toLowerCase().includes(q))) return true;
  if (turn.steps.some((s) => s.label.toLowerCase().includes(q) || (s.detail ?? '').toLowerCase().includes(q))) {
    return true;
  }
  return false;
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
  searchMatch?: boolean;
  searchCurrent?: boolean;
  setRef: (id: string, el: HTMLDivElement | null) => void;
  onOpenFile: (filePath: string) => void;
  onMarkdownClick: (e: React.MouseEvent<HTMLDivElement>) => void;
}

const TurnItem: React.FC<TurnItemProps> = memo(({
  turn,
  collapseThinkingDefault,
  thinkingDurationSec,
  workingMessage,
  searchMatch,
  searchCurrent,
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
    ? 'Thinking…'
    : thinkingDurationSec && thinkingDurationSec > 0
      ? `Thought for ${thinkingDurationSec}s`
      : turn.thinkingBlocks.length > 1
        ? 'Thoughts'
        : 'Thought';

  return (
    <div
      ref={(el) => setRef(turn.id, el)}
      className={styles.turnItem}
      data-search-match={searchMatch ? 'true' : undefined}
      data-search-current={searchCurrent ? 'true' : undefined}
    >
      {(turn.userText || turn.userImages.length > 0) && (
        <div className={styles.userRow}>
          <div className={styles.userBubble}>
            {turn.userImages.length > 0 && (
              <div className={styles.userImages}>
                {turn.userImages.map((img, i) => (
                  <img
                    key={i}
                    src={`data:${img.mimeType};base64,${img.data}`}
                    alt={`Attachment ${i + 1}`}
                    className={styles.userImageThumb}
                  />
                ))}
              </div>
            )}
            {turn.userText}
          </div>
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
                  {turn.steps.length === 1 ? '1 step' : `${turn.steps.length} steps`}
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
              <span className="shimmer">{workingMessage || 'µPi is working…'}</span>
            </div>
          )}

          {renderedHtml && (
            <div
              className="dsh-markdown"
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
  { name: 'grill-me', description: 'Structured design interview via ask_question', source: 'extension' },
  { name: 'plan', description: 'Read-only planning mode with plan artifact and approval gate', source: 'extension' },
  { name: 'goal', description: 'Autonomous goal loop with verification and guardrails', source: 'extension' },
  { name: 'deep', description: 'Deep reasoning (max thinking + parallel analysis + critic)', source: 'extension' },
  { name: 'teamwork', description: '3-tier multi-agent team (Sentinel -> Orchestrator -> Worker)', source: 'extension' },
  { name: 'compact', description: 'Summarize context to save tokens', source: 'builtin' },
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
  onSend: (text: string, images?: ImagePayload[]) => void;
  onSteer: (text: string, images?: ImagePayload[]) => void;
  onFollowUp: (text: string, images?: ImagePayload[]) => void;
  onAbort: () => void;
  onCompact: (instructions?: string) => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onReloadModels: () => void;
  onManageProviders: () => void;
  onOpenHostModal: () => void;
  onWorkflowAction: (action: string, payload?: Record<string, unknown>) => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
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
  onFollowUp,
  onAbort,
  onCompact,
  onSelectModel,
  onSelectThinking,
  onReloadModels,
  onManageProviders,
  onOpenHostModal,
  onWorkflowAction,
  onToast,
}) => {
  const [draft, setDraft] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [queueMode, setQueueMode] = useState<'steer' | 'followUp'>('steer');
  const [slashForceOpen, setSlashForceOpen] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const syncTimerRef = useRef<number>(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft('');
    setImages([]);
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

  const addImageFiles = async (files: Iterable<File>) => {
    if (readOnly) return;
    const existingBytes = images.reduce((acc, img) => acc + Math.ceil((img.data.length * 3) / 4), 0);
    const { attachments, errors } = await filesToImageAttachments(files, existingBytes);
    if (attachments.length > 0) {
      setImages((prev) => [...prev, ...attachments]);
    }
    if (errors.length > 0) {
      onToast(errors[0], 'warning');
    }
  };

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
    const imagesPayload: ImagePayload[] | undefined =
      images.length > 0 ? images.map(({ data, mimeType }) => ({ data, mimeType })) : undefined;
    if ((!full && !imagesPayload) || readOnly) return;

    window.clearTimeout(syncTimerRef.current);
    setDraft('');
    setImages([]);
    setSlashForceOpen(false);
    onSyncDraft('');

    if (!running && !imagesPayload && /^\/compact(?:\s+.*)?$/i.test(full)) {
      const instructions = full.replace(/^\/compact\s*/i, '').trim();
      onCompact(instructions || undefined);
      return;
    }

    if (running) {
      if (queueMode === 'followUp') {
        onFollowUp(full, imagesPayload);
      } else {
        onSteer(full, imagesPayload);
      }
    } else {
      onSend(full, imagesPayload);
    }
  };

  const hasContent = Boolean(draft.trim() || composerRefs.length > 0 || images.length > 0);

  return (
    <div
      className={styles.composerCard}
      data-drag-over={String(dragOver)}
      onDragOver={(e) => {
        if (readOnly) return;
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(e) => {
        setDragOver(false);
        if (readOnly) return;
        const files = extractClipboardImages(e.dataTransfer);
        if (files.length > 0) {
          e.preventDefault();
          void addImageFiles(files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : [];
          if (files.length > 0) void addImageFiles(files);
          e.target.value = '';
        }}
      />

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
                title="Remove reference"
              >
                <CloseIcon size={10} />
              </button>
            </span>
          ))}
        </div>
      )}

      {images.length > 0 && (
        <div style={{ padding: '0 14px' }}>
          <ImageAttachmentsBar
            attachments={images}
            onRemove={(id) => setImages((prev) => prev.filter((x) => x.id !== id))}
          />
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
            ? 'Session active in upi CLI — click "Take over" above…'
            : running
              ? queueMode === 'followUp'
                ? 'Queue follow-up (runs after this turn, Enter)…'
                : 'Send steering message while running (Enter)…'
              : 'Describe a task, paste images, or type / for commands…'
        }
        onChange={(e) => handleDraftChange(e.target.value)}
        onPaste={(e) => {
          const files = extractClipboardImages(e.clipboardData);
          if (files.length > 0) {
            if (!e.clipboardData?.getData('text/plain')) {
              e.preventDefault();
            }
            void addImageFiles(files);
          }
        }}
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
            className="dsh-icon-btn"
            disabled={readOnly}
            title="Attach image (PNG, JPEG, WebP, GIF)"
            aria-label="Attach image"
            onClick={() => fileInputRef.current?.click()}
          >
            <ImageIcon size={13.5} />
          </button>
          <button
            type="button"
            className="dsh-chip mono"
            disabled={readOnly}
            data-on={String(slashOpen)}
            title="Slash commands (/grill-me, /plan, /goal, /deep, /teamwork, /compact)"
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
            title="Cycle thinking level"
          >
            <span>Thinking: {thinkingLevel ?? 'medium'}</span>
          </button>
          <button
            type="button"
            className="dsh-chip"
            disabled={readOnly}
            data-on={String(Boolean(workflow?.deepReasoning))}
            onClick={() => onWorkflowAction('deep_toggle')}
            title="Toggle Deep Reasoning (max thinking + parallel analysis + critic)"
          >
            <span>Deep{workflow?.deepPhase ? `: ${workflow.deepPhase}` : ''}</span>
          </button>
        </div>

        <div className={`${styles.barGroup} ${styles.barGroupRight}`}>
          {running && !readOnly && (
            <button
              type="button"
              className="dsh-chip"
              data-on={String(queueMode === 'followUp')}
              title={
                queueMode === 'followUp'
                  ? 'Mode: Follow-up (runs after current turn) — click for Steer'
                  : 'Mode: Steer (interrupts after current tool) — click for Follow-up'
              }
              onClick={() => setQueueMode((m) => (m === 'steer' ? 'followUp' : 'steer'))}
            >
              {queueMode === 'followUp' ? 'Follow-up' : 'Steer'}
            </button>
          )}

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

          {running && !hasContent ? (
            <button
              type="button"
              className={`${styles.sendBtn} ${styles.stopBtn}`}
              title="Abort run (Esc)"
              onClick={onAbort}
            >
              <StopIcon />
            </button>
          ) : (
            <button
              type="button"
              className={styles.sendBtn}
              disabled={readOnly || !hasContent}
              title={
                running
                  ? queueMode === 'followUp'
                    ? 'Queue as follow-up'
                    : 'Send steer'
                  : 'Send (Enter)'
              }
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
  queuedSteering,
  queuedFollowUp,
  compacting,
  searchOpen,
  composerRefs,
  externalDraft,
  composerFocusSeq,
  collapseThinkingDefault,
  onSyncDraft,
  onRemoveRef,
  onSend,
  onSteer,
  onFollowUp,
  onAbort,
  onRetry,
  onCompact,
  onToggleSearch,
  onTakeover,
  onSelectModel,
  onSelectThinking,
  onToggleChecks,
  onReloadModels,
  onManageProviders,
  onOpenRight,
  onOpenHostModal,
  onUIResponse,
  onWorkflowAction,
  onToast,
}) => {
  const [activeTurnIdx, setActiveTurnIdx] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCursor, setSearchCursor] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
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
    setSearchQuery('');
    setSearchCursor(0);
  }, [session.id]);

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    } else {
      setSearchQuery('');
      setSearchCursor(0);
    }
  }, [searchOpen]);

  const normalizedSearch = searchOpen ? searchQuery.trim().toLowerCase() : '';
  const searchMatches = useMemo(() => {
    if (!normalizedSearch) return [] as number[];
    const hits: number[] = [];
    for (let i = 0; i < turns.length; i++) {
      if (turnMatchesQuery(turns[i], normalizedSearch)) hits.push(i);
    }
    return hits;
  }, [turns, normalizedSearch]);

  const searchMatchSet = useMemo(() => new Set(searchMatches), [searchMatches]);
  const currentSearchTurnIdx =
    searchMatches.length > 0 ? searchMatches[searchCursor % searchMatches.length] : -1;

  useEffect(() => {
    setSearchCursor(0);
  }, [normalizedSearch]);

  useEffect(() => {
    if (currentSearchTurnIdx < 0) return;
    const turn = turns[currentSearchTurnIdx];
    if (!turn) return;
    pinnedToBottomRef.current = false;
    setActiveTurnIdx(currentSearchTurnIdx);
    turnRefs.current[turn.id]?.scrollIntoView({ behavior: 'auto', block: 'center' });
  }, [currentSearchTurnIdx, searchCursor]);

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
      handleRenderedMarkdownClick(e, (file) => {
        const inDiff = diffFilesRef.current.some((f) => f.path === file);
        onOpenRight(inDiff ? 'diff' : 'files', file);
      });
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

  const stepSearch = (delta: number) => {
    if (searchMatches.length === 0) return;
    setSearchCursor((c) => (c + delta + searchMatches.length) % searchMatches.length);
  };

  const displayTitle = session.ui?.title || session.name || 'New session';
  const statusEntries = Object.entries(session.ui?.statuses ?? {});
  const tokensUsed = session.contextUsage?.tokens;
  const contextWin = session.contextUsage?.contextWindow;
  const wf = session.workflow;
  const hasWorkflowActivity = Boolean(wf?.activeMode || wf?.deepReasoning);

  const lastSettled = settledTurns[settledTurns.length - 1];
  const retryableTurn =
    !session.running &&
    !session.readOnly &&
    lastSettled &&
    (lastSettled.stopReason === 'error' || lastSettled.stopReason === 'aborted')
      ? lastSettled
      : null;

  const checkDiags = session.checks?.diagnostics ?? [];
  const checkErrors = checkDiags.filter((d) => d.severity === 'error').length;
  const checkWarnings = checkDiags.length - checkErrors;
  const checksEnabledNow = Boolean(session.checksEnabled ?? session.checks?.enabled);
  const checksBusyNow = checksEnabledNow && Boolean(session.checksBusy || session.checks?.busy);

  return (
    <div className={styles.chatWrap}>
      {/* 40px hairline-aligned header */}
      <div className={styles.chatHeader}>
        <div className={styles.breadcrumb}>
          <span className={styles.crumbMuted}>{workspaceName || 'Session'}</span>
          <span style={{ color: 'var(--ink-caption)' }}>/</span>
          <span className={styles.crumbTitle}>{displayTitle}</span>
        </div>
        <div className={styles.headerMeta}>
          <button
            type="button"
            className="dsh-icon-btn"
            data-active={String(searchOpen)}
            title="Search in chat (Ctrl+F)"
            aria-label="Search in chat"
            onClick={() => onToggleSearch(!searchOpen)}
          >
            <SearchIcon size={13} />
          </button>
          {diffFiles.length > 0 && (
            <button
              type="button"
              className={`dsh-icon-btn ${styles.diffStatBtn}`}
              onClick={() => onOpenRight('diff')}
              title="Open changes"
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
      </div>

      {searchOpen && (
        <div className={styles.chatSearchBar}>
          <SearchIcon size={13} />
          <input
            ref={searchInputRef}
            type="text"
            className={styles.chatSearchInput}
            placeholder="Search conversation… (Enter = next match)"
            aria-label="Search conversation"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                onToggleSearch(false);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                stepSearch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {normalizedSearch && (
            <span className={styles.chatSearchCount}>
              {searchMatches.length > 0
                ? `${(searchCursor % searchMatches.length) + 1} / ${searchMatches.length}`
                : '0 matches'}
            </span>
          )}
          <button
            type="button"
            className="dsh-chip"
            style={{ height: 22, fontSize: 11 }}
            disabled={searchMatches.length === 0}
            title="Previous match (Shift+Enter)"
            onClick={() => stepSearch(-1)}
          >
            Prev
          </button>
          <button
            type="button"
            className="dsh-chip"
            style={{ height: 22, fontSize: 11 }}
            disabled={searchMatches.length === 0}
            title="Next match (Enter)"
            onClick={() => stepSearch(1)}
          >
            Next
          </button>
          <button
            type="button"
            className="dsh-icon-btn"
            title="Close search (Esc)"
            onClick={() => onToggleSearch(false)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      )}

      {session.readOnly && (
        <div className={styles.readOnlyBanner}>
          <span>Active in upi CLI — read-only (live updates via fsnotify)</span>
          <button type="button" className="dsh-primary-btn" onClick={onTakeover}>
            Take over
          </button>
        </div>
      )}

      {/* Left Turn Navigator Rail */}
      {turns.length > 1 && (
        <div className={styles.turnRail} aria-label="Turn navigator">
          {turns.map((turn, idx) => (
            <button
              key={turn.id}
              type="button"
              className={styles.turnTick}
              data-active={String(idx === activeTurnIdx)}
              data-busy={String(Boolean(turn.running))}
              title={`Turn ${idx + 1}${turn.running ? ' (running)' : ''}`}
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
              Ready. Describe a task for µPi below or type / for workflows.
            </div>
          )}

          {turns.map((turn, idx) => (
            <TurnItem
              key={turn.id}
              turn={turn}
              collapseThinkingDefault={collapseThinkingDefault}
              thinkingDurationSec={turnThinkingSec[turn.index]}
              workingMessage={turn.running ? session.ui?.workingMessage : undefined}
              searchMatch={searchMatchSet.has(idx)}
              searchCurrent={idx === currentSearchTurnIdx}
              setRef={setTurnRef}
              onOpenFile={handleOpenFile}
              onMarkdownClick={handleMarkdownClick}
            />
          ))}

          {retryableTurn && (
            <div className={styles.retryBar}>
              <div className={styles.retryBarMsg}>
                <AlertIcon size={14} />
                <span className={styles.retryBarText}>
                  {retryableTurn.errorMessage
                    ? retryableTurn.errorMessage
                    : retryableTurn.stopReason === 'aborted'
                      ? 'Response was aborted.'
                      : 'Response ended with an error.'}
                </span>
              </div>
              <button
                type="button"
                className="dsh-primary-btn"
                style={{ height: 24, fontSize: 11.5, padding: '0 10px', flex: 'none', gap: 5 }}
                onClick={onRetry}
              >
                <RefreshIcon size={11.5} />
                <span>Retry</span>
              </button>
            </div>
          )}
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
                      ? 'Plan running'
                      : wf.plan?.awaitApprove
                        ? 'Plan ready'
                        : 'Plan (read-only)'}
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
                    Approve plan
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

          {(queuedSteering.length > 0 || queuedFollowUp.length > 0) && (
            <div className={styles.queueStrip}>
              {queuedSteering.map((msg, i) => (
                <div key={`st-${i}`} className={styles.queueRow}>
                  <span className={styles.queueBadge}>Steer</span>
                  <span className={styles.queueText} title={msg}>{msg}</span>
                </div>
              ))}
              {queuedFollowUp.map((msg, i) => (
                <div key={`fu-${i}`} className={styles.queueRow}>
                  <span className={`${styles.queueBadge} ${styles.queueBadgeFollow}`}>Follow-up</span>
                  <span className={styles.queueText} title={msg}>{msg}</span>
                </div>
              ))}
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
            onFollowUp={onFollowUp}
            onAbort={onAbort}
            onCompact={onCompact}
            onSelectModel={onSelectModel}
            onSelectThinking={onSelectThinking}
            onReloadModels={onReloadModels}
            onManageProviders={onManageProviders}
            onOpenHostModal={onOpenHostModal}
            onWorkflowAction={onWorkflowAction}
            onToast={onToast}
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
            {(compacting || (!session.running && !session.readOnly && turns.length > 0)) && (
              <>
                <span>·</span>
                <button
                  type="button"
                  className={styles.statsActionBtn}
                  disabled={compacting || session.running || session.readOnly}
                  title="Compact context (/compact)"
                  onClick={() => onCompact()}
                >
                  <span className={compacting ? 'shimmer' : undefined}>
                    {compacting ? 'Compacting…' : 'Compact'}
                  </span>
                </button>
              </>
            )}
            {!session.hydrating && (
              <>
                <span>·</span>
                <button
                  type="button"
                  className={styles.statsActionBtn}
                  disabled={session.readOnly}
                  aria-pressed={checksEnabledNow}
                  style={{
                    color: checksEnabledNow ? undefined : 'var(--ink-caption)',
                  }}
                  title={
                    session.readOnly
                      ? 'Session is read-only'
                      : checksEnabledNow
                        ? 'Disable background compiler & linter checks'
                        : 'Enable background compiler & linter checks'
                  }
                  onClick={() => onToggleChecks(!checksEnabledNow)}
                >
                  <span className={checksBusyNow ? 'shimmer' : undefined}>
                    {checksBusyNow
                      ? 'Checks running…'
                      : checksEnabledNow
                        ? 'Checks active'
                        : 'Checks off'}
                  </span>
                </button>
              </>
            )}
            {(checkErrors > 0 || checkWarnings > 0) && (
              <>
                <span>·</span>
                <button
                  type="button"
                  className={styles.statsActionBtn}
                  style={{
                    color: checkErrors > 0 ? 'var(--red)' : 'var(--amber)',
                  }}
                  title="Open compiler checks in Hub"
                  onClick={() => onOpenRight('jobs')}
                >
                  <span>
                    {checkErrors > 0
                      ? `${checkErrors} ${checkErrors === 1 ? 'error' : 'errors'}${checkWarnings > 0 ? `, ${checkWarnings} warn` : ''}`
                      : `${checkWarnings} warn`}
                  </span>
                </button>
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
