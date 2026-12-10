import type { Seat } from '../../core/types';
import type { Tile } from '../../mahjong/tiles';

/**
 * 崇州断卡钩 · 全部类型定义。
 *
 * 约定与 `core/types.ts` 一致：State 必须是可 JSON 序列化的纯数据，`apply` 不得修改入参。
 */

/** 封顶番数；0 表示不限番。底分恒为 1。 */
export type FanCap = 3 | 4 | 5 | 6 | 0;

export interface DkgOptions {
  /** 盘数，0 为不限 */
  rounds: number;
  /** 封顶番数：3 / 4 / 5 / 6 / 0（不限） */
  fanCap: FanCap;
  /** 自摸 +1 番（可选规则） */
  zimoFan: boolean;
  /** 晒太阳（未胡 + 无叫 + 至少一杠 包赔） */
  sunshine: boolean;
}

export type DkgAction =
  | { type: 'bao'; declare: boolean }
  | { type: 'qing'; tile: number }
  | { type: 'discard'; tile: number }
  | { type: 'hu' }
  | { type: 'peng' }
  | { type: 'gang'; tile?: number }
  | { type: 'pass' }
  | { type: 'ready' };

export type KongType = 'an' | 'zhi' | 'ba';

export interface DkgMeld {
  type: 'pung' | 'kong';
  kongType?: KongType;
  kind: number;
  tiles: Tile[];
  from: Seat | null;
}

// ---------------------------------------------------------------------------
// 番型

export type BaseFanId = 'pinghu' | 'duidui' | 'qingyise' | 'qing' | 'daiyao' | 'jiangdui';

export type AddFanId =
  | 'duanyao'
  | 'baohu'
  | 'tianhu'
  | 'dihu'
  | 'dibao'
  | 'yingka'
  | 'gou'
  | 'qianggang'
  | 'gangshanghua'
  | 'gangshangpao'
  | 'haidihua'
  | 'haidipao'
  | 'zimo'
  | 'jieqing';

export type FanId = BaseFanId | AddFanId;

export interface FanItem {
  id: FanId;
  fan: number;
}

/** 副露形状：只用于和形与番型判定，不含具体牌张 */
export interface MeldShape {
  type: 'pung' | 'kong';
  kind: number;
}

/** 一条和牌路径的番型拆解（不含过程番） */
export interface FanPath {
  items: FanItem[];
  fan: number;
}

/** 和牌路径：标准形（3 面子 + 1 将）/ 请胡（5 对 + 1 张） */
export type WinPath = 'standard' | 'qing';

export interface HandValue {
  /**
   * 展示与查叫用的**最优路径**：番高者，同番取标准形。
   * 它不代表「这手牌的身份」——`standard` / `qing` 两条路径是并存的选项，
   * 能不能点炮只看 `standard`（见 `canClaimWin`）。
   */
  skeleton: 'standard' | 'qing';
  /** 与 `skeleton` 同源：最优路径的番型与番数 */
  items: FanItem[];
  fan: number;
  /**
   * 标准形路径（3 面子 + 1 将）。非 null ⇒ 这手是普通和牌：可自摸胡、点炮、
   * 抢杠、被接请，且一律按这条路径的番结算。
   */
  standard: FanPath | null;
  /**
   * 请胡路径（5 对 + 1 张、无副露）。非 null ⇒ 额外多出「请胡」这一项：
   * 只能自摸声明，亮出多余那张，别人能接就必须接（定稿 §5.4）。
   */
  qing: FanPath | null;
}

export interface WinContext {
  selfDrawn: boolean;
  afterKong: boolean;
  robbing: boolean;
  haidi: boolean;
  tianhu: boolean;
  dihu: boolean;
  dibao: boolean;
  declared: boolean;
  /** 请胡成功（5 对自摸声明后无人接胡） */
  viaQing: boolean;
  /** 请胡失手后被本方接胡 */
  fromQing: boolean;
}

