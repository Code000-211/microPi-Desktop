import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RIGHT_OVERLAY_QUERY,
  SIDEBAR_OVERLAY_QUERY,
  useViewportMode,
} from './useViewportMode';

type MediaChangeListener = (event: MediaQueryListEvent) => void;

function evaluateMaxWidthQuery(query: string, width: number): boolean {
  const match = /\(max-width:\s*(\d+)px\)/.exec(query);
  if (!match) return false;
  return width <= Number(match[1]);
}

function createMatchMediaController(initialWidth: number, opts?: { legacyOnly?: boolean }) {
  let currentWidth = initialWidth;
  const listenersByQuery = new Map<string, Set<MediaChangeListener>>();
  const mqlByQuery = new Map<string, MediaQueryList>();

  const getListeners = (query: string) => {
    let set = listenersByQuery.get(query);
    if (!set) {
      set = new Set();
      listenersByQuery.set(query, set);
    }
    return set;
  };

  const getMql = (query: string): MediaQueryList => {
    const existing = mqlByQuery.get(query);
    if (existing) return existing;

    const listeners = getListeners(query);
    const mql: Record<string, unknown> = {
      media: query,
      onchange: null,
      get matches() {
        return evaluateMaxWidthQuery(query, currentWidth);
      },
      dispatchEvent: vi.fn(),
    };

    if (opts?.legacyOnly) {
      mql.addListener = vi.fn((cb: MediaChangeListener) => {
        listeners.add(cb);
      });
      mql.removeListener = vi.fn((cb: MediaChangeListener) => {
        listeners.delete(cb);
      });
    } else {
      mql.addEventListener = vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
        if (type === 'change' && typeof cb === 'function') {
          listeners.add(cb as MediaChangeListener);
        }
      });
      mql.removeEventListener = vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
        if (type === 'change' && typeof cb === 'function') {
          listeners.delete(cb as MediaChangeListener);
        }
      });
    }

    const typed = mql as unknown as MediaQueryList;
    mqlByQuery.set(query, typed);
    return typed;
  };

  const matchMedia = vi.fn((query: string) => getMql(query));

  const setWidth = (nextWidth: number) => {
    const prevWidth = currentWidth;
    currentWidth = nextWidth;
    for (const [query, listeners] of listenersByQuery.entries()) {
      const prevMatches = evaluateMaxWidthQuery(query, prevWidth);
      const nextMatches = evaluateMaxWidthQuery(query, nextWidth);
      if (prevMatches !== nextMatches) {
        const event = { matches: nextMatches, media: query } as MediaQueryListEvent;
        for (const cb of [...listeners]) {
          cb(event);
        }
      }
    }
  };

  return { matchMedia, setWidth, listenersByQuery, mqlByQuery };
}

describe('useViewportMode', () => {
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  it.each([
    { width: 390, expected: { isSidebarOverlay: true, isRightOverlay: true } },
    { width: 768, expected: { isSidebarOverlay: true, isRightOverlay: true } },
    { width: 769, expected: { isSidebarOverlay: false, isRightOverlay: true } },
    { width: 960, expected: { isSidebarOverlay: false, isRightOverlay: true } },
    { width: 1080, expected: { isSidebarOverlay: false, isRightOverlay: true } },
    { width: 1081, expected: { isSidebarOverlay: false, isRightOverlay: false } },
    { width: 1440, expected: { isSidebarOverlay: false, isRightOverlay: false } },
  ])('evaluates viewport thresholds at $width px', ({ width, expected }) => {
    const ctrl = createMatchMediaController(width);
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: ctrl.matchMedia,
    });

    const { result } = renderHook(() => useViewportMode());
    expect(result.current).toEqual(expected);
  });

  it('transitions on live matchMedia change events, preserves identity when unchanged, and cleans up listeners', () => {
    const ctrl = createMatchMediaController(390);
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: ctrl.matchMedia,
    });

    const { result, unmount } = renderHook(() => useViewportMode());
    const initialRef = result.current;
    expect(initialRef).toEqual({ isSidebarOverlay: true, isRightOverlay: true });

    // Resizing within the same tier should not emit change or replace the object reference
    act(() => {
      ctrl.setWidth(768);
    });
    expect(result.current).toBe(initialRef);

    // 768 -> 960 crosses sidebar threshold (false, true)
    act(() => {
      ctrl.setWidth(960);
    });
    expect(result.current).toEqual({ isSidebarOverlay: false, isRightOverlay: true });

    // 960 -> 1440 crosses right panel threshold (false, false)
    act(() => {
      ctrl.setWidth(1440);
    });
    expect(result.current).toEqual({ isSidebarOverlay: false, isRightOverlay: false });

    // 1440 -> 390 crosses both thresholds back to mobile (true, true)
    act(() => {
      ctrl.setWidth(390);
    });
    expect(result.current).toEqual({ isSidebarOverlay: true, isRightOverlay: true });

    expect(ctrl.listenersByQuery.get(SIDEBAR_OVERLAY_QUERY)?.size).toBe(1);
    expect(ctrl.listenersByQuery.get(RIGHT_OVERLAY_QUERY)?.size).toBe(1);

    unmount();

    expect(ctrl.listenersByQuery.get(SIDEBAR_OVERLAY_QUERY)?.size).toBe(0);
    expect(ctrl.listenersByQuery.get(RIGHT_OVERLAY_QUERY)?.size).toBe(0);
    expect(ctrl.mqlByQuery.get(SIDEBAR_OVERLAY_QUERY)?.removeEventListener).toHaveBeenCalledTimes(1);
    expect(ctrl.mqlByQuery.get(RIGHT_OVERLAY_QUERY)?.removeEventListener).toHaveBeenCalledTimes(1);
  });

  it('supports legacy MediaQueryList addListener/removeListener fallback', () => {
    const ctrl = createMatchMediaController(1440, { legacyOnly: true });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: ctrl.matchMedia,
    });

    const { result, unmount } = renderHook(() => useViewportMode());
    expect(result.current).toEqual({ isSidebarOverlay: false, isRightOverlay: false });

    act(() => {
      ctrl.setWidth(768);
    });
    expect(result.current).toEqual({ isSidebarOverlay: true, isRightOverlay: true });

    unmount();
    expect(ctrl.listenersByQuery.get(SIDEBAR_OVERLAY_QUERY)?.size).toBe(0);
    expect(ctrl.listenersByQuery.get(RIGHT_OVERLAY_QUERY)?.size).toBe(0);
    expect(ctrl.mqlByQuery.get(SIDEBAR_OVERLAY_QUERY)?.removeListener).toHaveBeenCalledTimes(1);
    expect(ctrl.mqlByQuery.get(RIGHT_OVERLAY_QUERY)?.removeListener).toHaveBeenCalledTimes(1);
  });

  it('defaults to desktop docked mode when window.matchMedia is unavailable', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined,
    });

    const { result } = renderHook(() => useViewportMode());
    expect(result.current).toEqual({ isSidebarOverlay: false, isRightOverlay: false });
  });
});
