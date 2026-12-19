import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { highlightLineByPath } from '../lib/highlight';
import {
  extractClipboardImages,
  extractDroppedFiles,
  filesToMixedAttachments,
  formatFileAttachmentsBlock,
} from '../lib/images';
import { renderMarkdown } from '../lib/markdown';
import { handleRenderedMarkdownClick } from '../lib/markdownActions';
import type {
  AgentMessage,
  ContentBlock,
  DiffFile,
  FileAttachment,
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
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  EditIcon,
  FileIcon,
  GitForkIcon,
  ImageIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  StopIcon,
  TerminalIcon,
} from './Icons';
import { ImageAttachmentsBar } from './ImageAttachmentsBar';
import { ModelPicker } from './ModelPicker';
import { WalkingPig } from './WalkingPig';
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
  workspaceId?: string | null;
  worktreePath?: string;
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
  onNewSession?: () => void;
  onToggleSearch: (open: boolean) => void;
  onTakeover: () => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onToggleChecks: (enabled: boolean) => void;
  onToggleAutoApprove?: (enabled: boolean) => void;
  onReloadModels: () => void;
  onManageProviders: () => void;
  onOpenRight: (tab: RightTab, filePath?: string) => void;
  onOpenHostModal: () => void;
  onForkSession?: (defaultTargetCwd?: string) => void;
  onUIResponse: (resp: UIResponse) => void;
  onWorkflowAction: (action: string, payload?: Record<string, unknown>) => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
}

interface EditDiffPreview {
  filePath?: string;
  oldLines: string[];
  newLines: string[];
}

interface ProcessStep {
  id: string;
  toolName?: string;
  label: string;
  detail?: string;
  editDiff?: EditDiffPreview;
  running?: boolean;
  isError?: boolean;
  fileHint?: string;
}

type TurnTimelineItem =
  | { kind: 'thinking'; id: string; text: string; title: string; live?: boolean }
  | { kind: 'tools'; id: string; steps: ProcessStep[] }
  | { kind: 'text'; id: string; markdown: string };

interface ForkHandoffItem {
  kind: 'fork_handoff';
  id: string;
  targetBranch: string;
  sourceBranch?: string;
}

interface DisplayTurn {
  id: string;
  index: number;
  userText: string;
  userImages: ImagePayload[];
  items: TurnTimelineItem[];
  forkHandoffs?: ForkHandoffItem[];
  thinkingLive?: boolean;
  assistantMarkdown: string;
  stopReason?: string;
  errorMessage?: string;
  running?: boolean;
}

