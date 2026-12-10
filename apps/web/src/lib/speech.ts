import { settings } from './store';

/**
 * 语音播报的 Web Speech 兜底层（不依赖任何音频文件）。
 *
 * 牌桌语音优先播放预生成的音频包（见 `games/dkg/speech.ts`）；只有在音频包
 * 缺失 / 解码失败时才降级到这里，两者都不可用时静默——任何一步都不抛错、不弹窗。
 *
 * 防拖沓的硬约束（1 秒节拍下多条事件容易叠成一串）：
 * - **同级或更高 → 抢占**：新词条到就掐掉正在播的、清空队列，队列上限 1 条，任何时刻
 *   都不积压（快节奏下被丢的永远是旧的那条，新事件一定会开口）；
 * - **更低 → 让位**：低优先级新词条直接丢弃，让正在播的碰 / 杠 / 胡念完，不被出牌打断；
 * - 同座位 300ms 内的重复词条合并（同文丢、异文替换，避免一个座位连报两遍）；
 * - `onend` + 8 秒看门狗复位，任何浏览器卡死都不会把队列锁死。
 *
 * 旧口径是「队列上限 2 + 低优先级遇到高优先级直接丢 + 只有高优先级才抢断（同级排队）」，
 * 在 250ms 连刷时会把新词条排队等上一句念完，实测越播越落后（最大积压 2 条、
 * 出口时刻落后事件 150ms 以上）。用户要的是"跟上"，不是"一句不落"，故同级改成抢占；
 * 同时保留"低优先级让位"，因为用户抱怨的是滞后，不是"胡被出牌打断"。
 */

export type SpeechPriority = 'low' | 'mid' | 'high';

/** 优先级权重：出牌 < 碰 / 杠 / 报胡 < 胡 / 自摸 / 抢杠 / 请胡 */
const RANK: Record<SpeechPriority, number> = { low: 0, mid: 1, high: 2 };
/**
 * 队列上限：抢占制下最多 1 条 —— 新词条到就把队列换成它自己，永不排队。
 * 保留这个常量是为了把"不积压"这条不变量写死在代码里（快节奏下积压 = 越播越落后）。
 */
const MAX_QUEUE = 1;
/** 一句话最多占 8 秒，超时就复位（某些 WebView 的 onend 会丢） */
const WATCHDOG_MS = 8000;
/** 同座位合并窗口 */
const MERGE_MS = 300;
/** 三档音量 → 实际增益（语音听感上不宜满量） */
const GAIN: Record<string, number> = { low: 0.4, mid: 0.7, high: 1 };

/** 当前设置对应的播报音量（0~1），音频包与 Web Speech 共用 */
export function speechVolumeGain(): number {
  return GAIN[settings.get().speechVolume] ?? GAIN.mid;
}

interface Line {
  text: string;
  priority: SpeechPriority;
  seat: number;
  rate?: number;
  volume?: number;
}

let zhVoice: SpeechSynthesisVoice | null = null;
/** voices 是否已就绪：iOS/微信首帧 getVoices() 恒为空，必须等 voiceschanged */
let voicesSettled = false;
let voiceHookInstalled = false;
let primed = false;
let current: Line | null = null;
let queue: Line[] = [];
let watchdog: number | null = null;
let lastSeat = -1;
let lastText = '';
let lastAt = 0;

function api(): SpeechSynthesis | null {
  try {
    return typeof window !== 'undefined' && 'speechSynthesis' in window
      ? window.speechSynthesis
      : null;
  } catch {
    return null;
  }
}

function pickVoice(list: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  return (
    list.find((v) => /^zh[-_]CN/i.test(v.lang) && v.localService) ??
    list.find((v) => /^zh[-_]CN/i.test(v.lang)) ??
    list.find((v) => /^zh/i.test(v.lang)) ??
    list.find((v) => /chinese|mandarin|普通话|中文/i.test(v.name)) ??
    null
  );
}

function refreshVoices(): void {
  const synth = api();
  if (!synth) return;
  try {
    const list = synth.getVoices();
    if (!list.length) return; // 还没就绪，等 voiceschanged
    voicesSettled = true;
    const next = pickVoice(list);
    if (next) zhVoice = next;
  } catch {
    /* ignore */
  }
}

function hookVoices(synth: SpeechSynthesis): void {
  if (voiceHookInstalled) return;
  voiceHookInstalled = true;
  try {
    synth.addEventListener('voiceschanged', refreshVoices);
  } catch {
    /* 老 WebView 没有 addEventListener：靠每次 speak 前 refreshVoices 兜住 */
  }
}

/**
 * 是否具备中文语音能力。
 * iOS/微信首帧 voices 为空时返回乐观的 true（等 voiceschanged 就绪后自然生效），
 * 只有明确读到了 voices 列表却找不到中文音色时才判定不可用。
 */
export function speechSupported(): boolean {
  const synth = api();
  if (!synth) return false;
  hookVoices(synth);
  if (!voicesSettled) refreshVoices();
  if (!voicesSettled) return true;
  return zhVoice !== null;
}

