import { memo, useEffect, useState } from 'react';
import styles from './Chat.module.css';

// Option C: 3-line chubby walking ASCII piglet (turns around at track edges).
const PIG_RIGHT = [
  '  ^..^  \n@( oo ) \n  /  \\  ',
  '  ^..^  \n~( oo ) \n  |  |  ',
  '  ^..^  \n@( oo ) \n  \\  /  ',
  '  ^..^  \n~( oo ) \n  |  |  ',
] as const;

const PIG_LEFT = [
  '  ^..^  \n ( oo )@\n  /  \\  ',
  '  ^..^  \n ( oo )~\n  |  |  ',
  '  ^..^  \n ( oo )@\n  \\  /  ',
  '  ^..^  \n ( oo )~\n  |  |  ',
] as const;

const MAX_OFFSET_PX = 84;
const STEP_PX = 4;
const TICK_MS = 180;

export const WalkingPig = memo(() => {
  const [tick, setTick] = useState({ x: 0, dir: 1 as 1 | -1, frame: 0 });

  useEffect(() => {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    const id = window.setInterval(() => {
      setTick((prev) => {
        let nextX = prev.x + prev.dir * STEP_PX;
        let nextDir = prev.dir;
        if (nextX >= MAX_OFFSET_PX) {
          nextX = MAX_OFFSET_PX;
          nextDir = -1;
        } else if (nextX <= 0) {
          nextX = 0;
          nextDir = 1;
        }
        return {
          x: nextX,
          dir: nextDir,
          frame: (prev.frame + 1) % PIG_RIGHT.length,
        };
      });
    }, TICK_MS);
    return () => window.clearInterval(id);
  }, []);

  const art = tick.dir === 1 ? PIG_RIGHT[tick.frame] : PIG_LEFT[tick.frame];

  return (
    <span className={styles.pigStage} aria-hidden="true" data-testid="walking-pig">
      <span className={styles.pigMover} style={{ transform: `translateX(${tick.x}px)` }}>
        <pre className={styles.pigPre}>{art}</pre>
      </span>
    </span>
  );
});
WalkingPig.displayName = 'WalkingPig';
