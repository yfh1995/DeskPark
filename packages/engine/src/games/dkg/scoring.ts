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
 *
 * 「5 对 + 1 张」（请胡形）与「3 面子 + 1 将」（标准形）**可以同时成立**：
 * 例 `111s 99s 789p 789p` 既是 5 对 + 1 单，也是带幺 3 番。
 * 两条路径都算番，取**番数高者**，`skeleton` 填中选那条路径的骨架：
 *
 * - 标准路径番高（或同番）→ `'standard'`：可以自摸、点炮、抢杠、被接请；
 * - 请胡路径番更高，或根本不能标准成和 → `'qing'`：只能自摸声明请胡，
 *   不能点炮（定稿 §5.4）。请胡路径基础就有 2 番，所以「标准形 0 / 1 番
 *   的交叉手牌」仍归请胡，不会因为标准形而少收番。
 *
 * 同番取标准形：标准形可点炮 / 抢杠 / 接请，请胡番不会因此丢失，
 * 也让「能标准成和的手牌不必只能请胡」这条口径在交叉处也成立。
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

  // 路径 1：请胡（5 对 + 1 张，无副露）
  let qing: HandValue | null = null;
  if (melds.length === 0 && isQingHand(concealed)) {
    const items: FanItem[] = [];
    items.push({ id: 'qing', fan: BASE_FAN.qing });
    if (pure) items.push({ id: 'qingyise', fan: BASE_FAN.qingyise });
    if (!terminal) items.push({ id: 'duanyao', fan: ADD_FAN.duanyao });
    if (gou > 0) items.push({ id: 'gou', fan: gou * ADD_FAN.gou });
    qing = { skeleton: 'qing', items, fan: fanSum(items) };
  }

  // 路径 2：标准 3 面子 + 将（多种拆法取番高）
  let standard: HandValue | null = null;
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
    if (!standard || v.fan > standard.fan) standard = v;
  }

  if (standard && (!qing || standard.fan >= qing.fan)) return standard;
  return qing;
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

/**
 * 可以「点炮 / 抢杠」的语义判断（弃牌窗口与抢杠窗口共用）。
 *
 * 必须中选标准形：请胡独占的手牌（`skeleton: 'qing'`，即不能标准成和、或请胡番
 * 更高）只能自摸声明请胡，不能直接点炮（定稿 §5.4）；标准形还要过 0 番门槛。
 */
export function canClaimWin(value: HandValue | null): value is HandValue {
  return !!value && value.skeleton === 'standard' && canRon(value);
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
