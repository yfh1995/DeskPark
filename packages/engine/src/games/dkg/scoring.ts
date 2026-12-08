import { kindRank } from '../../mahjong/tiles';
import {
  combinedCounts,
  countGou,
  countKa,
  decompsOf,
  hasTerminal,
  isAll258,
  isAllPung,
  isAllTerminal,
  isPureSuit,
  isQingHand,
} from './rules';
import type {
  AddFanId,
  BaseFanId,
  DkgOptions,
  FanCap,
  FanId,
  FanItem,
  HandValue,
  MeldShape,
  WinContext,
  WinScore,
} from './types';

/**
 * 断卡钩计分。
 *
 * 定稿口径（Q3 / Q4 / Q6）：
 * - 基础牌型 **可叠加**（平胡 0、大对子 1、清一色 2、请胡 2、带幺 3、将对 4）；
 * - 加番项同样可叠加；
 * - 封顶由开局选项决定（3 / 4 / 5 / 6 / 不限），底分恒为 1；
 * - 胡分 = 2^封顶后的番数（0 番 = 1 分）。
 */

export const BASE_SCORE = 1;

export const BASE_FAN: Record<BaseFanId, number> = {
  pinghu: 0,
  duidui: 1,
  qingyise: 2,
  qing: 2,
  daiyao: 3,
  jiangdui: 4,
};

export const ADD_FAN: Record<AddFanId, number> = {
  duanyao: 1,
  baohu: 2,
  tianhu: 4,
  dihu: 2,
  dibao: 2,
  yingka: 1,
  gou: 1,
  qianggang: 1,
  gangshanghua: 1,
  gangshangpao: 1,
  haidihua: 1,
  haidipao: 1,
  zimo: 1,
  jieqing: 1,
};

export const FAN_NAME: Record<FanId, string> = {
  pinghu: '平胡',
  duidui: '大对子',
  qingyise: '清一色',
  qing: '请胡',
  daiyao: '带幺',
  jiangdui: '将对',
  duanyao: '断幺九',
  baohu: '报胡',
  tianhu: '天胡',
  dihu: '地胡',
  dibao: '地报',
  yingka: '硬卡',
  gou: '钩',
  qianggang: '抢杠',
  gangshanghua: '杠上花',
  gangshangpao: '杠上炮',
  haidihua: '海底花',
  haidipao: '海底炮',
  zimo: '自摸',
  jieqing: '接请',
};

/** 封顶后的分数：底分恒为 1，分 = 2^min(番, 封顶)，cap = 0 表示不限番 */
export function scoreOf(fan: number, cap: FanCap): number {
  const charged = cap === 0 ? Math.max(0, fan) : Math.min(Math.max(0, fan), cap);
  return BASE_SCORE * 2 ** charged;
}

const fanSum = (items: readonly FanItem[]): number => items.reduce((a, b) => a + b.fan, 0);

/**
 * 评估一手和牌（`concealed` 计数已包含和进的那张）。
 * 不能和牌时返回 null；多种拆法时取番数最大的一种。
 */
export function evaluateHand(
  concealed: readonly number[],
  melds: readonly MeldShape[],
  ctx: { selfDrawn: boolean; winKind: number | null },
): HandValue | null {
  const combined = combinedCounts(concealed, melds);
  const pure = isPureSuit(combined);
  const terminal = hasTerminal(combined);
  const gou = countGou(combined);

  // 请胡：5 对 + 1 张（无副露）
  if (melds.length === 0 && isQingHand(concealed)) {
    const items: FanItem[] = [];
    items.push({ id: 'qing', fan: BASE_FAN.qing });
    if (pure) items.push({ id: 'qingyise', fan: BASE_FAN.qingyise });
    if (!terminal) items.push({ id: 'duanyao', fan: ADD_FAN.duanyao });
    if (gou > 0) items.push({ id: 'gou', fan: gou * ADD_FAN.gou });
    return { skeleton: 'qing', items, fan: fanSum(items) };
  }

  let best: HandValue | null = null;
  for (const d of decompsOf(concealed, melds.length)) {
    const items: FanItem[] = [];
    const pung = isAllPung(d);
    if (pung) items.push({ id: 'duidui', fan: BASE_FAN.duidui });
    if (pure) items.push({ id: 'qingyise', fan: BASE_FAN.qingyise });
    if (isAllTerminal(d)) items.push({ id: 'daiyao', fan: BASE_FAN.daiyao });
    if (isAll258(d, melds)) items.push({ id: 'jiangdui', fan: BASE_FAN.jiangdui });
    if (items.length === 0) items.push({ id: 'pinghu', fan: BASE_FAN.pinghu });
    if (!terminal) items.push({ id: 'duanyao', fan: ADD_FAN.duanyao });
    const ka = countKa(d, ctx.winKind, ctx.selfDrawn);
    if (ka > 0) items.push({ id: 'yingka', fan: ka * ADD_FAN.yingka });
    if (gou > 0) items.push({ id: 'gou', fan: gou * ADD_FAN.gou });
    const v: HandValue = { skeleton: 'standard', items, fan: fanSum(items) };
    if (!best || v.fan > best.fan) best = v;
  }
  return best;
}

/**
 * 加上过程番（报胡、天胡、抢杠、杠上花……），得到最终番数与分数。
 *
 * `payers` 是付家人数：自摸时由 `flow.selfDrawWin` 传入「除自己外的未胡者数量」
 * （每家各付 `points`），点炮恒为 1。它只用于展示，不参与任何金额计算。
 */
export function scoreWin(
  value: HandValue,
  ctx: WinContext,
  opts: DkgOptions,
  payers: number,
): WinScore {
  const items: FanItem[] = [...value.items];
  const add = (id: AddFanId) => {
    const fan = ADD_FAN[id];
    if (fan > 0) items.push({ id, fan });
  };
  if (ctx.declared) add('baohu');
  if (ctx.fromQing) add('jieqing');
  if (ctx.robbing) add('qianggang');
  if (ctx.afterKong && ctx.selfDrawn) add('gangshanghua');
  if (ctx.afterKong && !ctx.selfDrawn && !ctx.robbing) add('gangshangpao');
  if (ctx.haidi) add(ctx.selfDrawn ? 'haidihua' : 'haidipao');
  if (ctx.tianhu) add('tianhu');
  if (ctx.dihu) add('dihu');
  if (ctx.dibao) add('dibao');
  if (opts.zimoFan && ctx.selfDrawn) add('zimo');
  const fanRaw = fanSum(items);
  const fanCharged = opts.fanCap === 0 ? fanRaw : Math.min(fanRaw, opts.fanCap);
  return {
    skeleton: value.skeleton,
    items,
    fanRaw,
    fanCharged,
    points: scoreOf(fanRaw, opts.fanCap),
    payers: Math.max(1, payers),
  };
}

/** 0 番可以自摸，但不能点炮（定稿 Q7 只放开请胡接胡） */
export function canRon(value: HandValue): boolean {
  return value.fan >= 1;
}

/** 展示用：番型拆解文案（0 番的平胡也列出来） */
export function describeScore(s: WinScore): string {
  const parts = s.items.map((it) => {
    if (it.id === 'yingka' || it.id === 'gou') return `${FAN_NAME[it.id]}×${it.fan}`;
    return FAN_NAME[it.id];
  });
  return `${parts.join(' · ')}（${s.fanRaw} 番${s.fanCharged !== s.fanRaw ? `，封顶 ${s.fanCharged}` : ''}，${s.points} 分）`;
}

export const isTerminalRank = (kind: number): boolean =>
  kindRank(kind) === 1 || kindRank(kind) === 9;
