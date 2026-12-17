import React, { useEffect, useState } from 'react';
import type { AskQuestionAnswer, UIRequest, UIResponse, UISnapshot } from '../lib/types';
import { CloseIcon } from './Icons';
import styles from './Chat.module.css';

interface ExtensionUIDockProps {
  ui?: UISnapshot;
  placement: 'aboveEditor' | 'belowEditor';
  onRespond: (resp: UIResponse) => void;
}

export const ExtensionUIDock: React.FC<ExtensionUIDockProps> = ({ ui, placement, onRespond }) => {
  const [hiddenWidgets, setHiddenWidgets] = useState<Record<string, boolean>>({});
  if (!ui) return null;

  const widgets = Object.values(ui.widgets ?? {}).filter(
    (w) =>
      w.key !== 'micropi-pig' &&
      (w.placement || 'aboveEditor') === placement &&
      !hiddenWidgets[w.key] &&
      w.lines?.length > 0,
  );
  const pending = placement === 'aboveEditor' ? (ui.pending ?? []) : [];

  if (widgets.length === 0 && pending.length === 0) return null;

  return (
    <>
      {widgets.map((w) => (
        <div key={w.key} className={styles.extWidgetStrip}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: 'var(--green)',
                flex: 'none',
              }}
            />
            <span className="mono" style={{ fontWeight: 500, color: 'var(--ink-primary)' }}>
              {w.key}
            </span>
            <span
              style={{
                color: 'var(--ink-tertiary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={w.lines.join('\n')}
            >
              {w.lines.join(' · ')}
            </span>
          </div>
          <button
            type="button"
            style={{
              border: 0,
              background: 'transparent',
              padding: 0,
              cursor: 'pointer',
              color: 'var(--ink-caption)',
              fontSize: 11,
            }}
            onClick={() => setHiddenWidgets((prev) => ({ ...prev, [w.key]: true }))}
          >
            Hide
          </button>
        </div>
      ))}

      {pending.map((req) =>
        req.kind === 'ask_questions' ? (
          <AskQuestionsCard key={req.id} req={req} onRespond={onRespond} />
        ) : (
          <PendingDialogCard key={req.id} req={req} onRespond={onRespond} />
        ),
      )}
    </>
  );
};

