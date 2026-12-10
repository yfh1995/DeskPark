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
  FanPath,
  HandValue,
  MeldShape,
  WinContext,
  WinPath,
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
 * 不能和牌时返回 null。
 *
 * 「5 对 + 1 张」（请胡形）与「3 面子 + 1 将」（标准形）**是两个并存的选项**，
 * 不是「这手牌的身份」。例 `111s 99s 789p 789p` 两条都成立：
 *
 * - 标准形成立 ⇒ 这手**永远是普通和牌**：自摸胡、点炮、抢杠、被接请都可用，
 *   并按标准形番结算（`standard`）；与请胡番谁高谁低**无关**。
 * - 同时 `isQingHand` ⇒ **额外**提供「请胡」这一项：仅自摸声明、亮出多余那张、
 *   别人能接就必须接，按请胡番结算（`qing`）。玩家可以要 4 番的稳胡，
 *   也可以贪更高的请胡。
 * - 只有请胡形、标准形不能成和 ⇒ 只能自摸声明请胡，不能点炮（定稿 §5.4）。
 *
 * `skeleton` / `items` / `fan` 是「展示与查叫」用的最优路径（番高者，同番取标准形），
 * 不参与「能否点炮」的判断——那个只看 `standard`（`canClaimWin`）。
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
  let qing: FanPath | null = null;
  if (melds.length === 0 && isQingHand(concealed)) {
    const items: FanItem[] = [];
    items.push({ id: 'qing', fan: BASE_FAN.qing });
    if (pure) items.push({ id: 'qingyise', fan: BASE_FAN.qingyise });
    if (!terminal) items.push({ id: 'duanyao', fan: ADD_FAN.duanyao });
    if (gou > 0) items.push({ id: 'gou', fan: gou * ADD_FAN.gou });
    qing = { items, fan: fanSum(items) };
  }

  // 路径 2：标准 3 面子 + 将（多种拆法取番高）
  let standard: FanPath | null = null;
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
    const fan = fanSum(items);
    if (!standard || fan > standard.fan) standard = { items, fan };
  }

  const top: FanPath | null = standard && (!qing || standard.fan >= qing.fan) ? standard : qing;
  if (!top) return null;
  return {
    skeleton: top === standard ? 'standard' : 'qing',
    items: top.items,
    fan: top.fan,
    standard,
    qing,
  };
}

/**
 * 加上过程番（报胡、天胡、抢杠、杠上花……），得到最终番数与分数。
 *
 * **路径选择**：`path` 显式指定用哪条（`'qing'` = 请胡成功，`'standard'` = 普通和牌
 * / 点炮 / 抢杠 / 接请）；未指定时按 `ctx.viaQing` 推断。两条路径的番型不同：
 * 请胡按请胡番结算，标准形按标准形番结算——这就是「稳 4 番」与「贪 6 番」的差别。
 *
 * `payers` 是付家人数：自摸时由 `flow.selfDrawWin` 传入「除自己外的未胡者数量」
 * （每家各付 `points`），点炮恒为 1。它只用于展示，不参与任何金额计算。
 */
export function scoreWin(
  value: HandValue,
  ctx: WinContext,
  opts: DkgOptions,
  payers: number,
  path?: WinPath,
): WinScore {
  const want: WinPath = path ?? (ctx.viaQing ? 'qing' : 'standard');
  const chosen = (
    want === 'qing' ? (value.qing ?? value.standard) : (value.standard ?? value.qing)
  )!;
  const items: FanItem[] = [...chosen.items];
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
    skeleton: chosen === value.standard ? 'standard' : 'qing',
    items,
    fanRaw,
    fanCharged,
    points: scoreOf(fanRaw, opts.fanCap),
    payers: Math.max(1, payers),
  };
}

/** 番数门槛：0 番可以自摸，但不能点炮（定稿 Q7 只放开请胡接胡） */
export function canRon(value: FanPath | HandValue): boolean {
  return value.fan >= 1;
}

/**
 * 点炮 / 抢杠 / 接请可用的路径（**只看标准形**）。
 *
 * 定稿 §5.4「5 对 + 1 张只能请胡，不能直接点炮」的适用条件就是「标准形不能成和」
 * ——即这里返回 null。标准形能成和时，这手牌本身就是普通和牌，与请胡番谁高无关。
 */
export function claimPath(value: HandValue | null): FanPath | null {
  return value ? value.standard : null;
}

/** 能否点炮 / 抢杠（含 0 番门槛）：弃牌窗口与抢杠窗口共用 */
export function canClaimWin(value: HandValue | null): value is HandValue {
  const p = claimPath(value);
  return !!p && canRon(p);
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