function extractThinkingTitle(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';

  // Prefer an explicit bold heading (**Title**) or Markdown heading (# Title) on the first line.
  const first = lines[0];
  const boldMatch = first.match(/^\*\*(.+?)\*\*\s*:?$/);
  let candidate = boldMatch
    ? boldMatch[1].trim()
    : first
        .replace(/^#+\s+/, '')
        .replace(/^[-*>]\s+/, '')
        .replace(/^\*\*(.+?)\*\*/, '$1')
        .trim();

  // If the first line is a long prose sentence, stop at the first sentence boundary.
  if (candidate.length > 88) {
    const sentEnd = candidate.search(/[.!?]\s/);
    if (sentEnd > 12 && sentEnd <= 88) {
      candidate = candidate.slice(0, sentEnd + 1);
    } else {
      candidate = candidate.slice(0, 87).trimEnd() + '…';
    }
  }
  return candidate.replace(/:$/, '');
}

function appendTimelineText(items: TurnTimelineItem[], id: string, markdown: string) {
  if (!markdown) return;
  const last = items[items.length - 1];
  if (last && last.kind === 'text') {
    last.markdown = [last.markdown, markdown].filter(Boolean).join('\n\n');
    return;
  }
  items.push({ kind: 'text', id, markdown });
}

function appendTimelineStep(items: TurnTimelineItem[], id: string, step: ProcessStep) {
  const last = items[items.length - 1];
  if (last && last.kind === 'tools') {
    last.steps.push(step);
    return;
  }
  items.push({ kind: 'tools', id, steps: [step] });
}

function normalizeMessage(m: AgentMessage): {
  role: string;
  content: string | ContentBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  stopReason?: string;
  errorMessage?: string;
  customType?: string;
  details?: Record<string, unknown>;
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
  if (m.Custom) {
    return {
      role: String(m.Custom.role ?? ''),
      content: (m.Custom.content ?? '') as string | ContentBlock[],
      customType: typeof m.Custom.customType === 'string' ? m.Custom.customType : undefined,
      details:
        m.Custom.details && typeof m.Custom.details === 'object'
          ? (m.Custom.details as Record<string, unknown>)
          : undefined,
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
    customType: m.customType,
    details: m.details,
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
    if (m.customType === 'worktree-fork-handoff') {
      if (!cur) {
        const idx = turns.length;
        cur = {
          id: `turn-${idx}`,
          index: idx,
          userText: '',
          userImages: [],
          items: [],
          assistantMarkdown: '',
        };
        turns.push(cur);
      }
      const targetBranch =
        typeof m.details?.targetBranch === 'string' && m.details.targetBranch.trim()
          ? m.details.targetBranch.trim()
          : 'worktree';
      const sourceBranch =
        typeof m.details?.sourceBranch === 'string' && m.details.sourceBranch.trim()
          ? m.details.sourceBranch.trim()
          : undefined;
      if (!cur.forkHandoffs) cur.forkHandoffs = [];
      cur.forkHandoffs.push({
        kind: 'fork_handoff',
        id: `handoff-${i}`,
        targetBranch,
        sourceBranch,
      });
      continue;
    }
    if (m.role === 'user') {
      const idx = turns.length;
      cur = {
        id: `turn-${idx}`,
        index: idx,
        userText: extractPlainText(m.content),
        userImages: extractImages(m.content),
        items: [],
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
          items: [],
          assistantMarkdown: '',
        };
        turns.push(cur);
      }
      cur.stopReason = m.stopReason;
      cur.errorMessage = m.errorMessage;
      if (typeof m.content === 'string') {
        if (m.content.trim()) {
          appendTimelineText(cur.items, `text-${i}`, m.content);
          cur.assistantMarkdown = [cur.assistantMarkdown, m.content].filter(Boolean).join('\n\n');
        }
      } else if (Array.isArray(m.content)) {
        for (let bi = 0; bi < m.content.length; bi++) {
          const b = m.content[bi];
          if (b.type === 'thinking' && b.thinking) {
            const trimmed = b.thinking.trim();
            if (trimmed) {
              cur.items.push({
                kind: 'thinking',
                id: `think-${i}-${bi}`,
                text: trimmed,
                title: extractThinkingTitle(trimmed),
              });
            }
          } else if (b.type === 'toolCall' && b.name) {
            const { label, fileHint } = summarizeToolArgs(b.name, b.arguments);
            const res = b.id ? resultMap.get(b.id) : undefined;
            const argStr = b.arguments ? JSON.stringify(b.arguments, null, 2) : '';
            const detail = [argStr, res?.text].filter(Boolean).join('\n\n---\n\n');
            let editDiff: EditDiffPreview | undefined;
            if ((b.name === 'edit' || b.name === 'write') && b.arguments) {
              const oldRaw =
                typeof b.arguments.oldText === 'string'
                  ? b.arguments.oldText
                  : typeof b.arguments.old_text === 'string'
                    ? b.arguments.old_text
                    : undefined;
              const newRaw =
                typeof b.arguments.newText === 'string'
                  ? b.arguments.newText
                  : typeof b.arguments.new_text === 'string'
                    ? b.arguments.new_text
                    : b.name === 'write' && typeof b.arguments.content === 'string'
                      ? b.arguments.content
                      : undefined;
              if (oldRaw !== undefined || newRaw !== undefined) {
                editDiff = {
                  filePath: fileHint,
                  oldLines: oldRaw ? oldRaw.split('\n').slice(0, 80) : [],
                  newLines: newRaw ? newRaw.split('\n').slice(0, 80) : [],
                };
              }
            }
            appendTimelineStep(cur.items, `tools-${i}-${bi}`, {
              id: b.id ?? `tool-${i}-${bi}`,
              toolName: b.name,
              label,
              detail,
              editDiff,
              isError: res?.isError,
              fileHint,
            });
          } else if (b.type === 'text' && b.text) {
            appendTimelineText(cur.items, `text-${i}-${bi}`, b.text);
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
  const buildLiveItems = (base: TurnTimelineItem[]): TurnTimelineItem[] => {
    const items: TurnTimelineItem[] = base.map((it) =>
      it.kind === 'tools' ? { ...it, steps: [...it.steps] } : { ...it },
    );
    if (liveThinking || thinkingActive) {
      items.push({
        kind: 'thinking',
        id: 'live-thinking',
        text: liveThinking,
        title: extractThinkingTitle(liveThinking),
        live: thinkingActive,
      });
    }
    if (extraSteps.length > 0) {
      for (const s of extraSteps) {
        appendTimelineStep(items, 'live-tools', s);
      }
    }
    if (streamingText) {
      appendTimelineText(items, 'live-text', streamingText);
    }
    return items;
  };

  if (settled.length === 0) {
    return [
      {
        id: 'turn-0',
        index: 0,
        userText: '',
        userImages: [],
        items: buildLiveItems([]),
        thinkingLive: thinkingActive,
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
    items: buildLiveItems(last.items),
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
  for (const item of turn.items) {
    if (item.kind === 'thinking' && item.text.toLowerCase().includes(q)) return true;
    if (item.kind === 'text' && item.markdown.toLowerCase().includes(q)) return true;
    if (
      item.kind === 'tools' &&
      item.steps.some((s) => s.label.toLowerCase().includes(q) || (s.detail ?? '').toLowerCase().includes(q))
    ) {
      return true;
    }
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
  readOnly: boolean;
  collapseThinkingDefault: boolean;
  thinkingDurationSec?: number;
  workingMessage?: string | null;
  searchMatch?: boolean;
  searchCurrent?: boolean;
  setRef: (id: string, el: HTMLDivElement | null) => void;
  onOpenFile: (filePath: string) => void;
  onCopyText: (text: string) => void;
  onReusePrompt: (text: string) => void;
  onMarkdownClick: (e: React.MouseEvent<HTMLDivElement>) => void;
}

const TurnItem: React.FC<TurnItemProps> = memo(({
  turn,
  readOnly,
  collapseThinkingDefault,
  thinkingDurationSec,
  workingMessage,
  searchMatch,
  searchCurrent,
  setRef,
  onOpenFile,
  onCopyText,
  onReusePrompt,
  onMarkdownClick,
}) => {
  const [thinkingOverrides, setThinkingOverrides] = useState<Record<string, boolean>>({});
  const [stepsOverrides, setStepsOverrides] = useState<Record<string, boolean>>({});
  const [openStepDetail, setOpenStepDetail] = useState<Record<string, boolean>>({});
  const [copiedRole, setCopiedRole] = useState<'user' | 'assistant' | null>(null);
  const thinkingBodyRef = useRef<HTMLDivElement | null>(null);
  const thinkingPinnedRef = useRef(true);

  const triggerCopy = (role: 'user' | 'assistant', text: string) => {
    onCopyText(text);
    setCopiedRole(role);
    window.setTimeout(() => setCopiedRole((cur) => (cur === role ? null : cur)), 1400);
  };

  const lastThinkingId = useMemo(() => {
    for (let i = turn.items.length - 1; i >= 0; i--) {
      if (turn.items[i].kind === 'thinking') return turn.items[i].id;
    }
    return '';
  }, [turn.items]);

  const liveThinkingOpen = useMemo(() => {
    if (!turn.thinkingLive) return false;
    const override = thinkingOverrides['live-thinking'];
    return override !== undefined ? override : !collapseThinkingDefault;
  }, [turn.thinkingLive, thinkingOverrides, collapseThinkingDefault]);

  useEffect(() => {
    if (!turn.thinkingLive || !liveThinkingOpen || !thinkingPinnedRef.current) return;
    const el = thinkingBodyRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [turn.thinkingLive, turn.items, liveThinkingOpen]);

  const renderedTextMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of turn.items) {
      if (item.kind === 'text' && item.markdown) {
        map.set(item.id, renderMarkdown(item.markdown));
      }
    }
    return map;
  }, [turn.items]);

  return (
    <div
      ref={(el) => setRef(turn.id, el)}
      className={styles.turnItem}
      data-search-match={searchMatch ? 'true' : undefined}
      data-search-current={searchCurrent ? 'true' : undefined}
    >
      {(turn.userText || turn.userImages.length > 0) && (
        <div className={styles.userRow}>
          <div className={styles.userRowWrap}>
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
              {turn.userText && (
                <div className={styles.userPromptText}>
                  <span className={styles.userPromptGlyph} aria-hidden="true">›</span>
                  <span>{turn.userText}</span>
                </div>
              )}
            </div>
            {turn.userText && (
              <div className={styles.msgActions}>
                <button
                  type="button"
                  className={styles.msgActionBtn}
                  title="Copy prompt"
                  onClick={() => triggerCopy('user', turn.userText)}
                >
                  {copiedRole === 'user' ? <CheckIcon size={11.5} /> : <CopyIcon size={11.5} />}
                  <span>{copiedRole === 'user' ? 'Copied' : 'Copy'}</span>
                </button>
                {!readOnly && (
                  <button
                    type="button"
                    className={styles.msgActionBtn}
                    title="Load into composer to edit & re-send"
                    onClick={() => onReusePrompt(turn.userText)}
                  >
                    <EditIcon size={11.5} />
                    <span>Edit</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {(turn.items.length > 0 || turn.running) && (
        <div className={styles.assistantBlock}>
          {turn.items.map((item) => {
            if (item.kind === 'thinking') {
              const override = thinkingOverrides[item.id];
              const isOpen =
                override !== undefined
                  ? override
                  : Boolean(item.live) && !collapseThinkingDefault;
              const prefix = item.live
                ? 'Thinking…'
                : item.id === lastThinkingId && thinkingDurationSec && thinkingDurationSec > 0
                  ? `Thought for ${thinkingDurationSec}s`
                  : 'Thought';
              return (
                <div key={item.id} className={styles.thinkingWrap}>
                  {item.live && (
                    <div className={styles.pigRow}>
                      <WalkingPig />
                    </div>
                  )}
                  <button
                    type="button"
                    className={styles.thinkingToggle}
                    aria-expanded={isOpen}
                    onClick={() =>
                      setThinkingOverrides((prev) => ({
                        ...prev,
                        [item.id]: !isOpen,
                      }))
                    }
                  >
                    <span className={styles.leadBox}>
                      <ChevronRightIcon
                        style={{
                          transform: isOpen ? 'rotate(90deg)' : undefined,
                        }}
                      />
                    </span>
                    <span className={`${styles.thinkingPrefix} ${item.live ? 'shimmer' : ''}`}>
                      {prefix}
                      {item.title ? ' ·' : ''}
                    </span>
                    {item.title && (
                      <span className={styles.thinkingTitle} title={item.title}>
                        {item.title}
                      </span>
                    )}
                  </button>

                  {isOpen && item.text && (
                    <div
                      ref={item.live ? thinkingBodyRef : undefined}
                      onScroll={
                        item.live
                          ? () => {
                              const el = thinkingBodyRef.current;
                              if (!el) return;
                              thinkingPinnedRef.current =
                                el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                            }
                          : undefined
                      }
                      className={
                        item.live
                          ? `${styles.thinkingBody} ${styles.thinkingBodyLive} dsh-scroll`
                          : styles.thinkingBody
                      }
                    >
                      {item.text}
                    </div>
                  )}
                </div>
              );
            }

            if (item.kind === 'tools') {
              const groupRunning = item.steps.some((s) => s.running);
              const override = stepsOverrides[item.id];
              const stepsExpanded = override !== undefined ? override : groupRunning;
              return (
                <div key={item.id} className={styles.procWrap}>
                  <button
                    type="button"
                    className={`${styles.procRow} ${styles.procSummary}`}
                    aria-expanded={stepsExpanded}
                    onClick={() =>
                      setStepsOverrides((prev) => ({
                        ...prev,
                        [item.id]: !stepsExpanded,
                      }))
                    }
                  >
                    <span className={styles.leadBox}>
                      <ChevronRightIcon
                        style={{
                          transform: stepsExpanded ? 'rotate(90deg)' : undefined,
                        }}
                      />
                    </span>
                    <span className={groupRunning ? 'shimmer' : undefined}>
                      {item.steps.length === 1 ? '1 step' : `${item.steps.length} steps`}
                      {groupRunning && workingMessage ? ` · ${workingMessage}` : ''}
                    </span>
                  </button>

                  {stepsExpanded && (
                    <div className={styles.procList}>
                      {item.steps.map((step) => {
                        const showDetail = Boolean(openStepDetail[step.id]);
                        const hasExpandable = Boolean(step.editDiff || step.detail);
                        return (
                          <div key={step.id}>
                            <button
                              type="button"
                              className={styles.procRow}
                              onClick={() => {
                                if (hasExpandable) {
                                  setOpenStepDetail((prev) => ({
                                    ...prev,
                                    [step.id]: !prev[step.id],
                                  }));
                                } else if (step.fileHint) {
                                  onOpenFile(step.fileHint);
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
                                  <ChevronRightIcon
                                    style={{
                                      transform: showDetail ? 'rotate(90deg)' : undefined,
                                    }}
                                  />
                                </span>
                              </span>
                              <span
                                className={`${styles.procText} ${step.running ? 'shimmer' : ''}`}
                              >
                                {step.label}
                              </span>
                            </button>
                            {showDetail && step.editDiff ? (
                              <div className={styles.inlineDiff}>
                                <div className={styles.inlineDiffHead}>
                                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {step.editDiff.filePath || step.toolName}
                                    {' · '}
                                    <span style={{ color: 'var(--red)' }}>-{step.editDiff.oldLines.length}</span>
                                    {' '}
                                    <span style={{ color: 'var(--green)' }}>+{step.editDiff.newLines.length}</span>
                                  </span>
                                  {step.fileHint && (
                                    <button
                                      type="button"
                                      className="dsh-chip"
                                      style={{ height: 20, fontSize: 10.5, padding: '0 6px' }}
                                      onClick={() => onOpenFile(step.fileHint!)}
                                    >
                                      Open
                                    </button>
                                  )}
                                </div>
                                <div className={`${styles.inlineDiffBody} dsh-scroll`}>
                                  {step.editDiff.oldLines.map((line, li) => (
                                    <div
                                      key={`d-${li}`}
                                      className={`${styles.inlineDiffLine} ${styles.inlineDiffDel}`}
                                      dangerouslySetInnerHTML={{
                                        __html: `- ${highlightLineByPath(step.editDiff?.filePath, line)}`,
                                      }}
                                    />
                                  ))}
                                  {step.editDiff.newLines.map((line, li) => (
                                    <div
                                      key={`a-${li}`}
                                      className={`${styles.inlineDiffLine} ${styles.inlineDiffAdd}`}
                                      dangerouslySetInnerHTML={{
                                        __html: `+ ${highlightLineByPath(step.editDiff?.filePath, line)}`,
                                      }}
                                    />
                                  ))}
                                </div>
                              </div>
                            ) : showDetail && step.detail ? (
                              <pre className={`${styles.procDetail} dsh-scroll`}>
                                {step.detail}
                              </pre>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            }

            const html = renderedTextMap.get(item.id);
            if (!html) return null;
            return (
              <div
                key={item.id}
                className="dsh-markdown"
                onClick={onMarkdownClick}
                dangerouslySetInnerHTML={{ __html: html }}
              />
            );
          })}

          {turn.running && turn.items.length === 0 && (
            <div className={styles.pigRow}>
              <WalkingPig />
              <span className="shimmer">{workingMessage || 'µPi is working…'}</span>
            </div>
          )}

          {!turn.running && turn.assistantMarkdown && (
            <div className={styles.msgActions}>
              <button
                type="button"
                className={styles.msgActionBtn}
                title="Copy response"
                onClick={() => triggerCopy('assistant', turn.assistantMarkdown)}
              >
                {copiedRole === 'assistant' ? <CheckIcon size={11.5} /> : <CopyIcon size={11.5} />}
                <span>{copiedRole === 'assistant' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {turn.forkHandoffs?.map((handoff) => (
        <div
          key={handoff.id}
          className={styles.forkHandoffDivider}
          title={
            handoff.sourceBranch
              ? `Forked from ${handoff.sourceBranch} to ${handoff.targetBranch}`
              : `Forked to ${handoff.targetBranch}`
          }
        >
          <span className={styles.forkHandoffPill}>
            <GitForkIcon size={12} />
            <span>Forked to {handoff.targetBranch}</span>
          </span>
        </div>
      ))}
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
  { name: 'new', description: 'Start a new session in this workspace', source: 'builtin' },
];

interface ChatComposerProps {
  sessionId: string;
  workspaceId?: string | null;
  worktreePath?: string;
  cwd: string;
  readOnly: boolean;
  cwdMissing?: boolean;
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
  onNewSession?: () => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onReloadModels: () => void;
  onManageProviders: () => void;
  onOpenHostModal: () => void;
  onWorkflowAction: (action: string, payload?: Record<string, unknown>) => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
  externalDroppedFiles?: { seq: number; files: File[] } | null;
}

const ChatComposer: React.FC<ChatComposerProps> = memo(({
  sessionId,
  workspaceId,
  worktreePath,
  cwd,
  readOnly,
  cwdMissing,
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
  onNewSession,
  onSelectModel,
  onSelectThinking,
  onReloadModels,
  onManageProviders,
  onOpenHostModal,
  onWorkflowAction,
  onToast,
  externalDroppedFiles,
}) => {
  const [draft, setDraft] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [fileAttachments, setFileAttachments] = useState<FileAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [queueMode, setQueueMode] = useState<'steer' | 'followUp'>('steer');
  const [slashForceOpen, setSlashForceOpen] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionIdx, setMentionIdx] = useState(0);
  const syncTimerRef = useRef<number>(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft('');
    setImages([]);
    setFileAttachments([]);
    setSlashForceOpen(false);
    setSlashIdx(0);
    setMentionDismissedAt(null);
    setMentionFiles([]);
    setMentionIdx(0);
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
      requestAnimationFrame(() => textareaRef.current?.focus());
    } else if (externalDraft.mode === 'paste') {
      setDraft((prev) => prev + externalDraft.text);
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [externalDraft]);

  useEffect(() => {
    return () => window.clearTimeout(syncTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 48), 220);
    el.style.height = `${nextHeight}px`;
  }, [draft]);

  const addDroppedFiles = useCallback(
    async (files: Iterable<File>) => {
      if (readOnly) return;
      const existingImgBytes = images.reduce((acc, img) => acc + Math.ceil((img.data.length * 3) / 4), 0);
      const existingTextBytes = fileAttachments.reduce((acc, f) => acc + f.size, 0);
      const { images: nextImgs, files: nextFiles, errors } = await filesToMixedAttachments(
        files,
        existingImgBytes,
        existingTextBytes,
      );
      if (nextImgs.length > 0) {
        setImages((prev) => [...prev, ...nextImgs]);
      }
      if (nextFiles.length > 0) {
        setFileAttachments((prev) => [...prev, ...nextFiles]);
      }
      if (errors.length > 0) {
        onToast(errors[0], 'warning');
      }
    },
    [readOnly, images, fileAttachments, onToast],
  );

  useEffect(() => {
    if (!externalDroppedFiles || externalDroppedFiles.files.length === 0) return;
    void addDroppedFiles(externalDroppedFiles.files);
  }, [externalDroppedFiles]);

  const handleDraftChange = (next: string) => {
    setDraft(next);
    setSlashIdx(0);
    setMentionIdx(0);
    setMentionDismissedAt(null);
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

  const mentionToken = useMemo(() => {
    if (slashOpen || readOnly || !workspaceId) return null;
    const m = /(?:^|\s)@([^\s@]*)$/.exec(draft);
    if (!m) return null;
    const start = draft.length - m[1].length - 1;
    if (mentionDismissedAt === start) return null;
    return { start, query: m[1] };
  }, [draft, slashOpen, readOnly, workspaceId, mentionDismissedAt]);

  useEffect(() => {
    if (!mentionToken || !workspaceId) {
      setMentionFiles([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .workspaceFiles(workspaceId, mentionToken.query, worktreePath, 20)
        .then((res) => {
          if (!cancelled) {
            setMentionFiles(res.files ?? []);
            setMentionIdx(0);
          }
        })
        .catch(() => {
          if (!cancelled) setMentionFiles([]);
        });
    }, mentionToken.query ? 70 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionToken?.query, mentionToken !== null, workspaceId, worktreePath]);

  const mentionOpen = !slashOpen && mentionToken !== null && mentionFiles.length > 0;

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
    textareaRef.current?.focus();
  };

  const applyMentionFile = (filePath: string) => {
    if (!mentionToken) return;
    const next = `${draft.slice(0, mentionToken.start)}@${filePath} `;
    setDraft(next);
    setMentionFiles([]);
    setMentionIdx(0);
    onSyncDraft(next);
    textareaRef.current?.focus();
  };

  const triggerAtMention = () => {
    if (readOnly || !workspaceId) return;
    setSlashForceOpen(false);
    setMentionDismissedAt(null);
    const needsSpace = draft.length > 0 && !/\s$/.test(draft);
    const next = `${draft}${needsSpace ? ' ' : ''}@`;
    setDraft(next);
    onSyncDraft(next);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleSubmit = () => {
    const refPrefix = composerRefs.length > 0 ? composerRefs.map((r) => `@${r}`).join(' ') + '\n' : '';
    const fileBlock = formatFileAttachmentsBlock(fileAttachments);
    const full = [refPrefix + draft, fileBlock].map((s) => s.trim()).filter(Boolean).join('\n\n');
    const imagesPayload: ImagePayload[] | undefined =
      images.length > 0 ? images.map(({ data, mimeType }) => ({ data, mimeType })) : undefined;
    if ((!full && !imagesPayload) || readOnly) return;

    window.clearTimeout(syncTimerRef.current);
    setDraft('');
    setImages([]);
    setFileAttachments([]);
    setSlashForceOpen(false);
    setMentionFiles([]);
    onSyncDraft('');

    if (!imagesPayload && fileAttachments.length === 0 && /^\/new$/i.test(full) && onNewSession) {
      onNewSession();
      return;
    }

    if (!running && !imagesPayload && fileAttachments.length === 0 && /^\/compact(?:\s+.*)?$/i.test(full)) {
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

  const hasContent = Boolean(draft.trim() || composerRefs.length > 0 || images.length > 0 || fileAttachments.length > 0);

  return (
    <div
      className={styles.composerCard}
      data-drag-over={String(dragOver)}
      onDragOver={(e) => {
        if (readOnly) return;
        if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={() => {
        setDragOver(false);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,text/*,.md,.json,.yaml,.yml,.toml,.log,.diff,.patch,.go,.ts,.tsx,.js,.jsx,.py,.rs,.c,.h,.cpp,.java,.sh,.sql,.html,.css"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : [];
          if (files.length > 0) void addDroppedFiles(files);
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

      {mentionOpen && (
        <div className={`${styles.slashPopover} dsh-scroll`} role="listbox" aria-label="Mention file">
          {mentionFiles.map((filePath, idx) => {
            const slash = filePath.lastIndexOf('/');
            const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
            const dir = slash >= 0 ? filePath.slice(0, slash) : '';
            return (
              <button
                key={filePath}
                type="button"
                className={styles.slashItem}
                data-active={String(idx === mentionIdx)}
                onMouseEnter={() => setMentionIdx(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyMentionFile(filePath);
                }}
              >
                <span style={{ color: 'var(--ink-tertiary)', display: 'inline-flex', flex: 'none' }}>
                  <FileIcon size={12.5} />
                </span>
                <span className="mono" style={{ fontWeight: 500, color: 'var(--ink-primary)', flex: 'none' }}>
                  {base}
                </span>
                {dir && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 11,
                      color: 'var(--ink-caption)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      flex: 1,
                    }}
                  >
                    {dir}
                  </span>
                )}
              </button>
            );
          })}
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

      {(images.length > 0 || fileAttachments.length > 0) && (
        <div style={{ padding: '0 14px' }}>
          <ImageAttachmentsBar
            attachments={images}
            onRemove={(id) => setImages((prev) => prev.filter((x) => x.id !== id))}
            files={fileAttachments}
            onRemoveFile={(id) => setFileAttachments((prev) => prev.filter((f) => f.id !== id))}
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
          cwdMissing
            ? 'Directory no longer exists — fork to continue in a new worktree…'
            : readOnly
              ? 'Session active in upi CLI — click "Take over" above…'
              : running
                ? queueMode === 'followUp'
                  ? 'Queue follow-up (runs after this turn, Enter)…'
                  : 'Send steering message while running (Enter)…'
                : 'Describe a task, @ to mention files, or / for commands…'
        }
        onChange={(e) => handleDraftChange(e.target.value)}
        onPaste={(e) => {
          const files = extractClipboardImages(e.clipboardData);
          if (files.length > 0) {
            if (!e.clipboardData?.getData('text/plain')) {
              e.preventDefault();
            }
            void addDroppedFiles(files);
          }
        }}
        onKeyDown={(e) => {
          if (mentionOpen) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setMentionIdx((i) => (i + 1) % mentionFiles.length);
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setMentionIdx((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
              return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
              e.preventDefault();
              applyMentionFile(mentionFiles[mentionIdx] ?? mentionFiles[0]);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setMentionDismissedAt(mentionToken?.start ?? null);
              return;
            }
          }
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
          {workspaceId && (
            <button
              type="button"
              className="dsh-chip mono"
              disabled={readOnly}
              data-on={String(mentionOpen)}
              title="Mention workspace file (@)"
              onClick={triggerAtMention}
            >
              @
            </button>
          )}
          {branch && (
            <button
              type="button"
              className="dsh-chip"
              data-on={String(Boolean(worktreePath) || branch.startsWith('wt/'))}
              title={`${branch} · ${cwd}`}
              onClick={onOpenHostModal}
            >
              <span className={styles.branchChipText}>
                {branch}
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
  workspaceId,
  worktreePath,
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
  onNewSession,
  onToggleSearch,
  onTakeover,
  onSelectModel,
  onSelectThinking,
  onToggleChecks,
  onToggleAutoApprove,
  onReloadModels,
  onManageProviders,
  onOpenRight,
  onOpenHostModal,
  onForkSession,
  onUIResponse,
  onWorkflowAction,
  onToast,
}) => {
  const [activeTurnIdx, setActiveTurnIdx] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCursor, setSearchCursor] = useState(0);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [windowDragOver, setWindowDragOver] = useState(false);
  const [droppedBatch, setDroppedBatch] = useState<{ seq: number; files: File[] } | null>(null);
  const droppedSeqRef = useRef(0);
  const [localDraft, setLocalDraft] = useState<ExternalDraftUpdate | null>(null);
  const localDraftSeqRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const scrollRafRef = useRef<number>(0);
  const turnRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const prevSettledTurnsRef = useRef<DisplayTurn[]>([]);

  const settledTurns = useMemo(() => {
    const built = buildSettledTurns(session.messages ?? []);
    const prev = prevSettledTurnsRef.current;
    // Reuse previous DisplayTurn references for unchanged earlier turns so React.memo(TurnItem)
    // completely skips reconciling them on message_end, ui_request, or agent_settled.
    const stabilized = built.map((next, idx) => {
      const old = prev[idx];
      if (!old) return next;
      if (
        old.id === next.id &&
        old.index === next.index &&
        old.userText === next.userText &&
        old.userImages.length === next.userImages.length &&
        old.assistantMarkdown === next.assistantMarkdown &&
        old.stopReason === next.stopReason &&
        old.errorMessage === next.errorMessage &&
        old.running === next.running &&
        old.thinkingLive === next.thinkingLive &&
        (old.forkHandoffs?.length ?? 0) === (next.forkHandoffs?.length ?? 0) &&
        old.items.length === next.items.length &&
        (old.items.length === 0 ||
          (() => {
            const a = old.items[old.items.length - 1];
            const b = next.items[next.items.length - 1];
            if (a.kind !== b.kind || a.id !== b.id) return false;
            if (a.kind === 'thinking' && b.kind === 'thinking') return a.text === b.text;
            if (a.kind === 'text' && b.kind === 'text') return a.markdown === b.markdown;
            if (a.kind === 'tools' && b.kind === 'tools') {
              if (a.steps.length !== b.steps.length) return false;
              const sa = a.steps[a.steps.length - 1];
              const sb = b.steps[b.steps.length - 1];
              return sa.id === sb.id && sa.detail === sb.detail && sa.isError === sb.isError;
            }
            return true;
          })())
      ) {
        return old;
      }
      return next;
    });
    prevSettledTurnsRef.current = stabilized;
    return stabilized;
  }, [session.messages]);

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
    setScrolledUp(false);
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
    setScrolledUp(true);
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
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    pinnedToBottomRef.current = atBottom;
    setScrolledUp(!atBottom);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    pinnedToBottomRef.current = true;
    setScrolledUp(false);
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  }, []);

  const handleCopyText = useCallback(
    (text: string) => {
      if (!navigator.clipboard?.writeText) return;
      void navigator.clipboard.writeText(text).catch(() => {
        onToast('Clipboard write failed', 'error');
      });
    },
    [onToast],
  );

  const handleReusePrompt = useCallback((text: string) => {
    localDraftSeqRef.current += 1;
    setLocalDraft({ seq: localDraftSeqRef.current, mode: 'set', text });
  }, []);

  const mergedExternalDraft = useMemo(() => {
    if (!externalDraft) return localDraft;
    if (!localDraft) return externalDraft;
    return externalDraft.seq >= localDraft.seq ? externalDraft : localDraft;
  }, [externalDraft, localDraft]);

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
    setScrolledUp(idx !== turns.length - 1);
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
  const ctxPercent =
    session.contextUsage?.percent !== undefined
      ? Math.max(0, Math.min(100, session.contextUsage.percent))
      : tokensUsed !== undefined && contextWin && contextWin > 0
        ? Math.max(0, Math.min(100, (tokensUsed / contextWin) * 100))
        : undefined;
  const sessionCost = session.stats?.cost;

  const isCwdMissing = Boolean(session.cwdMissing || session.readOnlyReason === 'cwd_missing');
  const isReadOnly = Boolean(session.readOnly || isCwdMissing);

  const lastSettled = settledTurns[settledTurns.length - 1];
  const retryableTurn =
    !session.running &&
    !isReadOnly &&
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
    <div
      className={styles.chatWrap}
      onDragOver={(e) => {
        if (isReadOnly) return;
        if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
          e.preventDefault();
          setWindowDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setWindowDragOver(false);
        }
      }}
      onDrop={(e) => {
        setWindowDragOver(false);
        if (isReadOnly) return;
        const files = extractDroppedFiles(e.dataTransfer);
        if (files.length > 0) {
          e.preventDefault();
          droppedSeqRef.current += 1;
          setDroppedBatch({ seq: droppedSeqRef.current, files });
        }
      }}
    >
      {windowDragOver && (
        <div className={styles.dropOverlay} role="status" aria-live="polite">
          <div className={styles.dropOverlayBox}>
            <span className={styles.dropOverlayTitle}>Drop files to attach</span>
            <span className={styles.dropOverlaySub}>Images (PNG, JPEG, WebP, GIF) or text/code files</span>
          </div>
        </div>
      )}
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
              title={`${branch} · ${session.cwd}`}
              onClick={onOpenHostModal}
            >
              {branch}
            </button>
          )}
          {onForkSession && (
            <button
              type="button"
              className="dsh-chip"
              style={{ height: 22, padding: '0 7px', fontSize: 11.5 }}
              disabled={session.running}
              title={session.running ? 'Cannot fork while session is running' : 'Fork session into worktree…'}
              onClick={() => onForkSession()}
            >
              <GitForkIcon size={12} />
              <span>Fork</span>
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

      {isCwdMissing ? (
        <div className={styles.readOnlyBanner}>
          <span>Worktree / directory no longer exists — read-only</span>
          {onForkSession && (
            <button
              type="button"
              className={`dsh-primary-btn ${styles.readOnlyBannerBtn}`}
              onClick={() => onForkSession()}
            >
              Fork to new worktree…
            </button>
          )}
        </div>
      ) : session.readOnly ? (
        <div className={styles.readOnlyBanner}>
          <span>Active in upi CLI — read-only (live updates via fsnotify)</span>
          <button
            type="button"
            className={`dsh-primary-btn ${styles.readOnlyBannerBtn}`}
            onClick={onTakeover}
          >
            Take over
          </button>
        </div>
      ) : null}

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
              readOnly={isReadOnly}
              collapseThinkingDefault={collapseThinkingDefault}
              thinkingDurationSec={turnThinkingSec[turn.index]}
              workingMessage={turn.running ? session.ui?.workingMessage : undefined}
              searchMatch={searchMatchSet.has(idx)}
              searchCurrent={idx === currentSearchTurnIdx}
              setRef={setTurnRef}
              onOpenFile={handleOpenFile}
              onCopyText={handleCopyText}
              onReusePrompt={handleReusePrompt}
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
        {scrolledUp && turns.length > 0 && (
          <button
            type="button"
            className={styles.scrollBottomBtn}
            title="Scroll to latest message"
            aria-label="Scroll to bottom"
            onClick={scrollToBottom}
          >
            <ArrowDownIcon size={14} />
          </button>
        )}
        <div className={styles.composerInner}>
          <ExtensionUIDock ui={session.ui} placement="aboveEditor" onRespond={onUIResponse} />

          {session.workflow?.steps && session.workflow.steps.length > 0 && (
            <div className={styles.queueStrip} aria-label="Live steps">
              {session.workflow.steps.map((st, i) => (
                <div key={`step-${i}`} className={styles.queueRow}>
                  <span className={styles.queueBadge}>
                    {st.status === 'done'
                      ? '✓'
                      : st.status === 'in_progress'
                        ? '…'
                        : st.status === 'failed'
                          ? '✗'
                          : st.status === 'skipped'
                            ? '–'
                            : '○'}
                  </span>
                  <span className={styles.queueText} title={st.title}>
                    {st.title}
                  </span>
                </div>
              ))}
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
            workspaceId={workspaceId}
            worktreePath={worktreePath}
            cwd={session.cwd}
            readOnly={isReadOnly}
            cwdMissing={isCwdMissing}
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
            externalDraft={mergedExternalDraft}
            focusSeq={composerFocusSeq}
            onSyncDraft={onSyncDraft}
            onRemoveRef={onRemoveRef}
            onSend={onSend}
            onSteer={onSteer}
            onFollowUp={onFollowUp}
            onAbort={onAbort}
            onCompact={onCompact}
            onNewSession={onNewSession}
            onSelectModel={onSelectModel}
            onSelectThinking={onSelectThinking}
            onReloadModels={onReloadModels}
            onManageProviders={onManageProviders}
            onOpenHostModal={onOpenHostModal}
            onWorkflowAction={onWorkflowAction}
            onToast={onToast}
            externalDroppedFiles={droppedBatch}
          />

          <ExtensionUIDock ui={session.ui} placement="belowEditor" onRespond={onUIResponse} />

          {/* Bottom centered stats & extension SetStatus dock */}
          <div className={styles.statsDock}>
            <span>{turns.length} {turns.length === 1 ? 'Turn' : 'Turns'}</span>
            {tokensUsed !== undefined && contextWin ? (
              <>
                <span>·</span>
                <span
                  className={styles.ctxMeterWrap}
                  title={
                    ctxPercent !== undefined
                      ? `Context usage: ${Math.round(ctxPercent)}%${
                          session.compactionThreshold && session.compactionThreshold > 0
                            ? ` · Auto-compact at ${Math.round(session.compactionThreshold / 1000)}k`
                            : ''
                        }`
                      : undefined
                  }
                >
                  {ctxPercent !== undefined && (
                    <span className={styles.ctxBar} aria-hidden="true">
                      <span
                        className={styles.ctxBarFill}
                        style={{
                          width: `${Math.max(4, Math.round(ctxPercent))}%`,
                          background:
                            ctxPercent >= 85
                              ? 'var(--red)'
                              : ctxPercent >= 65
                                ? 'var(--amber)'
                                : 'var(--green)',
                        }}
                      />
                    </span>
                  )}
                  <span>
                    {Math.round(tokensUsed / 1000)}k / {Math.round(contextWin / 1000)}k
                  </span>
                </span>
              </>
            ) : null}
            {sessionCost !== undefined && sessionCost > 0 && (
              <>
                <span>·</span>
                <span className="mono" title={`Estimated session cost: $${sessionCost.toFixed(4)}`}>
                  ${sessionCost >= 0.01 ? sessionCost.toFixed(2) : sessionCost.toFixed(3)}
                </span>
              </>
            )}
            {(compacting || (!session.running && !isReadOnly && turns.length > 0)) && (
              <>
                <span>·</span>
                <button
                  type="button"
                  className={styles.statsActionBtn}
                  disabled={compacting || session.running || isReadOnly}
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
                  disabled={isReadOnly}
                  aria-pressed={checksEnabledNow}
                  style={{
                    color: checksEnabledNow ? undefined : 'var(--ink-caption)',
                  }}
                  title={
                    isReadOnly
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
                {onToggleAutoApprove && (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      className={styles.statsActionBtn}
                      disabled={isReadOnly}
                      aria-pressed={Boolean(session.ui?.autoApprove)}
                      style={{
                        color: session.ui?.autoApprove ? 'var(--amber)' : 'var(--ink-caption)',
                      }}
                      title={
                        isReadOnly
                          ? 'Session is read-only'
                          : session.ui?.autoApprove
                            ? 'Disable auto-approve for confirmation prompts in this session'
                            : 'Auto-approve confirmation prompts in this session'
                      }
                      onClick={() => onToggleAutoApprove(!session.ui?.autoApprove)}
                    >
                      <span>
                        {session.ui?.autoApprove ? 'Auto-approve on' : 'Auto-approve off'}
                      </span>
                    </button>
                  </>
                )}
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
