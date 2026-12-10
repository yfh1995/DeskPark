/**
 * 伪横屏：只把牌桌转 90° 做**视觉**横屏，不调 `requestFullscreen` / `screen.orientation`。
 *
 * 只在「浏览器没有 Fullscreen API（iPhone Safari 全系）+ 非 standalone 独立窗口
 * + 物理竖屏 + 当前玩法在白名单里」时成立；能真全屏的鸿蒙 / Android / 桌面继续走
 * `fullscreen.ts`。其它玩法竖屏本来就不显示这枚按钮，行为与引入本模块前一致。
 */
import { useSyncExternalStore } from 'react';
import { toast } from '../components/ui';
import { canFullscreen, isStandalone } from './fullscreen';

/** 伪横屏白名单：只给 dkg 打开。别的玩法要放开，得先补它自己的旋转态布局。 */
const GAMES = new Set(['dkg']);
const PORTRAIT = '(orientation: portrait)';

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((f) => f());
let on = false;

function portrait(): boolean {
  try {
    return window.matchMedia(PORTRAIT).matches;
  } catch {
    return window.innerHeight >= window.innerWidth;
  }
}

/** 反向竖屏（倒着拿手机）：再叠 90° 会成 270°，宁可退出也不要双重旋转 */
function reversed(): boolean {
  try {
    return screen.orientation?.type === 'portrait-secondary';
  } catch {
    return false;
  }
}

/** 当前环境能否进入伪横屏（按钮该显示「横屏」而不是「全屏」） */
function can(game: string): boolean {
  return (
    typeof window !== 'undefined' &&
    GAMES.has(game) &&
    !canFullscreen() &&
    !isStandalone() &&
    portrait() &&
    !reversed()
  );
}

/** 唯一写入口：切 html 属性（给 .table 之外的 toast 宿主用）并通知订阅者 */
function apply(next: boolean): void {
  if (on === next) return;
  on = next;
  if (on) document.documentElement.dataset.rot = 'pl';
  else delete document.documentElement.dataset.rot;
  emit();
}

export function enterPseudoLandscape(game: string): void {
  if (!can(game)) return;
  apply(true);
  // 画面已侧倒，这句是唯一的「请转手机」提示，文案必须可执行
  toast('请把手机横过来（画面已转 90°），点同一图标可退出');
}

export function exitPseudoLandscape(): void {
  apply(false);
}

if (typeof window !== 'undefined') {
  const sync = () => {
    // 物理转成横屏 / 反向竖屏：自动退出，避免界面歪 90° 或 270°；转回竖屏不自动进入
    if (on && (!portrait() || reversed())) apply(false);
    else emit(); // 朝向变了按钮文案要跟着换（横屏 / 全屏）
  };
  window.addEventListener('orientationchange', sync);
  // CDP 的 setDeviceMetricsOverride 只触发 resize，双源才能测到转屏
  window.addEventListener('resize', sync);
  window.matchMedia(PORTRAIT).addEventListener('change', sync);
  window.addEventListener('pagehide', () => apply(false));
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function usePseudoLandscape(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => on,
    () => false,
  );
}

export function usePseudoAvailable(game: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => can(game),
    () => false,
  );
}
