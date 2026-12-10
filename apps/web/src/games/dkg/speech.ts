import type { dkg as DKG } from '@park/engine';
import { mj } from '@park/engine';
import {
  audioPackReady,
  loadAudioPack,
  playAudioPack,
  primeAudioPack,
  stopAudioPack,
} from '../../lib/audio-pack';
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

/** 音频包目录（跟着 Vite 的 base 走） */
const BASE = `${import.meta.env.BASE_URL}audio/dkg/`;
/** 同座位 300ms 内的重复事件合并（与 lib/speech 同口径） */
const MERGE_MS = 300;
/**
 * 音频包词表（27 条 = 9 动词 + 18 牌名）。
 * 与 `scripts/gen-dkg-voice.sh` 的 WORDS 一一对应：改词条时脚本、mp3、这里三处同步。
 */
const CLIPS = [
  'angang',
  'baohu',
  'bugang',
  'hu',
  'peng',
  'qianggang',
  'qinghu',
  'zhigang',
  'zimo',
  ...Array.from({ length: 9 }, (_, i) => `tiao${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `tong${i + 1}`),
] as const;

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
 *
 * 带不带牌名（用户 12-10 拍板）：
 * - **碰 / 杠(暗直补) / 抢杠 只说动词，不带牌名** —— 「碰」0.57s 而不是「碰 + 二条」1.44s，
 *   句子短了就更容易在 1 秒节拍内念完，也就更不会因为「还在播」而挡掉下一条。
 * - 出牌只念牌名（早前拍板）。
 * - 胡 / 自摸 / 请胡 / 报胡 仍按原口径（胡带亮出的牌名）。
 * 音频包与 Web Speech 用同一份 `text`，两条路永远一致。
 * 「不报胡」不播；「胡」带上亮出的那张牌名（`DkgPlayerView.winTile` 是公开信息），
 * 但绝不提点炮者。
 */
export function dkgSpeech(v: DKG.DkgView, e: DKG.DkgEvent): DkgSpeech | null {
  switch (e.type) {
    case 'peng':
      // 只念「碰」，不带牌名
      return build({ clip: 'peng', text: '碰' }, null, 'mid');
    case 'gang': {
      const kong = e.kongType ?? 'an';
      // 只念「暗杠 / 直杠 / 补杠」，不带牌名
      return build({ clip: KONG_CLIP[kong], text: KONG_TEXT[kong] }, null, 'mid');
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
// 播放层：Web Audio 预解码包（见 `lib/audio-pack.ts`）
//
// 旧实现是单个复用的 <audio>：每条 clip 换一次 src（冷启动）、「动词 + 牌名」两段
// 串行 await（实测段间 60ms 空档）、停止要 pause + 清 src + load 三步。快节奏下
// 这些直接变成可听见的滞后与陈旧播报（牌桌实例实测：250ms 节拍里 12 条只有 7 条
// 出声，其中 1 条是 437ms 前那条事件的旧台词）。
//
// 现在：整包 27 条 decodeAudioData 一次进内存，播报只是按 ctx 时间线排期，
// 起播零冷启动、段间 0ms、stop() 立即生效。

let primed = false;
/** 代际号：新的播报抢占旧的，旧序列的 onended 看到代际变了就不复位状态 */
let gen = 0;
let playing: SpeechPriority | null = null;
/** 本条排期结束的时刻：超过它就是"早该停了"，用来兜底复位 playing（onended 丢了也不会卡死） */
let playingUntil = 0;
let lastSeat = -1;
let lastAt = 0;
let lastText = '';

/** 优先级权重：出牌 < 碰 / 杠 / 报胡 < 胡 / 自摸 / 抢杠 / 请胡 */
const RANK: Record<SpeechPriority, number> = { low: 0, mid: 1, high: 2 };

/** 预解码整包（幂等）：进牌桌时就开始，不等第一条事件 */
function preload(): void {
  if (audioPackReady(CLIPS)) return;
  // 失败（部署缺文件等）由 playAudioPack 返回 0 触发降级，这里不需要额外处理
  void loadAudioPack(BASE, CLIPS).catch(() => {});
}

/**
 * 播一条事件台词：音频包优先，失败降级 Web Speech。返回是否真的播了。
 *
 * 抢占规则（两档，缺一不可）：
 * - **新事件优先级 ≥ 正在播的 → 立刻抢占**。这是反滞后的主路径：出牌↔出牌、碰↔碰、
 *   任何同级连刷都在这里，新事件永远第一时间出声（实测新事件到停声 = 设备 outputLatency）。
 * - **新事件优先级更低 → 丢弃新事件，让正在播的念完**。真实牌局里「碰 二条」播到一半
 *   紧接着同一家出牌，若无条件抢占就只听到「三条」、听不出刚碰了什么；胡 / 自摸被
 *   一张弃牌掐断更糟。用户抱怨的是滞后，不是"胡被出牌打断"。
 *
 * 因此被丢的永远是**低优先级的新事件**这条，高优先级播报不会被出牌吃掉。
 */
function say(speech: DkgSpeech, seat: number): boolean {
  // 兜底：onended 丢了也不会卡死
  if (playing && Date.now() > playingUntil) playing = null;
  // 优先级保护：低优先级让位，直接丢弃新事件
  if (playing && RANK[speech.priority] < RANK[playing]) return false;
  gen += 1;
  const my = gen;
  const totalMs = playAudioPack(clips(speech), speechVolumeGain(), () => {
    if (my === gen) playing = null;
  });
  if (!totalMs) {
    playing = null;
    // 音频包不可用（未就绪 / 解码失败 / 无 AudioContext）→ Web Speech
    return speak(speech.text, { priority: speech.priority, seat });
  }
  playing = speech.priority;
  playingUntil = Date.now() + totalMs + 800;
  return true;
}

/** 这条台词对应的音频包 clip 名（空串段已在上游过滤，这里只防御） */
function clips(speech: DkgSpeech): string[] {
  return speech.segs.map((s) => s.clip).filter(Boolean);
}

/** 牌桌事件入口：设置过滤 → 台词映射 → 播放 */
export function announceDkg(v: DKG.DkgView, e: DKG.DkgEvent): void {
  if (!speechModeAllows(e)) return;
  const speech = dkgSpeech(v, e);
  if (!speech) return;
  const now = Date.now();
  // 同座位 300ms 内：完全重复的事件只播一次
  if (e.seat === lastSeat && now - lastAt < MERGE_MS && speech.text === lastText) return;
  // 只有真的开口了才记成「上一条已播台词」：被优先级丢弃的事件若也写这三者，
  // 会让紧随其后的同座位事件被 300ms 去重误吞
  if (!say(speech, e.seat)) return;
  lastSeat = e.seat;
  lastAt = now;
  lastText = speech.text;
}

/**
 * 手势内预热：恢复 AudioContext（iOS/微信必须先有用户手势才允许出声），
 * 并确保整包在解码（进牌桌时已开始，这里只兜底重试）。
 */
export function primeDkgSpeech(): void {
  primeAudioPack();
  if (primed && audioPackReady(CLIPS)) return;
  primed = true;
  preload();
}

/** 停掉音频包播报（切到后台、离开牌桌）；Web Speech 队列由 lib/speech 自己停 */
export function stopDkgSpeech(): void {
  gen += 1;
  playing = null;
  playingUntil = 0;
  lastSeat = -1;
  lastAt = 0;
  lastText = '';
  stopAudioPack();
}

// 进牌桌即预解码整包（模块随 DkgBoard 的 chunk 加载）：第一条事件到来时已经就绪，
// 不必等第一次播报才去取/解码。
preload();

// 手势解锁 / 切后台停播统一由 TableShell 的那一个监听触发（见 lib/speech 的注册表），
// 玩法侧不再自己挂 pointerdown / visibilitychange。
registerSpeechPlayer({ prime: primeDkgSpeech, stop: stopDkgSpeech });
