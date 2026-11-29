import React, { memo, useEffect, useRef, useState } from 'react';
import type { ModelSummary, Workspace } from '../lib/types';
import { ArrowUpIcon, PlusIcon } from './Icons';
import { ModelPicker, type SelectedModelRef } from './ModelPicker';
import styles from './Chat.module.css';

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high'];

interface HeroScreenProps {
  theme: 'dark' | 'light';
  workspace: Workspace | null;
  hostLabel: string;
  isGitRepo: boolean;
  useWorktree: boolean;
  busy: boolean;
  models: ModelSummary[];
  modelsLoading: boolean;
  selectedModel: SelectedModelRef | null;
  thinkingLevel: string;
  onToggleWorktree: () => void;
  onOpenHostModal: () => void;
  onOpenPromptSettings: () => void;
  onSelectModel: (provider: string, id: string) => void;
  onSelectThinking: (level: string) => void;
  onReloadModels: () => void;
  onManageProviders: () => void;
  onStartSession: (prompt: string) => void;
}

const GLYPHS = ['·', ':', 'µ', '0', '1', '+', '—'];

export const HeroScreen: React.FC<HeroScreenProps> = memo(({
  theme,
  workspace,
  hostLabel,
  isGitRepo,
  useWorktree,
  busy,
  models,
  modelsLoading,
  selectedModel,
  thinkingLevel,
  onToggleWorktree,
  onOpenHostModal,
  onOpenPromptSettings,
  onSelectModel,
  onSelectThinking,
  onReloadModels,
  onManageProviders,
  onStartSession,
}) => {
  const [draft, setDraft] = useState('');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animRef = useRef<number>(0);

  const cycleThinking = () => {
    const idx = THINKING_LEVELS.indexOf(thinkingLevel);
    const next = THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length];
    onSelectThinking(next);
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
    if ((e.target as HTMLElement).closest('button, textarea, input, [data-composer-card]')) {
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
    const text = draft.trim();
    if (!text || busy) return;
    setDraft('');
    onStartSession(text);
  };

  return (
    <div className={styles.heroWrap} onClick={handleBackgroundClick}>
      <canvas ref={canvasRef} className={styles.heroCanvas} />
      <div className={styles.heroInner}>
        <div className={styles.heroTitleRow}>
          <span className={styles.heroBadge}>µ</span>
          <h1 className={styles.heroHeading}>Woran arbeitest du?</h1>
        </div>

        <div className={styles.heroMetaBar}>
          <button
            type="button"
            className="dsh-chip"
            style={{ color: 'var(--ink-primary)' }}
            onClick={onOpenHostModal}
          >
            <span>
              {workspace ? `${workspace.name} · ${hostLabel}` : `Workspace wählen · ${hostLabel}`}
            </span>
          </button>
          {isGitRepo && (
            <button
              type="button"
              className="dsh-chip"
              data-on={String(useWorktree)}
              onClick={onToggleWorktree}
            >
              <span>{useWorktree ? 'Neuer Worktree' : 'Direkt im Repo'}</span>
            </button>
          )}
        </div>

        <div className={styles.composerCard} data-composer-card>
          <textarea
            className={styles.textarea}
            rows={2}
            style={{ minHeight: 54 }}
            value={draft}
            placeholder={
              workspace
                ? `Aufgabe für ${workspace.name} beschreiben…`
                : 'Erst oben einen Workspace wählen, dann Aufgabe schreiben…'
            }
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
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
                title="Workspace hinzufügen"
                onClick={onOpenHostModal}
              >
                <PlusIcon size={14} />
              </button>
              <button type="button" className="dsh-chip" onClick={onOpenPromptSettings}>
                System-Prompt
              </button>
              <button
                type="button"
                className="dsh-chip"
                onClick={cycleThinking}
                title="Thinking-Tiefe wechseln"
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
                disabled={!draft.trim() || busy}
                title="Session starten (Enter)"
                onClick={submit}
              >
                <ArrowUpIcon />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
