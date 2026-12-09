import type { dkg as DKG } from '@park/engine';
import { mj } from '@park/engine';
import type { SpeechPriority } from '../../lib/speech';
import { registerSpeechPlayer, speak, speechVolumeGain } from '../../lib/speech';
import { settings } from '../../lib/store';

/**
 * 崇州断卡钩的语音播报：事件 → 台词 → 播放。
 *
 * 播放优先级（与 `lib/speech.ts` 同一套）：
 *   出牌（low） < 碰 / 杠 / 报胡（mid） < 胡 / 自摸 / 抢杠 / 请胡（high）
 *
 * 链路：预生成音频包（`public/audio/dkg/*.mp3`，按「动词 + 牌名」两段拼接）
 *   → 音频缺失 / 解码失败时降级 Web Speech（`lib/speech.ts`）
 *   → 两者都不可用时静默，绝不抛错、不弹窗、不阻塞对局。
 *
 * 只播公开信息：不带座位号（1 秒节拍下音节会跨拍），不报点炮者。
 */

export interface SpeechSeg {
  /** 音频包文件名（不含扩展名）；空串表示这条没有录音 */
  clip: string;
  /** 台词（Web Speech 降级与字幕用） */
  text: string;
}

export interface DkgSpeech {
  segs: SpeechSeg[];
  /** 拼接后的整句（降级播报用） */
  text: string;
  priority: SpeechPriority;
}

const RANK: Record<SpeechPriority, number> = { low: 0, mid: 1, high: 2 };
/** 音频包目录（跟着 Vite 的 base 走） */
const BASE = `${import.meta.env.BASE_URL}audio/dkg/`;
/** 同座位 300ms 内的重复事件合并（与 lib/speech 同口径） */
const MERGE_MS = 300;
/** 单条音频兜底超时：文件存在但不 ended 时不让序列卡死 */
const CLIP_TIMEOUT_MS = 3000;

const KONG_CLIP: Record<DKG.KongType, string> = { an: 'angang', zhi: 'zhigang', ba: 'bugang' };
const KONG_TEXT: Record<DKG.KongType, string> = { an: '暗杠', zhi: '直杠', ba: '补杠' };

/**
 * 牌名：断卡钩只有条、筒两门，其余花色没有录音（返回 null）。
 * 一条按牌桌口语读作「幺鸡」——音频包与 Web Speech 用同一份台词，两条路一致。
 */
function tileSeg(kind: number): SpeechSeg | null {
  const suit = mj.kindSuit(kind);
  const stem = suit === 'tiao' ? 'tiao' : suit === 'tong' ? 'tong' : null;
  if (!stem) return null;
  const rank = mj.kindRank(kind);
  if (suit === 'tiao' && rank === 1) return { clip: 'tiao1', text: '幺鸡' };
  return { clip: `${stem}${rank}`, text: mj.kindName(kind) };
}

function build(
  verb: SpeechSeg | null,
  tile: SpeechSeg | null,
  priority: SpeechPriority,
): DkgSpeech {
  const segs = verb ? (tile ? [verb, tile] : [verb]) : tile ? [tile] : [];
  return { segs, text: segs.map((s) => s.text).join(''), priority };
}

/**
 * 事件 → 台词（纯函数）。
 * 口径对齐引擎 `log.ts` 的 `eventText`：碰 / 暗杠 / 直杠 / 补杠 / 胡 / 自摸 / 抢杠 / 请胡 / 报胡。
 * 「不报胡」不播；「胡」带上亮出的那张牌名（`DkgPlayerView.winTile` 是公开信息），
 * 但绝不提点炮者。
 */
export function dkgSpeech(v: DKG.DkgView, e: DKG.DkgEvent): DkgSpeech | null {
  switch (e.type) {
    case 'peng':
      return build({ clip: 'peng', text: '碰' }, tileSeg(e.kind), 'mid');
    case 'gang': {
      const kong = e.kongType ?? 'an';
      return build({ clip: KONG_CLIP[kong], text: KONG_TEXT[kong] }, tileSeg(e.kind), 'mid');
    }
    case 'hu': {
      const win = v.players[e.seat]?.winTile ?? null;
      return build({ clip: 'hu', text: '胡' }, win ? tileSeg(mj.kindOf(win)) : null, 'high');
    }
    case 'zimo':
      return build({ clip: 'zimo', text: '自摸' }, null, 'high');
    case 'rob':
      return build({ clip: 'qianggang', text: '抢杠' }, null, 'high');
    case 'qing':
      return build({ clip: 'qinghu', text: '请胡' }, null, 'high');
    case 'bao':
      return e.declare ? build({ clip: 'baohu', text: '报胡' }, null, 'mid') : null;
    case 'discard': {
      // 出牌只念牌名（口语上「出牌」是废话）；牌种映射不到就整条不播
      const tile = tileSeg(e.kind);
      return tile ? build(null, tile, 'low') : null;
    }
    default:
      return null;
  }
}

