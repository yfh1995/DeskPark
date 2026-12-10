/**
 * 全屏 / 横屏能力封装（浏览器原生 API 的薄包装）。
 *
 * 能力边界（UI 不要假装全能）：
 * - `Element.requestFullscreen()`：桌面与 Android Chrome 可用；iPhone Safari 完全不支持
 *   （只有 iPad Safari 支持），微信内置浏览器多数不支持。
 * - `screen.orientation.lock()`：只有在全屏状态下才可能成功，且 iOS Safari 不支持。
 *
 * 所以对外只有一条路径：能全屏就全屏并尽量锁横屏，失败时返回枚举交给调用方
 * 给一次可执行提示，任何分支都不抛错、不阻塞。
 */
import { useSyncExternalStore } from 'react';
import { toast } from '../components/ui';

export type EnterFullscreenResult = 'locked' | 'fullscreen-only' | 'unsupported' | 'failed';

/** iPhone Safari（没有 Fullscreen API）唯一可执行的路径。 */
export const IOS_FULLSCREEN_HINT = 'iPhone 请在浏览器菜单里「添加到主屏幕」，从桌面打开即为全屏';
export const OTHER_FULLSCREEN_HINT =
  '当前浏览器不支持全屏，请在菜单里「添加到主屏幕」，从桌面打开即为全屏';

let locked = false;

/** @types 里的 ScreenOrientation 没有 lock()（iOS 不支持），这里按可选补齐。 */
type LockableOrientation = ScreenOrientation & {
  lock?: (orientation: 'landscape') => Promise<void>;
  unlock?: () => void;
};
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** 解除横屏锁（只在确实锁过时调用，避免多余异常）。 */
function unlockOrientation(): void {
  if (!locked) return;
  locked = false;
  try {
    screen.orientation?.unlock?.();
  } catch {
    /* 不支持 unlock 的内核直接忽略 */
  }
}

/** 是否以「添加到主屏幕」的独立窗口打开（iOS 无 Fullscreen API 时的全屏形态）。 */
export function isStandalone(): boolean {
  try {
    if (window.matchMedia('(display-mode: standalone)').matches) return true;
  } catch {
    /* ignore */
  }
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

if (typeof document !== 'undefined') {
  // 用户按 Esc / 手势退出全屏时同步解锁，避免朝向锁残留
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) unlockOrientation();
    emit();
  });
  window.addEventListener('orientationchange', emit);
  // 页面卸载（含进后台被回收）时解锁：不把全局朝向状态带到下一次进入
  window.addEventListener('pagehide', unlockOrientation);
}

/** 当前环境是否可能进入全屏（iPhone Safari 为 false）。 */
export function canFullscreen(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.fullscreenEnabled === true &&
    typeof document.documentElement.requestFullscreen === 'function'
  );
}

export function isFullscreen(): boolean {
  return typeof document !== 'undefined' && document.fullscreenElement !== null;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** 订阅 fullscreenchange / orientationchange，返回当前是否处于全屏。 */
export function useFullscreen(): boolean {
  return useSyncExternalStore(subscribe, isFullscreen, () => false);
}

/**
 * 进入全屏并尽量锁定横屏。
 * 返回值：`locked`（全屏 + 横屏锁）/ `fullscreen-only`（只进了全屏）/
 * `unsupported`（浏览器没有全屏能力，iPhone Safari）/ `failed`（调用被拒绝）。
 */
export async function enterTableFullscreen(): Promise<EnterFullscreenResult> {
  if (!canFullscreen()) return 'unsupported';
  try {
    await document.documentElement.requestFullscreen();
  } catch {
    return 'failed';
  }
  const orientation = screen.orientation as LockableOrientation | undefined;
  if (typeof orientation?.lock !== 'function') return 'fullscreen-only';
  try {
    await orientation.lock('landscape');
    locked = true;
    return 'locked';
  } catch {
    // 桌面浏览器 / iOS：全屏成功但锁不了朝向，属于正常降级
    return 'fullscreen-only';
  }
}

export async function exitTableFullscreen(): Promise<void> {
  if (typeof document === 'undefined') return;
  if (!document.fullscreenElement) {
    unlockOrientation();
    return;
  }
  try {
    await document.exitFullscreen();
  } catch {
    /* 已经被其他入口退出时忽略 */
  }
  unlockOrientation();
}

/**
 * 顶栏按钮与竖屏提示共用的入口：按当前状态进入 / 退出全屏，
 * 并针对结果给一次提示（不做成点了没反应的按钮）。
 */
export async function toggleTableFullscreen(): Promise<void> {
  if (isFullscreen()) {
    await exitTableFullscreen();
    return;
  }
  const result = await enterTableFullscreen();
  if (result === 'locked') toast('已全屏并锁定横屏，点「退出全屏」返回');
  else if (result === 'fullscreen-only') toast('已进入全屏；当前浏览器不支持锁定横屏，可手动旋转');
  else if (result === 'failed') toast('进入全屏失败，请重试或添加到主屏幕后再试', 'error');
  else if (isStandalone()) toast('已从主屏幕打开，当前就是全屏显示');
  else
    toast(/iPhone|iPod/i.test(navigator.userAgent) ? IOS_FULLSCREEN_HINT : OTHER_FULLSCREEN_HINT);
}