/**
 * 各玩法可以挂上自己的播放器：全局只有 TableShell 挂一次 pointerdown/touchend 与
 * visibilitychange，再由这里统一回调，避免每个玩法各挂一套监听。
 */
export interface SpeechPlayer {
  /** 手势内预热（解锁自动播放） */
  prime?: () => void;
  /** 切后台 / 离开牌桌时停播 */
  stop?: () => void;
}
const players = new Set<SpeechPlayer>();
let flushingPrime = false;
let flushingStop = false;

export function registerSpeechPlayer(player: SpeechPlayer): () => void {
  players.add(player);
  return () => {
    players.delete(player);
  };
}

function runHook<T extends keyof SpeechPlayer>(key: T): void {
  for (const p of players) {
    try {
      p[key]?.();
    } catch {
      /* 单个播放器出错不影响其他玩法 */
    }
  }
}

/** 手势内调用一次：解锁 iOS/微信的语音合成许可，并挂上 voiceschanged */
export function primeSpeech(): void {
  const synth = api();
  if (synth) {
    hookVoices(synth);
    refreshVoices();
    if (!primed) {
      primed = true;
      try {
        const warm = new SpeechSynthesisUtterance(' ');
        warm.volume = 0;
        warm.lang = 'zh-CN';
        synth.speak(warm);
      } catch {
        /* ignore */
      }
    }
  }
  // 音频包的预热与语音合成解耦：即使没有 speechSynthesis 也要跑
  if (flushingPrime) return;
  flushingPrime = true;
  try {
    runHook('prime');
  } finally {
    flushingPrime = false;
  }
}

function clearWatchdog(): void {
  if (watchdog !== null) {
    window.clearTimeout(watchdog);
    watchdog = null;
  }
}

function finish(line: Line): void {
  if (current !== line) return; // 看门狗/抢断产生的过期回调
  current = null;
  clearWatchdog();
  pump();
}

function pump(): void {
  const synth = api();
  if (!synth || current || !queue.length) return;
  const line = queue.shift()!;
  let u: SpeechSynthesisUtterance;
  try {
    u = new SpeechSynthesisUtterance(line.text);
  } catch {
    return;
  }
  const s = settings.get();
  u.lang = 'zh-CN';
  u.rate = line.rate ?? s.speechRate;
  u.volume = line.volume ?? speechVolumeGain();
  if (zhVoice) u.voice = zhVoice;
  u.onend = () => finish(line);
  u.onerror = () => finish(line);
  current = line;
  clearWatchdog();
  watchdog = window.setTimeout(() => finish(line), WATCHDOG_MS);
  try {
    synth.speak(u);
  } catch {
    finish(line);
  }
}

function preempt(synth: SpeechSynthesis): void {
  current = null;
  clearWatchdog();
  try {
    synth.cancel();
    // Chrome 在 cancel 之后偶尔会停留在 paused，补一次 resume 才继续出声
    synth.resume();
  } catch {
    /* ignore */
  }
}

/**
 * 播报一句话；不可用时静默返回 false。
 *
 * 抢占规则与音频包一致：
 * - 新词条优先级 ≥ 正在播的 → 掐掉正在播的、队列清空，新词条立刻开口（反滞后）；
 * - 新词条优先级更低 → 丢弃新词条，让正在播的念完（保护碰 / 杠 / 胡 不被出牌打断）。
 */
export function speak(
  text: string,
  opts: { priority?: SpeechPriority; seat?: number; rate?: number; volume?: number } = {},
): boolean {
  const line = text.trim();
  const synth = api();
  if (!synth || !line) return false;
  if (!speechSupported()) return false;

  const priority = opts.priority ?? 'mid';
  const seat = opts.seat ?? -1;
  const now = Date.now();

  // 优先级保护：低优先级让位给正在播的高优先级，直接丢弃新词条
  if (current && RANK[priority] < RANK[current.priority]) return false;

  // 同座位 300ms 内：完全同文丢弃，不同文把该座位还没播的旧词条替换掉
  if (seat >= 0 && seat === lastSeat && now - lastAt < MERGE_MS) {
    if (line === lastText) return false;
    queue = queue.filter((q) => q.seat !== seat);
  }
  lastSeat = seat;
  lastText = line;
  lastAt = now;

  // 同级或更高：抢占。队列换成这一条（上限见 MAX_QUEUE），不做"等上一条念完"的排队。
  if (current) preempt(synth);
  queue = [{ text: line, priority, seat, rate: opts.rate, volume: opts.volume }];
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  pump();
  return true;
}

/** 立即停止播报并清空队列（切后台、离开对局时调用） */
export function stopSpeech(): void {
  queue = [];
  lastSeat = -1;
  lastAt = 0;
  lastText = '';
  const hadCurrent = current !== null;
  current = null;
  clearWatchdog();
  const synth = api();
  if (synth && hadCurrent) {
    try {
      synth.cancel();
    } catch {
      /* ignore */
    }
  }
  // 各玩法自己的播放器（音频包）也要一起停
  if (flushingStop) return;
  flushingStop = true;
  try {
    runHook('stop');
  } finally {
    flushingStop = false;
  }
}