const AskQuestionsCard: React.FC<{
  req: UIRequest;
  onRespond: (resp: UIResponse) => void;
}> = ({ req, onRespond }) => {
  const questions = req.questions ?? [];
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<AskQuestionAnswer[]>(() =>
    questions.map((q) => ({ id: q.id, question: q.question, selected: [], writeIn: '' })),
  );
  const [writeInDraft, setWriteInDraft] = useState('');

  const cur = questions[step];
  const curAns = answers[step] ?? { id: cur?.id, question: cur?.question, selected: [], writeIn: '' };
  const cancel = () => onRespond({ id: req.id, cancelled: true });

  if (!cur) return null;

  const commitAnswer = (nextAns: AskQuestionAnswer) => {
    const updated = answers.map((a, i) => (i === step ? nextAns : a));
    setAnswers(updated);
    setWriteInDraft('');
    if (step + 1 >= questions.length) {
      onRespond({ id: req.id, answers: updated });
    } else {
      setStep(step + 1);
      setWriteInDraft(updated[step + 1]?.writeIn ?? '');
    }
  };

  const toggleOption = (label: string) => {
    if (!cur.multiSelect) {
      commitAnswer({ id: cur.id, question: cur.question, selected: [label] });
      return;
    }
    const prev = curAns.selected ?? [];
    const next = prev.includes(label) ? prev.filter((x) => x !== label) : [...prev, label];
    setAnswers((list) =>
      list.map((a, i) => (i === step ? { ...a, selected: next, skipped: false } : a)),
    );
  };

  const submitCurrent = () => {
    const trimmed = writeInDraft.trim();
    const sel = curAns.selected ?? [];
    if (!trimmed && sel.length === 0) return;
    commitAnswer({
      id: cur.id,
      question: cur.question,
      selected: sel,
      writeIn: trimmed || undefined,
    });
  };

  return (
    <div className={styles.extCard}>
      <div className={styles.extCardHead}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span className={styles.extBadge}>
            {questions.length > 1 ? `Question ${step + 1}/${questions.length}` : 'ask_question'}
          </span>
          <span style={{ fontSize: 12.5, fontWeight: 500 }}>{req.title || cur.question}</span>
        </div>
        <button type="button" className="dsh-icon-btn" title="Cancel (Esc)" onClick={cancel}>
          <CloseIcon size={12} />
        </button>
      </div>

      {(req.message || cur.context) && (
        <div
          style={{
            fontSize: 12,
            color: 'var(--ink-secondary)',
            lineHeight: '17px',
            padding: '6px 9px',
            borderLeft: '2px solid var(--border-l2)',
            background: 'var(--bg-layer-1)',
            borderRadius: 4,
            whiteSpace: 'pre-wrap',
          }}
        >
          {[req.message, cur.context && cur.context !== req.message ? cur.context : '']
            .filter(Boolean)
            .join('\n')}
        </div>
      )}

      {req.title && req.title !== cur.question && (
        <div style={{ fontSize: 12.5, color: 'var(--ink-primary)', lineHeight: '18px' }}>
          {cur.question}
        </div>
      )}

      {cur.multiSelect && (
        <div style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
          Multi-select enabled — select options and submit.
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        {cur.options.map((opt, idx) => {
          const isSelected = (curAns.selected ?? []).includes(opt.label);
          return (
            <button
              key={opt.label}
              type="button"
              className={styles.askOptionBtn}
              data-selected={String(isSelected)}
              onClick={() => toggleOption(opt.label)}
            >
              <span className={styles.askOptionIndex}>
                {cur.multiSelect ? (isSelected ? '[x]' : '[ ]') : `${idx + 1}`}
              </span>
              <span style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flex: 1 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 500 }}>{opt.label}</span>
                  {opt.recommended && <span className={styles.askRecBadge}>Recommended</span>}
                </span>
                {opt.description && (
                  <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>{opt.description}</span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      {cur.allowWriteIn !== false && (
        <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
          <input
            type="text"
            className="dsh-input"
            style={{ flex: 1 }}
            placeholder="Type a custom answer..."
            value={writeInDraft}
            onChange={(e) => setWriteInDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (writeInDraft.trim() || (curAns.selected?.length ?? 0) > 0)) {
                e.preventDefault();
                submitCurrent();
              }
              if (e.key === 'Escape') cancel();
            }}
          />
          <button
            type="button"
            className="dsh-primary-btn"
            disabled={!writeInDraft.trim() && (curAns.selected?.length ?? 0) === 0}
            onClick={submitCurrent}
          >
            {step + 1 >= questions.length ? 'Submit' : 'Next'}
          </button>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          {step > 0 && (
            <button
              type="button"
              className="dsh-chip"
              onClick={() => {
                setStep(step - 1);
                setWriteInDraft(answers[step - 1]?.writeIn ?? '');
              }}
            >
              Back
            </button>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="dsh-chip"
            onClick={() => commitAnswer({ id: cur.id, question: cur.question, skipped: true })}
          >
            Skip
          </button>
          {cur.multiSelect && cur.allowWriteIn === false && (
            <button
              type="button"
              className="dsh-primary-btn"
              disabled={(curAns.selected?.length ?? 0) === 0}
              onClick={submitCurrent}
            >
              {step + 1 >= questions.length ? 'Submit' : 'Next'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

const PendingDialogCard: React.FC<{
  req: UIRequest;
  onRespond: (resp: UIResponse) => void;
}> = ({ req, onRespond }) => {
  const [value, setValue] = useState(req.prefill ?? '');
  const [focused, setFocused] = useState(0);
  const [remainingSec, setRemainingSec] = useState<number | null>(
    req.timeoutMs && req.timeoutMs > 0 ? Math.ceil(req.timeoutMs / 1000) : null,
  );

  useEffect(() => {
    if (!req.timeoutMs || req.timeoutMs <= 0) return;
    const end = Date.now() + req.timeoutMs;
    const id = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      setRemainingSec(left);
    }, 500);
    return () => window.clearInterval(id);
  }, [req.id, req.timeoutMs]);

  const cancel = () => onRespond({ id: req.id, cancelled: true });

  return (
    <div className={styles.extCard}>
      <div className={styles.extCardHead}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span className={styles.extBadge}>ctx.ui.{req.kind}</span>
          <span style={{ fontSize: 12.5, fontWeight: 500 }}>{req.title}</span>
          {remainingSec !== null && (
            <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
              ({remainingSec}s)
            </span>
          )}
        </div>
        <button type="button" className="dsh-icon-btn" title="Cancel (Esc)" onClick={cancel}>
          <CloseIcon size={12} />
        </button>
      </div>

      {req.message && (
        <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)', lineHeight: '17px' }}>
          {req.message}
        </div>
      )}

      {req.kind === 'select' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {(req.options ?? []).map((opt, idx) => (
            <button
              key={opt}
              type="button"
              className={styles.extOptionBtn}
              data-focused={String(idx === focused)}
              onMouseEnter={() => setFocused(idx)}
              onClick={() => onRespond({ id: req.id, value: opt })}
            >
              <span className="mono" style={{ color: 'var(--ink-tertiary)', fontSize: 11 }}>
                {idx + 1}
              </span>
              <span>{opt}</span>
            </button>
          ))}
        </div>
      )}

      {req.kind === 'confirm' && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
          <button
            type="button"
            className="dsh-chip"
            style={{ border: '0.5px solid var(--border-l2)' }}
            onClick={() => onRespond({ id: req.id, confirmed: false })}
          >
            Decline
          </button>
          <button
            type="button"
            className="dsh-primary-btn"
            onClick={() => onRespond({ id: req.id, confirmed: true })}
          >
            Allow
          </button>
        </div>
      )}

      {req.kind === 'input' && (
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            type="text"
            className="dsh-input"
            style={{ flex: 1 }}
            value={value}
            placeholder={req.placeholder ?? ''}
            autoFocus
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onRespond({ id: req.id, value });
              if (e.key === 'Escape') cancel();
            }}
          />
          <button
            type="button"
            className="dsh-primary-btn"
            onClick={() => onRespond({ id: req.id, value })}
          >
            OK
          </button>
        </div>
      )}

      {req.kind === 'editor' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <textarea
            className="dsh-input mono"
            style={{ height: 96, padding: 8, resize: 'vertical' }}
            value={value}
            autoFocus
            onChange={(e) => setValue(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button type="button" className="dsh-chip" onClick={cancel}>
              Cancel
            </button>
            <button
              type="button"
              className="dsh-primary-btn"
              onClick={() => onRespond({ id: req.id, value })}
            >
              Apply
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
