/**
 * 音频包播放器（Web Audio）。
 *
 * 为什么不再用 `<audio>`：每条 clip 都要换 src 触发一次隐式 load（冷启动），
 * 「动词 + 牌名」两段只能串行 await（段间 40–80ms 空档），停下要
 * `pause()` + `removeAttribute('src')` + `load()` 三步才生效，而且 `ended`
 * 不可靠时只能靠超时兜底。快节奏牌局里这些都直接变成可听见的滞后。
 *
 * 这里改成 `decodeAudioData` + `AudioBufferSourceNode`：
 * - 整包 27 条约 110KB，解码后常驻内存（约 1.5MB），之后零冷启动；
 * - 多段按 `ctx.currentTime` 连续排期，段间无缝隙；
 * - `stop()` 直接 `source.stop()`，是"立刻"而不是"下一拍"。
 *
 * 不依赖任何第三方库，也没有 DOM 结构假设；拿不到 AudioContext 时 `play()`
 * 返回 false，由调用方降级到 Web Speech。
 */

/** 起播预留：start() 排在当前时刻之后一点，避免"计划时间已经过去"导致丢头 */
const LEAD_S = 0.006;
/** 整包最多重试次数（部署缺文件时会一直失败，别每条事件都去 fetch 一遍） */
const MAX_ATTEMPTS = 2;

export interface AudioPackStats {
  /** 已解码 clip 数 */
  clips: number;
  /** 首次整包解码耗时（ms）；未完成或失败为 -1 */
  decodeMs: number;
  /** AudioContext 状态 */
  state: string;
  /** 失败次数 */
  attempts: number;
}

let ctx: AudioContext | null = null;
const buffers = new Map<string, AudioBuffer>();
let loading: Promise<number> | null = null;
let decodeMs = -1;
let attempts = 0;
let active: AudioBufferSourceNode[] = [];
let activeGain: GainNode | null = null;

type Ctor = typeof AudioContext;

function context(): AudioContext | null {
  if (ctx) return ctx;
  if (typeof window === 'undefined') return null;
  try {
    const ctor = (window.AudioContext ??
      (window as unknown as { webkitAudioContext?: Ctor }).webkitAudioContext) as Ctor | undefined;
    if (!ctor) return null;
    ctx = new ctor();
    return ctx;
  } catch {
    return null;
  }
}

/** 手势内调用：创建并恢复 AudioContext（iOS / 微信必须先有用户手势才允许出声） */
export function primeAudioPack(): void {
  const ac = context();
  if (!ac) return;
  if (ac.state === 'suspended') {
    try {
      void ac.resume().catch(() => {});
    } catch {
      /* ignore */
    }
  }
}

/** 是否已经整包就绪（未就绪时调用方走降级链路） */
export function audioPackReady(clips: readonly string[]): boolean {
  for (const clip of clips) if (!buffers.has(clip)) return false;
  return true;
}

/**
 * 预解码整包（可重复调用，复用同一个 promise）。
 * 返回解码耗时 ms；-1 表示不可用（没有 AudioContext 或已超过重试上限）。
 */
export function loadAudioPack(base: string, clips: readonly string[]): Promise<number> {
  if (loading) return loading;
  if (attempts >= MAX_ATTEMPTS) return Promise.resolve(-1);
  const ac = context();
  if (!ac) return Promise.resolve(-1);
  const missing = clips.filter((clip) => !buffers.has(clip));
  if (!missing.length) return Promise.resolve(-1);
  attempts += 1;
  const t0 = performance.now();
  loading = Promise.all(
    missing.map(async (clip) => {
      const res = await fetch(`${base}${clip}.mp3`);
      if (!res.ok) throw new Error(`audio ${clip}: ${res.status}`);
      const buf = await ac.decodeAudioData(await res.arrayBuffer());
      buffers.set(clip, buf);
    }),
  )
    .then(() => {
      decodeMs = performance.now() - t0;
      loading = null;
      return decodeMs;
    })
    .catch((err: unknown) => {
      // 解码失败：保留已解出的部分，下一次调用重试（最多 MAX_ATTEMPTS 次）
      decodeMs = -1;
      loading = null;
      throw err;
    });
  // 调用方通常不 await（预加载），这里挂一个空的 catch 避免 unhandled rejection
  void loading.catch(() => {});
  return loading;
}

/**
 * 播一段 clip 序列（按顺序、段间无缝）。
 * 返回这条播报排期后的总时长（ms）；0 表示播不了（没有 AudioContext /
 * clip 还没解码 / 解码失败），调用方据此降级到 Web Speech。
 */
export function playAudioPack(
  clips: readonly string[],
  volume: number,
  onEnd?: () => void,
): number {
  const ac = context();
  if (!ac || !clips.length) return 0;
  if (!audioPackReady(clips)) return 0;
  if (ac.state === 'suspended') {
    try {
      void ac.resume().catch(() => {});
    } catch {
      /* ignore */
    }
  }
  stopAudioPack();
  const gain = ac.createGain();
  gain.gain.value = volume;
  gain.connect(ac.destination);
  activeGain = gain;
  // 从"现在 + 一点预留"开始按各段时长连续排期：段间间隔恒为 0
  let at = ac.currentTime + LEAD_S;
  const start = at;
  const nodes: AudioBufferSourceNode[] = [];
  for (const clip of clips) {
    const buf = buffers.get(clip);
    if (!buf) continue;
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(gain);
    src.start(at);
    at += buf.duration;
    nodes.push(src);
    active.push(src);
  }
  if (!nodes.length) {
    stopAudioPack();
    return 0;
  }
  nodes[nodes.length - 1].onended = () => {
    clearActive();
    onEnd?.();
  };
  return Math.round((at - start) * 1000);
}

function clearActive(): void {
  active = [];
  if (activeGain) {
    try {
      activeGain.disconnect();
    } catch {
      /* ignore */
    }
    activeGain = null;
  }
}

/** 立刻止住正在播的音频（抢占 / 切后台 / 离开牌桌） */
export function stopAudioPack(): void {
  for (const src of active) {
    try {
      src.onended = null;
      src.stop();
    } catch {
      /* 已经结束的源再 stop 会抛，忽略 */
    }
    try {
      src.disconnect();
    } catch {
      /* ignore */
    }
  }
  clearActive();
}

/** 播放层自检（不进产物路径，仅供真机排查/验收采样） */
export function audioPackStats(): AudioPackStats {
  return {
    clips: buffers.size,
    decodeMs,
    state: ctx ? ctx.state : 'none',
    attempts,
  };
}