/** 当前设置是否允许播这条事件 */
export function speechModeAllows(e: DKG.DkgEvent): boolean {
  const mode = settings.get().speech;
  if (mode === 'off') return false;
  if (mode === 'all') return true;
  return e.type !== 'discard';
}

// ---------------------------------------------------------------------------
// 播放层：单个复用的 HTMLAudioElement，按段顺序播放

let audio: HTMLAudioElement | null = null;
let primed = false;
/** 代际号：新的播报抢占旧的，旧序列看到代际变了就静默收尾 */
let gen = 0;
let playing: SpeechPriority | null = null;
let lastSeat = -1;
let lastAt = 0;
let lastText = '';

function element(): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null;
  if (audio) return audio;
  try {
    const el = new Audio();
    el.preload = 'auto';
    el.setAttribute('playsinline', '');
    el.volume = speechVolumeGain();
    audio = el;
    return el;
  } catch {
    return null;
  }
}

function stopPack(): void {
  if (!audio) return;
  try {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  } catch {
    /* ignore */
  }
}

/** 播放单段音频：成功返回 true；文件缺失 / 解码失败 / 被抢占返回 false */
function playClip(clip: string, my: number): Promise<boolean> {
  const el = element();
  if (!el || !clip) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      el.removeEventListener('ended', onEnd);
      el.removeEventListener('error', onError);
      window.clearTimeout(timer);
      resolve(ok);
    };
    const onEnd = () => done(my === gen && !el.error);
    const onError = () => done(false);
    const timer = window.setTimeout(() => done(false), CLIP_TIMEOUT_MS);
    el.addEventListener('ended', onEnd);
    el.addEventListener('error', onError);
    try {
      el.volume = speechVolumeGain();
      el.src = `${BASE}${clip}.mp3`;
      const p = el.play();
      if (p) p.catch(() => done(false));
    } catch {
      done(false);
    }
  });
}

async function playPack(segs: SpeechSeg[], my: number): Promise<boolean> {
  for (const seg of segs) {
    if (my !== gen) return true; // 被更高优先级抢占：安静收尾
    if (!(await playClip(seg.clip, my))) return false;
  }
  return true;
}

/**
 * 播一条事件台词：音频包优先，失败降级 Web Speech。
 * 与大字提示同频（1 秒节拍），因此不排队——同一时刻只保留最新一条。
 */
function say(speech: DkgSpeech, seat: number): void {
  const rank = RANK[speech.priority];
  if (playing && rank < RANK[playing]) return; // 低优先级遇到正在播的高优先级：丢弃
  if (playing) stopPack(); // 同级或更高：最新一条优先，避免 1 秒节拍下积压
  playing = speech.priority;
  gen += 1;
  const my = gen;
  const { text, priority, segs } = speech;
  void (async () => {
    const ok = await playPack(segs, my);
    if (my !== gen) return;
    playing = null;
    if (ok) return;
    // 音频包缺失 / 解码失败 / 播放未获授权 → Web Speech
    speak(text, { priority, seat });
  })();
}

/** 牌桌事件入口：设置过滤 → 台词映射 → 播放 */
export function announceDkg(v: DKG.DkgView, e: DKG.DkgEvent): void {
  if (!speechModeAllows(e)) return;
  const speech = dkgSpeech(v, e);
  if (!speech) return;
  const now = Date.now();
  // 同座位 300ms 内：完全重复的事件只播一次
  if (e.seat === lastSeat && now - lastAt < MERGE_MS && speech.text === lastText) return;
  lastSeat = e.seat;
  lastAt = now;
  lastText = speech.text;
  say(speech, e.seat);
}

/** 手势内预热：创建并解锁复用元素（iOS/微信必须先有用户手势才允许出声） */
export function primeDkgSpeech(): void {
  const el = element();
  if (!el || primed) return;
  primed = true;
  try {
    el.muted = true;
    el.src = `${BASE}peng.mp3`;
    const p = el.play();
    if (p) {
      p.then(() => {
        el.pause();
        el.muted = false;
        el.removeAttribute('src');
        el.load();
      }).catch(() => {
        el.muted = false;
      });
    } else {
      el.muted = false;
    }
  } catch {
    el.muted = false;
  }
}

/** 停掉音频包播报（切到后台、离开牌桌）；Web Speech 队列由 lib/speech 自己停 */
export function stopDkgSpeech(): void {
  gen += 1;
  playing = null;
  lastSeat = -1;
  lastAt = 0;
  lastText = '';
  stopPack();
}

// 手势解锁 / 切后台停播统一由 TableShell 的那一个监听触发（见 lib/speech 的注册表），
// 玩法侧不再自己挂 pointerdown / visibilitychange。
registerSpeechPlayer({ prime: primeDkgSpeech, stop: stopDkgSpeech });
