import { useEffect, useState } from 'react';

export const SIDEBAR_OVERLAY_QUERY = '(max-width: 768px)';
export const RIGHT_OVERLAY_QUERY = '(max-width: 1080px)';

export interface ViewportMode {
  isSidebarOverlay: boolean;
  isRightOverlay: boolean;
}

function queryMatches(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return Boolean(window.matchMedia(query).matches);
}

function readViewportMode(): ViewportMode {
  return {
    isSidebarOverlay: queryMatches(SIDEBAR_OVERLAY_QUERY),
    isRightOverlay: queryMatches(RIGHT_OVERLAY_QUERY),
  };
}

function subscribeMediaQuery(mql: MediaQueryList, listener: () => void): () => void {
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', listener);
    return () => {
      if (typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', listener);
      }
    };
  }
  if (typeof mql.addListener === 'function') {
    mql.addListener(listener);
    return () => {
      if (typeof mql.removeListener === 'function') {
        mql.removeListener(listener);
      }
    };
  }
  return () => {};
}

export function useViewportMode(): ViewportMode {
  const [mode, setMode] = useState<ViewportMode>(readViewportMode);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }

    const sidebarMql = window.matchMedia(SIDEBAR_OVERLAY_QUERY);
    const rightMql = window.matchMedia(RIGHT_OVERLAY_QUERY);

    const sync = () => {
      const nextSidebar = Boolean(sidebarMql.matches);
      const nextRight = Boolean(rightMql.matches);
      setMode((prev) =>
        prev.isSidebarOverlay === nextSidebar && prev.isRightOverlay === nextRight
          ? prev
          : { isSidebarOverlay: nextSidebar, isRightOverlay: nextRight },
      );
    };

    sync();

    const unsubSidebar = subscribeMediaQuery(sidebarMql, sync);
    const unsubRight = subscribeMediaQuery(rightMql, sync);

    return () => {
      unsubSidebar();
      unsubRight();
    };
  }, []);

  return mode;
}
