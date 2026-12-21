import React, { memo } from 'react';
import type { SessionSummary, UIRequest } from '../lib/types';
import styles from './AppShell.module.css';

function formatRelative(iso: string): string {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

interface InboxViewProps {
  sessions: SessionSummary[];
  activeSessionId: string | null;
  pendingUI: UIRequest[];
  onSelectSession: (session: SessionSummary) => void;
  onJumpToActiveChat: () => void;
}

export const InboxView: React.FC<InboxViewProps> = memo(({
  sessions,
  activeSessionId,
  pendingUI,
  onSelectSession,
  onJumpToActiveChat,
}) => {
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const runningSessions = sessions.filter((s) => !s.archived && s.running);
  const recentSessions = sessions
    .filter((s) => !s.archived && !s.running)
    .slice()
    .sort((a, b) => Date.parse(b.modified || '') - Date.parse(a.modified || ''))
    .slice(0, 8);

  const labelFor = (s: SessionSummary) => s.name?.trim() || s.firstMessage?.trim() || 'Untitled session';
  const dirLabel = (cwd: string) => cwd.split('/').filter(Boolean).slice(-1)[0] || cwd;

  return (
    <div className={`${styles.inboxView} dsh-scroll`}>
      <div className={styles.inboxHeader}>
        <span className={styles.inboxTitle}>Inbox</span>
        <span className={styles.inboxMeta}>
          {pendingUI.length + runningSessions.length} active
        </span>
      </div>

      {pendingUI.length > 0 && (
        <section className={styles.inboxSection}>
          <div className={styles.inboxSectionLabel}>Needs input</div>
          {pendingUI.map((req) => (
            <button
              key={req.id}
              type="button"
              className={styles.inboxRow}
              onClick={onJumpToActiveChat}
            >
              <span className={styles.inboxRowLeft}>
                <span className={styles.dot} style={{ background: 'var(--amber)' }} />
                <span className={styles.inboxRowText}>
                  <span className={styles.inboxRowTitle}>
                    {req.title || req.questions?.[0]?.question || req.kind}
                  </span>
                  <span className={`${styles.inboxRowSub} mono`}>
                    {activeSession ? `${dirLabel(activeSession.cwd)} · ${labelFor(activeSession)}` : req.kind}
                  </span>
                </span>
              </span>
              <span className={styles.inboxStatusWarn}>Waiting</span>
            </button>
          ))}
        </section>
      )}

      {runningSessions.length > 0 && (
        <section className={styles.inboxSection}>
          <div className={styles.inboxSectionLabel}>Running</div>
          {runningSessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className={styles.inboxRow}
              onClick={() => onSelectSession(s)}
            >
              <span className={styles.inboxRowLeft}>
                <span className={`${styles.dot} dot-live`} style={{ background: 'var(--accent)' }} />
                <span className={styles.inboxRowText}>
                  <span className={styles.inboxRowTitle}>{labelFor(s)}</span>
                  <span className={`${styles.inboxRowSub} mono`}>{dirLabel(s.cwd)}</span>
                </span>
              </span>
              <span className={styles.inboxStatusMuted}>Running</span>
            </button>
          ))}
        </section>
      )}

      {recentSessions.length > 0 && (
        <section className={styles.inboxSection}>
          <div className={styles.inboxSectionLabel}>Recent</div>
          {recentSessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className={styles.inboxRow}
              onClick={() => onSelectSession(s)}
            >
              <span className={styles.inboxRowLeft}>
                <span className={styles.dot} style={{ background: 'var(--border-l4)' }} />
                <span className={styles.inboxRowText}>
                  <span className={styles.inboxRowTitle}>{labelFor(s)}</span>
                  <span className={`${styles.inboxRowSub} mono`}>{dirLabel(s.cwd)}</span>
                </span>
              </span>
              <span className={styles.inboxStatusMuted}>
                {formatRelative(s.modified)}
              </span>
            </button>
          ))}
        </section>
      )}

      {pendingUI.length === 0 && runningSessions.length === 0 && recentSessions.length === 0 && (
        <div className={styles.inboxEmpty}>Nothing waiting for attention.</div>
      )}
    </div>
  );
});
