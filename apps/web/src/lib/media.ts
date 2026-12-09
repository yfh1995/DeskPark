import { useSyncExternalStore } from 'react';

const COMPACT_QUERY = '(max-height: 500px)';
/** 横屏手机等矮屏幕 */
export function useCompact(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(COMPACT_QUERY);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => window.matchMedia(COMPACT_QUERY).matches,
  );
}

export type Viewport = { w: number; h: number };

function readViewport(): Viewport {
  if (typeof window === 'undefined') return { w: 1024, h: 768 };
  const vv = window.visualViewport;
  return {
    w: Math.round(vv?.width ?? window.innerWidth),
    h: Math.round(vv?.height ?? window.innerHeight),
  };
}

/** 快照缓存：未变化时必须返回同一引用，否则 useSyncExternalStore 会无限重渲 */
let snapshot: Viewport = readViewport();

function getViewport(): Viewport {
  const next = readViewport();
  if (next.w !== snapshot.w || next.h !== snapshot.h) snapshot = next;
  return snapshot;
}

/**
 * 视口尺寸快照：`resize` / `orientationchange` / `visualViewport.resize` 三源订阅，
 * rAF 合并后通知。手机旋转、iOS 横屏地址栏收放都会让高度变化，依赖它的尺寸计算
 * （如 dkg 手牌宽度）必须跟着重算，不能只在首次挂载时读一次 `window.innerHeight`。
 */
function subscribeViewport(cb: () => void): () => void {
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      const prev = snapshot;
      const next = getViewport();
      if (next !== prev) cb();
    });
  };
  const vv = window.visualViewport;
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  vv?.addEventListener('resize', schedule);
  // iOS 旋转后第一帧量到的可能仍是旧尺寸，补一拍再算一次
  const late = window.setTimeout(schedule, 250);
  return () => {
    window.clearTimeout(late);
    if (frame) window.cancelAnimationFrame(frame);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('orientationchange', schedule);
    vv?.removeEventListener('resize', schedule);
  };
}

export function useViewport(): Viewport {
  return useSyncExternalStore(subscribeViewport, getViewport, getViewport);
}