export interface WinScore {
  skeleton: 'standard' | 'qing';
  items: FanItem[];
  fanRaw: number;
  fanCharged: number;
  points: number;
  /**
   * 付家人数：自摸 = 除自己外的**未胡者**数量（每家各付 `points`），点炮恒为 1。
   * 仅用于展示「单家 × 人数 = 总进分」；账本金额与 roundDeltas 仍由 ledger 逐条累加。
   */
  payers: number;
}

// ---------------------------------------------------------------------------
// 局面

export interface DkgWin {
  seat: Seat;
  /** 第几组和牌：用于庄家轮转（首个胡牌者 / 一炮多响的放炮者） */
  group: number;
  selfDrawn: boolean;
  tile: Tile;
  from: Seat | null;
  viaQing: boolean;
  fromQing: boolean;
  score: WinScore;
}

export interface DkgPlayer {
  hand: Tile[];
  melds: DkgMeld[];
  river: Tile[];
  /** 已胡：血战离桌，不再进轮转与窗口 */
  won: DkgWin | null;
  /** 是否已经摸过牌（判断地胡） */
  hasDrawn: boolean;
  /** 报胡：锁手，只能打摸上来的那张，不能碰 */
  declared: boolean;
  /** 漏胡门槛：放弃时的番数；下次摸牌前只能胡更高番，null = 无限制 */
  passFan: number | null;
  /** 杠后补摸：杠上花 / 杠上炮的判定依据 */
  afterKong: boolean;
  /** 请胡失败后仍未成功（展示用） */
  qingPending: boolean;
  /** 请胡亮出的那张牌（公开信息），无则 null */
  qingTile: Tile | null;
  /** 最近一次杠分在 receipts 中的下标（呼叫转移用） */
  lastReceipt: number | null;
}

export type DkgPhase = 'bao' | 'play' | 'roundOver' | 'matchOver';

export type DkgWindowKind = 'bao' | 'claims' | 'rob' | 'qing';

export type DkgClaimOpt = 'bao' | 'hu' | 'peng' | 'gang' | 'pass';

export interface DkgWindow {
  kind: DkgWindowKind;
  /** 需要表态的座位（创建时一次定死） */
  required: boolean[];
  /** 各座位的决定：null 表示尚未提交 */
  decisions: (DkgAction | null)[];
  options: (DkgClaimOpt[] | null)[];
  mustHu: boolean[];
  /** 弃牌者 / 补杠者 / 请胡者 */
  source: Seat | null;
  /** 弃牌 / 抢杠牌 / 请胡亮出的牌 */
  tile: Tile | null;
  /** 弃牌者杠后打出（杠上炮 / 呼叫转移） */
  afterKong: boolean;
  /** 补杠时第四张是否本回合摸到（及时雨，仅记录） */
  timely: boolean;
}

/** 账本条款 */
export type PayClause =
  | 'pay.zimo'
  | 'pay.dianpao'
  | 'pay.qing'
  | 'pay.hujiao_zhuanyi'
  | 'kong.an'
  | 'kong.zhi'
  | 'kong.ba'
  | 'tax.chajiao'
  | 'tax.sunshine';

export interface LedgerEntry {
  from: Seat;
  to: Seat;
  amount: number;
  clause: PayClause;
}

export interface KongReceipt {
  seat: Seat;
  /** 本次杠分在账本中的条目下标 */
  entries: number[];
  gross: number;
  /** 已经转给胡牌者的分数（呼叫转移） */
  transferred: number;
}

/**
 * 出牌记录事件。按 type 拆成判别联合：discard / peng / gang 必须带牌种 kind，
 * 这样漏传 kind 在编译期就会报错（此前碰、杠文案曾输出 NaNundefined）。
 * 旧版本存档里缺 kind 事件由 `eventText` 做兼容，只显示动作不显示牌名。
 */
