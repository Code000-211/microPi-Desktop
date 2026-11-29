import React, { memo, useState } from 'react';
import type { Workspace } from '../lib/types';
import { ArrowUpIcon, PlusIcon } from './Icons';
import styles from './Chat.module.css';

interface HeroScreenProps {
  workspace: Workspace | null;
  hostLabel: string;
  isGitRepo: boolean;
  useWorktree: boolean;
  busy: boolean;
  onToggleWorktree: () => void;
  onOpenHostModal: () => void;
  onOpenPromptSettings: () => void;
  onStartSession: (prompt: string) => void;
}

export const HeroScreen: React.FC<HeroScreenProps> = memo(({
  workspace,
  hostLabel,
  isGitRepo,
  useWorktree,
  busy,
  onToggleWorktree,
  onOpenHostModal,
  onOpenPromptSettings,
  onStartSession,
}) => {
  const [draft, setDraft] = useState('');

  const submit = () => {
    const text = draft.trim();
    if (!text || busy) return;
    setDraft('');
    onStartSession(text);
  };

  return (
    <div className={styles.heroWrap}>
      <div className={styles.heroGrid} aria-hidden="true" />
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
            </div>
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
  );
});
