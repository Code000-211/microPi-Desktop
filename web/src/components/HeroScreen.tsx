import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { api, normPath } from '../lib/api';
import {
  extractClipboardImages,
  extractDroppedFiles,
  filesToMixedAttachments,
  formatFileAttachmentsBlock,
} from '../lib/images';
import type {
  FileAttachment,
  HeroTarget,
  ImageAttachment,
  ImagePayload,
  ModelSummary,
  SessionSummary,
  Workspace,
  WorktreeLink,
} from '../lib/types';
import { ArrowUpIcon, FileIcon, ImageIcon, PlusIcon } from './Icons';
import { ImageAttachmentsBar } from './ImageAttachmentsBar';
import { ModelPicker, type SelectedModelRef } from './ModelPicker';
import styles from './Chat.module.css';

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high'];

function shortRelativeTime(iso: string): string {
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

interface HeroScreenProps {
  theme: 'dark' | 'light';
  workspace: Workspace | null;
  isGitRepo: boolean;
  branch?: string;
  changedFilesCount?: number;
  recentSessions?: SessionSummary[];
  target: HeroTarget;
  worktrees: WorktreeLink[];
  busy: boolean;
  models: ModelSummary[];
  modelsLoading: boolean;
  selectedModel: SelectedModelRef | null;
  thinkingLevel: string;
  onChangeTarget: (target: HeroTarget) => void;
  onOpenHostModal: () => void;
  onOpenPromptSettings: () => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onReloadModels: () => void;
  onManageProviders: () => void;
  onSelectSession?: (sess: SessionSummary) => void;
  onToast: (msg: string, kind?: 'info' | 'warning' | 'error') => void;
  onStartSession: (prompt: string, images?: ImagePayload[]) => void;
}

const GLYPHS = ['·', ':', 'µ', '0', '1', '+', '—'];

export const HeroScreen: React.FC<HeroScreenProps> = memo(({
  theme,
  workspace,
  isGitRepo,
  branch,
  changedFilesCount = 0,
  recentSessions = [],
  target,
  worktrees,
  busy,
  models,
  modelsLoading,
  selectedModel,
  thinkingLevel,
  onChangeTarget,
  onOpenHostModal,
  onOpenPromptSettings,
  onSelectModel,
  onSelectThinking,
  onReloadModels,
  onManageProviders,
  onSelectSession,
  onToast,
  onStartSession,
}) => {
  const [draft, setDraft] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [fileAttachments, setFileAttachments] = useState<FileAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [mentionIdx, setMentionIdx] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animRef = useRef<number>(0);

  const wsWorktrees = useMemo(
    () => (workspace ? worktrees.filter((w) => w.workspaceId === workspace.id) : []),
    [worktrees, workspace],
  );

  const targetWorktreePath = useMemo(() => {
    if (target.mode !== 'existing_worktree') return undefined;
    return wsWorktrees.find((w) => normPath(w.path) === normPath(target.path))?.path ?? target.path;
  }, [target, wsWorktrees]);

  const mentionToken = useMemo(() => {
    if (!workspace?.id) return null;
    const m = /(?:^|\s)@([^\s@]*)$/.exec(draft);
    if (!m) return null;
    const start = draft.length - m[1].length - 1;
    if (mentionDismissedAt === start) return null;
    return { start, query: m[1] };
  }, [draft, workspace?.id, mentionDismissedAt]);

  useEffect(() => {
    if (!mentionToken || !workspace?.id) {
      setMentionFiles([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .workspaceFiles(workspace.id, mentionToken.query, targetWorktreePath, 20)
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
  }, [mentionToken?.query, mentionToken !== null, workspace?.id, targetWorktreePath]);

  const mentionOpen = mentionToken !== null && mentionFiles.length > 0;

  const applyMentionFile = (filePath: string) => {
    if (!mentionToken) return;
    const next = `${draft.slice(0, mentionToken.start)}@${filePath} `;
    setDraft(next);
    setMentionFiles([]);
    setMentionIdx(0);
    textareaRef.current?.focus();
  };

  const triggerAtMention = () => {
    if (!workspace?.id || busy) return;
    setMentionDismissedAt(null);
    const needsSpace = draft.length > 0 && !/\s$/.test(draft);
    const next = `${draft}${needsSpace ? ' ' : ''}@`;
    setDraft(next);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const cycleThinking = () => {
    const idx = THINKING_LEVELS.indexOf(thinkingLevel);
    const next = THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length];
    onSelectThinking(next);
  };

  const addDroppedFiles = async (files: Iterable<File>) => {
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
  };

  const drawGrid = (cx?: number, cy?: number, t?: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    const ink = theme === 'dark' ? '180, 198, 240' : '65, 92, 160';
    ctx.font = '11px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let y = 28; y < rect.height; y += 28) {
      for (let x = 28; x < rect.width; x += 28) {
        let a = 0.12;
        let g = '·';
        if (t !== undefined && cx !== undefined && cy !== undefined) {
          const wave = Math.abs(Math.hypot(x - cx, y - cy) - t * 420);
          if (wave < 72) {
            const k = (1 - wave / 72) * (1 - t);
            a = 0.12 + k * 0.85;
            g = GLYPHS[Math.floor((x + y + Math.floor(t * 20)) / 13) % GLYPHS.length];
          }
        }
        ctx.fillStyle = `rgba(${ink}, ${a.toFixed(3)})`;
        ctx.fillText(g, x, y);
      }
    }
  };

  useEffect(() => {
    drawGrid();
    const onResize = () => drawGrid();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(animRef.current);
    };
  }, [theme]);

  const handleBackgroundClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, textarea, input, select, [data-composer-card]')) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    cancelAnimationFrame(animRef.current);
    const start = performance.now();
    const frame = (now: number) => {
      const t = (now - start) / 1150;
      if (t >= 1) {
        drawGrid();
        return;
      }
      drawGrid(cx, cy, t);
      animRef.current = requestAnimationFrame(frame);
    };
    animRef.current = requestAnimationFrame(frame);
  };

  const submit = () => {
    const fileBlock = formatFileAttachmentsBlock(fileAttachments);
    const parts = [draft.trim(), fileBlock].filter(Boolean);
    const text = parts.join('\n\n');
    if ((!text && images.length === 0) || busy) return;
    const payloadImages: ImagePayload[] | undefined =
      images.length > 0 ? images.map(({ data, mimeType }) => ({ data, mimeType })) : undefined;
    setDraft('');
    setImages([]);
    setFileAttachments([]);
    setMentionFiles([]);
    setMentionIdx(0);
    setMentionDismissedAt(null);
    onStartSession(text, payloadImages);
  };

  const topRecent = recentSessions.slice(0, 3);
  const selectedExistingPath =
    target.mode === 'existing_worktree'
      ? (wsWorktrees.find((w) => normPath(w.path) === normPath(target.path))?.path ?? '')
      : '';

  return (
    <div
      className={styles.heroWrap}
      onClick={handleBackgroundClick}
      onDragOver={(e) => {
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
      onDrop={(e) => {
        setDragOver(false);
        const dropped = extractDroppedFiles(e.dataTransfer);
        if (dropped.length > 0) {
          e.preventDefault();
          void addDroppedFiles(dropped);
        }
      }}
    >
      {dragOver && (
        <div className={styles.dropOverlay} role="status" aria-live="polite">
          <div className={styles.dropOverlayBox}>
            <span className={styles.dropOverlayTitle}>Drop files to attach</span>
            <span className={styles.dropOverlaySub}>Images (PNG, JPEG, WebP, GIF) or text/code files</span>
          </div>
        </div>
      )}
      <canvas ref={canvasRef} className={styles.heroCanvas} />
      <div className={styles.heroInner}>
        <div className={styles.heroTitleRow}>
          <span className={styles.heroBadge}>µ</span>
          <h1 className={styles.heroHeading}>What are you working on?</h1>
        </div>

        {(!workspace || isGitRepo) && (
          <div className={styles.heroMetaBar}>
            {!workspace && (
              <button
                type="button"
                className="dsh-chip"
                style={{ color: 'var(--ink-primary)' }}
                onClick={onOpenHostModal}
              >
                <span>Select workspace</span>
              </button>
            )}
            {isGitRepo && (
              <div
                className={styles.heroTargetControls}
                style={workspace ? { marginLeft: 'auto' } : undefined}
              >
                <div className={styles.heroTargetSwitch} role="group" aria-label="Session target">
                  <button
                    type="button"
                    className={styles.heroTargetBtn}
                    data-active={String(target.mode === 'main')}
                    aria-pressed={target.mode === 'main'}
                    onClick={() => onChangeTarget({ mode: 'main' })}
                  >
                    Direct in repo
                  </button>
                  <button
                    type="button"
                    className={styles.heroTargetBtn}
                    data-active={String(target.mode !== 'main')}
                    aria-pressed={target.mode !== 'main'}
                    onClick={() => {
                      if (target.mode === 'main') {
                        onChangeTarget({ mode: 'new_worktree', branch: '' });
                      }
                    }}
                  >
                    Worktree
                  </button>
                </div>

                {target.mode !== 'main' && (
                  <div className={styles.heroWorktreeInputs}>
                    {target.mode === 'new_worktree' && (
                      <input
                        type="text"
                        className={`dsh-input mono ${styles.heroBranchInput}`}
                        aria-label="New worktree branch"
                        placeholder="wt/feature-name (optional)"
                        value={target.branch}
                        disabled={busy}
                        onChange={(e) =>
                          onChangeTarget({ mode: 'new_worktree', branch: e.target.value })
                        }
                      />
                    )}
                    {wsWorktrees.length > 0 && (
                      <select
                        className={`dsh-select mono ${styles.heroWorktreeSelect}`}
                        aria-label="Existing worktree"
                        value={selectedExistingPath}
                        disabled={busy}
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val) {
                            onChangeTarget({ mode: 'existing_worktree', path: val });
                          } else {
                            onChangeTarget({ mode: 'new_worktree', branch: '' });
                          }
                        }}
                      >
                        <option value="">New worktree…</option>
                        {wsWorktrees.map((wt) => (
                          <option key={wt.path} value={wt.path}>
                            {wt.branch}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <div
          className={styles.composerCard}
          data-composer-card
          style={dragOver ? { boxShadow: '0 0 0 1.5px var(--accent), var(--elevation-composer)' } : undefined}
        >
          {mentionOpen && (
            <div className={`${styles.slashPopover} ${styles.heroSlashPopover} dsh-scroll`} role="listbox" aria-label="Mention file">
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

          <ImageAttachmentsBar
            attachments={images}
            onRemove={(id) => setImages((prev) => prev.filter((img) => img.id !== id))}
            files={fileAttachments}
            onRemoveFile={(id) => setFileAttachments((prev) => prev.filter((f) => f.id !== id))}
          />
          <textarea
            ref={textareaRef}
            className={styles.textarea}
            rows={2}
            style={{ minHeight: 54 }}
            value={draft}
            placeholder={
              workspace
                ? `Describe a task for ${workspace.name}, @ to mention files, or drop/paste files…`
                : 'Select a workspace above, then describe a task…'
            }
            onChange={(e) => {
              setDraft(e.target.value);
              setMentionIdx(0);
              setMentionDismissedAt(null);
            }}
            onPaste={(e) => {
              const pasted = extractClipboardImages(e.clipboardData);
              if (pasted.length > 0) {
                e.preventDefault();
                void addDroppedFiles(pasted);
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
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,text/*,.md,.json,.yaml,.yml,.toml,.log,.diff,.patch,.go,.ts,.tsx,.js,.jsx,.py,.rs,.c,.h,.cpp,.java,.sh,.sql,.html,.css"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) {
                void addDroppedFiles(e.target.files);
                e.target.value = '';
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
                title="Add workspace"
                onClick={onOpenHostModal}
              >
                <PlusIcon size={14} />
              </button>
              <button
                type="button"
                className="dsh-icon-btn"
                title="Attach image or file (PNG, JPEG, WebP, GIF, text/code)"
                aria-label="Attach image or file"
                onClick={() => fileInputRef.current?.click()}
              >
                <ImageIcon size={14} />
              </button>
              {workspace && (
                <button
                  type="button"
                  className="dsh-chip mono"
                  disabled={busy}
                  data-on={String(mentionOpen)}
                  title="Mention workspace file (@)"
                  onClick={triggerAtMention}
                >
                  @
                </button>
              )}
              <button type="button" className="dsh-chip" onClick={onOpenPromptSettings}>
                System Prompt
              </button>
              <button
                type="button"
                className="dsh-chip"
                onClick={cycleThinking}
                title="Cycle thinking level"
              >
                <span>Thinking: {thinkingLevel || 'medium'}</span>
              </button>
            </div>
            <div className={`${styles.barGroup} ${styles.barGroupRight}`}>
              <ModelPicker
                model={selectedModel}
                models={models}
                loading={modelsLoading}
                disabled={busy}
                onSelect={onSelectModel}
                onReload={onReloadModels}
                onManageProviders={onManageProviders}
              />
              <button
                type="button"
                className={styles.sendBtn}
                disabled={(!draft.trim() && images.length === 0 && fileAttachments.length === 0) || busy}
                title="Start session (Enter)"
                onClick={submit}
              >
                <ArrowUpIcon />
              </button>
            </div>
          </div>
        </div>

        {workspace && (topRecent.length > 0 || changedFilesCount > 0) && (
          <div className={styles.heroContext}>
            <div className={styles.heroContextHead}>
              <span>{topRecent.length > 0 ? 'Recent sessions' : 'Workspace status'}</span>
              {changedFilesCount > 0 && (
                <span className="mono" style={{ color: 'var(--amber)', textTransform: 'none', fontWeight: 500 }}>
                  {branch ? `${branch} · ` : ''}
                  {changedFilesCount} {changedFilesCount === 1 ? 'changed file' : 'changed files'}
                </span>
              )}
            </div>
            {topRecent.length > 0 && onSelectSession && (
              <div className={styles.heroRecentGrid}>
                {topRecent.map((sess) => {
                  const title = (sess.name || sess.firstMessage || 'New session').trim();
                  return (
                    <button
                      key={sess.id}
                      type="button"
                      className={styles.heroRecentCard}
                      onClick={() => onSelectSession(sess)}
                    >
                      <span className={styles.heroRecentTitle}>{title}</span>
                      <span className={styles.heroRecentMeta}>
                        <span>{sess.messageCount} {sess.messageCount === 1 ? 'msg' : 'msgs'}</span>
                        <span>{shortRelativeTime(sess.modified)}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