export type DkgEvent =
  | { seq: number; type: 'discard'; seat: Seat; kind: number }
  | { seq: number; type: 'peng'; seat: Seat; from: Seat; kind: number }
  | {
      seq: number;
      type: 'gang';
      seat: Seat;
      from: Seat | null;
      kongType: KongType;
      kind: number;
    }
  | { seq: number; type: 'zimo' | 'hu' | 'rob' | 'qing'; seat: Seat; from?: Seat | null }
  | { seq: number; type: 'bao'; seat: Seat; declare: boolean };

export interface RoundSummary {
  round: number;
  deltas: number[];
  wins: { seat: Seat; fan: number }[];
}

export interface TingEntry {
  seat: Seat;
  /** 听的具体牌种；-1 表示没有具体张（仅保留扩展余地） */
  kind: number;
  /** 查叫赔付按最小番 */
  fan: number;
  /** 该最小番对应的牌型与加番项（展示用，与 `fan` 同源） */
  items: FanItem[];
}

export interface DkgRoundResult {
  round: number;
  reason: 'last' | 'wall';
  wins: DkgWin[];
  ledger: LedgerEntry[];
  deltas: number[];
  /** 听牌者及其查叫最小番 */
  ting: TingEntry[];
  /** 未听牌者（含「5 对不算听牌」的手牌） */
  notReady: Seat[];
  hands: Tile[][];
  nextDealer: Seat;
}

export interface DkgState {
  options: DkgOptions;
  rng: number;
  round: number;
  phase: DkgPhase;
  dealer: Seat;
  wall: Tile[];
  players: DkgPlayer[];
  turn: Seat;
  /** 本回合摸到的牌 id；null 表示尚未摸牌（庄家首打 / 碰后） */
  drawnThisTurn: number | null;
  /** 地胡机会：非庄家第一次摸牌且此前无碰杠 */
  dihuChance: boolean;
  window: DkgWindow | null;
  lastDiscard: { seat: Seat; id: number } | null;
  /** 全场弃牌张数（判地报） */
  discards: number;
  /** 全场碰杠次数（判天胡 / 地胡 / 地报） */
  claimsOrKongs: number;
  /** 和牌组号 */
  groups: number;
  /** 首个和牌组（庄家轮转依据） */
  firstGroup: { seats: Seat[]; supplier: Seat | null } | null;
  receipts: KongReceipt[];
  ledger: LedgerEntry[];
  scores: number[];
  ready: boolean[];
  result: DkgRoundResult | null;
  history: RoundSummary[];
  events: DkgEvent[];
  eventSeq: number;
}

// ---------------------------------------------------------------------------
// 视图

export interface DkgLegal {
  discard: number[];
  hu: boolean;
  qing: boolean;
  gang: { tile: number; type: KongType }[];
  peng: boolean;
  pass: boolean;
  bao: boolean;
  ready: boolean;
}

export interface DkgPlayerView {
  handCount: number;
  melds: DkgMeld[];
  river: Tile[];
  won: DkgWin | null;
  declared: boolean;
  /** 请胡亮牌：规则要求公开 */
  qingTile: Tile | null;
  /** 只有自己能看到漏胡门槛 */
  passFan: number | null;
  hand: Tile[] | null;
  /** 胡的那一张（放炮牌 / 自摸牌）；未胡为 null。血战中途已胡者只公开这一张 */
  winTile: Tile | null;
}

export interface DkgView {
  seat: Seat | null;
  phase: DkgPhase;
  round: number;
  options: DkgOptions;
  dealer: Seat;
  wallCount: number;
  turn: Seat | null;
  players: DkgPlayerView[];
  hand: Tile[];
  drawn: number | null;
  legal: DkgLegal | null;
  window: { kind: DkgWindowKind; source: Seat | null; tile: Tile | null } | null;
  lastDiscard: { seat: Seat; id: number } | null;
  /** 自己视角可见的每种牌张数（听牌 / 死张 / bot 用） */
  visible: number[];
  scores: number[];
  roundDeltas: number[];
  events: DkgEvent[];
  /** 出牌记录文案（只含公开信息） */
  log: string[];
  result: DkgRoundResult | null;
  ready: boolean[];
  history: RoundSummary[];
}
