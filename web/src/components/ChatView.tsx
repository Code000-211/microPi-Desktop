import React, { useEffect, useMemo, useRef, useState } from 'react';
import { renderMarkdown } from '../lib/markdown';
import type {
  AgentMessage,
  ContentBlock,
  DiffFile,
  ModelSummary,
  RightTab,
  SessionDetail,
  UIResponse,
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
import styles from './Chat.module.css';

export interface ActiveToolState {
  toolCallId: string;
  toolName: string;
  toolLabel?: string;
  argsText?: string;
  partialText?: string;
}

interface ChatViewProps {
  session: SessionDetail;
  workspaceName: string;
  branch: string;
  diffFiles: DiffFile[];
  models: ModelSummary[];
  streamingText: string;
  streamingThinking: string;
  activeTools: ActiveToolState[];
  composerRefs: string[];
  composerDraft: string;
  collapseThinkingDefault: boolean;
  onComposerDraftChange: (text: string) => void;
  onRemoveRef: (ref: string) => void;
  onSend: (text: string) => void;
  onSteer: (text: string) => void;
  onAbort: () => void;
  onTakeover: () => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onOpenRight: (tab: RightTab, filePath?: string) => void;
  onOpenHostModal: () => void;
  onUIResponse: (resp: UIResponse) => void;
}

interface ProcessStep {
  id: string;
  kind: 'thinking' | 'tool';
  label: string;
  toolName?: string;
  detail?: string;
  running?: boolean;
  isError?: boolean;
  fileHint?: string;
}

interface DisplayTurn {
  id: string;
  userText: string;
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

function buildTurns(
  messages: AgentMessage[],
  streamingText: string,
  streamingThinking: string,
  activeTools: ActiveToolState[],
  running: boolean,
): DisplayTurn[] {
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
      cur = {
        id: `turn-${turns.length}`,
        userText: extractPlainText(m.content),
        steps: [],
        assistantMarkdown: '',
      };
      turns.push(cur);
      continue;
    }
    if (m.role === 'assistant') {
      if (!cur) {
        cur = { id: `turn-${turns.length}`, userText: '', steps: [], assistantMarkdown: '' };
        turns.push(cur);
      }
      if (typeof m.content === 'string') {
        cur.assistantMarkdown = [cur.assistantMarkdown, m.content].filter(Boolean).join('\n\n');
      } else if (Array.isArray(m.content)) {
        for (let bi = 0; bi < m.content.length; bi++) {
          const b = m.content[bi];
          if (b.type === 'thinking' && b.thinking) {
            cur.steps.push({
              id: `think-${i}-${bi}`,
              kind: 'thinking',
              label: 'Überlegung',
              detail: b.thinking,
            });
          } else if (b.type === 'toolCall' && b.name) {
            const { label, fileHint } = summarizeToolArgs(b.name, b.arguments);
            const res = b.id ? resultMap.get(b.id) : undefined;
            const argStr = b.arguments ? JSON.stringify(b.arguments, null, 2) : '';
            const detail = [argStr, res?.text].filter(Boolean).join('\n\n---\n\n');
            cur.steps.push({
              id: b.id ?? `tool-${i}-${bi}`,
              kind: 'tool',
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

  if (running || streamingText || streamingThinking || activeTools.length > 0) {
    if (!cur) {
      cur = { id: 'turn-live', userText: '', steps: [], assistantMarkdown: '', running: true };
      turns.push(cur);
    } else {
      cur.running = true;
    }
    if (streamingThinking) {
      cur.steps.push({
        id: 'live-thinking',
        kind: 'thinking',
        label: 'Denkt nach…',
        detail: streamingThinking,
        running: true,
      });
    }
    for (const t of activeTools) {
      cur.steps.push({
        id: `live-${t.toolCallId}`,
        kind: 'tool',
        toolName: t.toolName,
        label: t.toolLabel || `${t.toolName} läuft…`,
        detail: [t.argsText, t.partialText].filter(Boolean).join('\n\n'),
        running: true,
      });
    }
    if (streamingText) {
      cur.assistantMarkdown = [cur.assistantMarkdown, streamingText].filter(Boolean).join('\n\n');
    }
  }

  return turns;
}

function iconForStep(step: ProcessStep): React.ReactNode {
  const n = (step.toolName ?? '').toLowerCase();
  if (n === 'edit' || n === 'write') return <EditIcon />;
  if (n === 'bash' || n === 'wait') return <TerminalIcon />;
  if (n.includes('search') || n === 'grep' || n === 'find' || n === 'read') return <SearchIcon />;
  if (!step.running && !step.isError && step.kind === 'tool') {
    return <CheckIcon />;
  }
  return <SearchIcon />;
}

export const ChatView: React.FC<ChatViewProps> = ({
  session,
  workspaceName,
  branch,
  diffFiles,
  models,
  streamingText,
  streamingThinking,
  activeTools,
  composerRefs,
  composerDraft,
  collapseThinkingDefault,
  onComposerDraftChange,
  onRemoveRef,
  onSend,
  onSteer,
  onAbort,
  onTakeover,
  onSelectModel,
  onSelectThinking,
  onOpenRight,
  onOpenHostModal,
  onUIResponse,
}) => {
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [openStepDetail, setOpenStepDetail] = useState<Record<string, boolean>>({});
  const [activeTurnIdx, setActiveTurnIdx] = useState(0);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const turnRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const turns = useMemo(
    () =>
      buildTurns(
        session.messages ?? [],
        streamingText,
        streamingThinking,
        activeTools,
        session.running,
      ),
    [session.messages, streamingText, streamingThinking, activeTools, session.running],
  );

  useEffect(() => {
    setActiveTurnIdx(Math.max(0, turns.length - 1));
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [turns.length, streamingText, activeTools.length]);

  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const f of diffFiles) {
      added += f.added;
      removed += f.removed;
    }
    return { added, removed };
  }, [diffFiles]);

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    const list = q
      ? models.filter(
          (m) =>
            m.id.toLowerCase().includes(q) ||
            m.name.toLowerCase().includes(q) ||
            m.provider.toLowerCase().includes(q),
        )
      : models;
    return [...list]
      .sort((a, b) => Number(b.available) - Number(a.available))
      .slice(0, 60);
  }, [models, modelFilter]);

  const handleSubmit = () => {
    const refPrefix = composerRefs.length > 0 ? composerRefs.map((r) => `@${r}`).join(' ') + '\n' : '';
    const full = (refPrefix + composerDraft).trim();
    if (!full || session.readOnly) return;
    if (session.running) {
      onSteer(full);
    } else {
      onSend(full);
    }
  };

  const handleMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-file-ref]');
    if (!target) return;
    e.preventDefault();
    const file = target.dataset.fileRef;
    if (file) {
      const inDiff = diffFiles.some((f) => f.path === file);
      onOpenRight(inDiff ? 'diff' : 'files', file);
    }
  };

  const scrollToTurn = (id: string, idx: number) => {
    setActiveTurnIdx(idx);
    turnRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const thinkingLevels = session.availableThinkingLevels?.length
    ? session.availableThinkingLevels
    : ['off', 'minimal', 'low', 'medium', 'high'];

  const cycleThinking = () => {
    const cur = session.thinkingLevel ?? 'medium';
    const idx = thinkingLevels.indexOf(cur);
    const next = thinkingLevels[(idx + 1) % thinkingLevels.length];
    onSelectThinking(next);
  };

  const displayTitle = session.ui?.title || session.name || 'Neue Session';
  const statusEntries = Object.entries(session.ui?.statuses ?? {});
  const tokensUsed = session.contextUsage?.tokens;
  const contextWin = session.contextUsage?.contextWindow;

  return (
    <div className={styles.chatWrap}>
      {/* 68px hairline-aligned header */}
      <div className={styles.chatHeader}>
        <div className={styles.headerTop}>
          <div className={styles.breadcrumb}>
            <span className={styles.crumbMuted}>{workspaceName || 'Session'}</span>
            <span style={{ color: 'var(--ink-caption)' }}>/</span>
            <span className={styles.crumbTitle}>{displayTitle}</span>
          </div>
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
        </div>
        <div className={styles.headerBottom}>
          <div className={styles.viewTabs}>
            <button type="button" className={styles.viewTab} data-active="true">
              Chat
            </button>
            <button
              type="button"
              className={styles.viewTab}
              onClick={() => onOpenRight('diff')}
            >
              Änderungen{diffFiles.length > 0 ? ` (${diffFiles.length})` : ''}
            </button>
            <button
              type="button"
              className={styles.viewTab}
              onClick={() => onOpenRight('jobs')}
            >
              Checks & Jobs
            </button>
          </div>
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
      <div ref={scrollRef} className={`${styles.scrollArea} dsh-scroll`}>
        <div className={styles.thread}>
          {turns.length === 0 && (
            <div style={{ textAlign: 'center', color: 'var(--ink-tertiary)', fontSize: 12.5, paddingTop: 48 }}>
              Bereit. Schreibe unten eine Aufgabe an µPi.
            </div>
          )}

          {turns.map((turn) => {
            const expanded =
              openGroups[turn.id] !== undefined
                ? openGroups[turn.id]
                : turn.running || !collapseThinkingDefault;
            return (
              <div
                key={turn.id}
                ref={(el) => {
                  turnRefs.current[turn.id] = el;
                }}
                style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
              >
                {turn.userText && (
                  <div className={styles.userRow}>
                    <div className={styles.userBubble}>{turn.userText}</div>
                  </div>
                )}

                {(turn.steps.length > 0 || turn.assistantMarkdown || turn.running) && (
                  <div className={styles.assistantBlock}>
                    {turn.steps.length > 0 && (
                      <div className={styles.procWrap}>
                        <button
                          type="button"
                          className={`${styles.procRow} ${styles.procSummary}`}
                          onClick={() =>
                            setOpenGroups((prev) => ({ ...prev, [turn.id]: !expanded }))
                          }
                        >
                          <span className={styles.leadBox}>
                            <ChevronRightIcon
                              style={{
                                transform: expanded ? 'rotate(90deg)' : undefined,
                                transition: 'transform 120ms ease',
                              }}
                            />
                          </span>
                          <span className={turn.running ? 'shimmer' : undefined}>
                            {turn.steps.length === 1
                              ? '1 Schritt'
                              : `${turn.steps.length} Schritte`}
                            {turn.running && session.ui?.workingMessage
                              ? ` · ${session.ui.workingMessage}`
                              : ''}
                          </span>
                        </button>

                        {expanded && (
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
                                        onOpenRight('files', step.fileHint);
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
                                            : step.kind === 'tool' && !step.running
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

                    {turn.running && turn.steps.length === 0 && !turn.assistantMarkdown && (
                      <div className={styles.procRow}>
                        <span className="shimmer">
                          {session.ui?.workingMessage || 'µPi arbeitet…'}
                        </span>
                      </div>
                    )}

                    {turn.assistantMarkdown && (
                      <div
                        className={styles.markdown}
                        onClick={handleMarkdownClick}
                        dangerouslySetInnerHTML={{ __html: renderMarkdown(turn.assistantMarkdown) }}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 36px scroll-fade composer seat + Extension UI Dock */}
      <div className={styles.composerSeat}>
        <div className={styles.composerInner}>
          <ExtensionUIDock ui={session.ui} placement="aboveEditor" onRespond={onUIResponse} />

          <div className={styles.composerCard}>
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
              className={styles.textarea}
              rows={2}
              value={composerDraft}
              disabled={session.readOnly}
              placeholder={
                session.readOnly
                  ? 'Session im upi-CLI aktiv — oben auf „Übernehmen“ klicken…'
                  : session.running
                    ? 'Steer-Nachricht während des Laufs senden (Enter)…'
                    : 'Aufgabe an µPi schreiben, oder rechts auf eine Diff-Zeile klicken…'
              }
              onChange={(e) => onComposerDraftChange(e.target.value)}
              onKeyDown={(e) => {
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
                  disabled={session.readOnly}
                  onClick={cycleThinking}
                  title="Thinking-Tiefe wechseln"
                >
                  <span>Thinking: {session.thinkingLevel ?? 'medium'}</span>
                </button>
              </div>

              <div className={styles.barGroup}>
                <button
                  type="button"
                  className="dsh-chip"
                  disabled={session.readOnly}
                  onClick={() => setModelPopoverOpen((v) => !v)}
                >
                  <span>{session.model?.name || session.model?.id || 'Modell wählen'}</span>
                </button>

                {modelPopoverOpen && (
                  <div className={`${styles.popover} dsh-scroll`}>
                    <div style={{ padding: '2px 4px 6px' }}>
                      <input
                        type="text"
                        className="dsh-input"
                        style={{ width: '100%' }}
                        placeholder="Modell suchen…"
                        value={modelFilter}
                        autoFocus
                        onChange={(e) => setModelFilter(e.target.value)}
                      />
                    </div>
                    {filteredModels.map((m) => {
                      const active =
                        session.model?.provider === m.provider && session.model?.id === m.id;
                      return (
                        <button
                          key={`${m.provider}/${m.id}`}
                          type="button"
                          className={styles.popoverItem}
                          data-active={String(active)}
                          onClick={() => {
                            setModelPopoverOpen(false);
                            setModelFilter('');
                            onSelectModel(m.provider, m.id);
                          }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {m.name}
                          </span>
                          <span className="mono" style={{ fontSize: 10.5, color: m.available ? 'var(--green)' : 'var(--ink-caption)' }}>
                            {m.provider}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {session.running && !composerDraft.trim() ? (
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
                    disabled={session.readOnly || (!composerDraft.trim() && composerRefs.length === 0)}
                    title={session.running ? 'Steer senden' : 'Senden (Enter)'}
                    onClick={handleSubmit}
                  >
                    <ArrowUpIcon />
                  </button>
                )}
              </div>
            </div>
          </div>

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
};
