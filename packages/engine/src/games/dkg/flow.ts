import { Rng } from '../../core/rng';
import type { Seat } from '../../core/types';
import { countKinds, kindOf, sortTiles } from '../../mahjong/tiles';
import type { Tile } from '../../mahjong/tiles';
import { dkgWaits, isQingWait, setsNeeded, totalOf } from './rules';
import { createDkgTiles } from './tiles';
import { canClaimWin, claimPath, evaluateHand, scoreOf, scoreWin } from './scoring';
import type {
  DkgAction,
  DkgClaimOpt,
  DkgEvent,
  DkgPlayer,
  DkgRoundResult,
  DkgState,
  DkgWindow,
  DkgWindowKind,
  KongType,
  LedgerEntry,
  MeldShape,
  PayClause,
  TingEntry,
  WinContext,
} from './types';

/**
 * 断卡钩对局流程：发牌、摸打、碰杠、胡牌、血战离桌、流局查叫、盘间准备。
 *
 * 全部人数一律取 `state.players.length`；所有座位数组（窗口 required / decisions /
 * options / 账本折算）都按人数动态生成，3 人局与 4 人局共用同一套代码与 72 张牌。
 */

/** 每人的起手张数（庄家多 1 张） */
export const START_HAND = 10;

/** 杠分：每次杠恒为 1 分 */
export const KONG_SCORE = 1;

/** 晒太阳赔付番数：赔其他未胡者各 3 番（定稿 Q9） */
export const SUNSHINE_FAN = 3;

export const seatsOf = (state: DkgState): Seat[] => state.players.map((_, s) => s);

export function others(state: DkgState, seat: Seat): Seat[] {
  return seatsOf(state).filter((s) => s !== seat);
}

export function nextActive(state: DkgState, from: Seat): Seat {
  const n = state.players.length;
  for (let d = 1; d <= n; d++) {
    const s = (from + d) % n;
    if (!state.players[s].won) return s;
  }
  return from;
}

export function emptyPlayer(): DkgPlayer {
  return {
    hand: [],
    melds: [],
    river: [],
    won: null,
    hasDrawn: false,
    declared: false,
    passFan: null,
    afterKong: false,
    qingPending: false,
    qingTile: null,
    lastReceipt: null,
  };
}

export function meldShapes(p: DkgPlayer): MeldShape[] {
  return p.melds.map((m) => ({ type: m.type, kind: m.kind }));
}

export const countOfKind = (tiles: readonly Tile[], kind: number): number =>
  tiles.reduce((a, t) => a + (kindOf(t) === kind ? 1 : 0), 0);

export function deltasOf(
  ledger: readonly { from: Seat; to: Seat; amount: number }[],
  n: number,
): number[] {
  const d = new Array<number>(n).fill(0);
  for (const e of ledger) {
    d[e.from] -= e.amount;
    d[e.to] += e.amount;
  }
  return d;
}

/** 72 张牌库（条、筒各 1–9 × 4），id 与仓库规范一致 */
export function winValue(
  state: DkgState,
  p: DkgPlayer,
  extra: Tile | null,
  ctx?: { selfDrawn: boolean; winKind: number | null },
): ReturnType<typeof evaluateHand> {
  const tiles = extra ? [...p.hand, extra] : p.hand;
  return evaluateHand(countKinds(tiles), meldShapes(p), {
    selfDrawn: ctx?.selfDrawn ?? extra === null,
    winKind: ctx?.winKind ?? (extra ? kindOf(extra) : null),
  });
}

/** 漏胡门槛：只有番数比放弃时更高才能再胡 */
export function allowedHu(p: DkgPlayer, fanNow: number): boolean {
  return p.passFan === null || fanNow > p.passFan;
}

export function newWindow(state: DkgState, kind: DkgWindowKind, seats: Seat[]): DkgWindow {
  const n = state.players.length;
  return {
    kind,
    required: seatsOf(state).map((s) => seats.includes(s)),
    decisions: new Array<DkgAction | null>(n).fill(null),
    options: new Array<DkgClaimOpt[] | null>(n).fill(null),
    mustHu: new Array<boolean>(n).fill(false),
    source: null,
    tile: null,
    afterKong: false,
    timely: false,
  };
}

export function windowDone(w: DkgWindow): boolean {
  return w.required.every((r, s) => !r || w.decisions[s] !== null);
}

export function waitingIn(w: DkgWindow, seat: Seat): boolean {
  return w.required[seat] && w.decisions[seat] === null;
}

/**
 * 窗口的串行顺序：座次升序（只是把源位自己排除掉），与 `resolveWindow` 里的
 * `order = others(state, source)` 逐项一致；报胡窗口没有源位，同样是座次升序。
 *
 * 串行不等于同时表态：`activeSeats` 每次只放出一家，表态完才放下一个，
 * 因此同一优先级里「先表态者」必然就是结算时 `order.find` 命中的那一家，
 * 结算结果与原来多家同时表态时逐字相同。
 */
export function claimOrder(state: DkgState, w: DkgWindow): Seat[] {
  return w.source === null ? seatsOf(state) : others(state, w.source);
}

/** 表态优先级：能胡 > 杠 > 碰（与 `resolveWindow` 的结算顺序同源） */
function claimTier(opts: readonly DkgClaimOpt[]): number {
  if (opts.includes('hu')) return 0;
  if (opts.includes('gang')) return 1;
  if (opts.includes('peng')) return 2;
  return 3;
}

/** 当前该表态的那一家；null 表示窗口内已无人待表态 */
export function currentClaimant(state: DkgState): Seat | null {
  const w = state.window;
  if (!w) return null;
  let pick: Seat | null = null;
  let pickTier = Number.POSITIVE_INFINITY;
  for (const s of claimOrder(state, w)) {
    if (!waitingIn(w, s)) continue;
    const tier = claimTier(w.options[s] ?? []);
    if (tier < pickTier) {
      pickTier = tier;
      pick = s;
    }
  }
  return pick;
}

/**
 * 高优先级表态一旦落地，被压制的待表态座位直接记为「过」。
 *
 * `resolveWindow` 只在无人胡时才看杠 / 碰，所以这些座位的表态不可能改变结果；
 * 若还让它们各自再等一步，玩家会被要求点一个注定被忽略的按钮（甚至是在别人
 * 已经胡下来的牌上碰），所以每次表态后清一遍。报胡窗口没有压制关系，不处理。
 */
export function passDominated(state: DkgState): void {
  const w = state.window;
  if (!w || w.kind === 'bao') return;
  const huDecided = w.decisions.some((d) => d?.type === 'hu');
  const strong = huDecided || w.decisions.some((d) => d?.type === 'gang' || d?.type === 'peng');
  if (!strong) return;
  for (const s of seatsOf(state)) {
    if (!waitingIn(w, s)) continue;
    // 已经有人胡：能胡的座位仍要表态（一炮多响），其余全被压制
    if (huDecided && (w.options[s] ?? []).includes('hu')) continue;
    w.decisions[s] = { type: 'pass' };
  }
}

type EventInput = DkgEvent extends infer E ? (E extends unknown ? Omit<E, 'seq'> : never) : never;

export function pushEvent(state: DkgState, e: EventInput): void {
  state.events.push({ ...e, seq: ++state.eventSeq } as DkgEvent);
  if (state.events.length > 24) state.events.shift();
}

export function addLedger(
  state: DkgState,
  from: Seat,
  to: Seat,
  amount: number,
  clause: PayClause,
): number {
  state.ledger.push({ from, to, amount, clause } satisfies LedgerEntry);
  return state.ledger.length - 1;
}

// ---------------------------------------------------------------------------
// 发牌

export function deal(state: DkgState): void {
  const rng = new Rng(state.rng);
  const wall = rng.shuffle(createDkgTiles());
  state.rng = rng.state;
  const n = state.players.length;
  state.players = state.players.map(() => emptyPlayer());
  for (let i = 0; i < START_HAND; i++)
    for (let s = 0; s < n; s++) state.players[s].hand.push(wall.shift()!);
  state.players[state.dealer].hand.push(wall.shift()!);
  state.wall = wall;
  state.turn = state.dealer;
  state.drawnThisTurn = null;
  state.dihuChance = false;
  state.window = null;
  state.lastDiscard = null;
  state.discards = 0;
  state.claimsOrKongs = 0;
  state.groups = 0;
  state.firstGroup = null;
  state.receipts = [];
  state.ledger = [];
  state.result = null;
  state.ready = seatsOf(state).map(() => false);
  state.events = [];
  state.eventSeq = 0;
}

// ---------------------------------------------------------------------------
// 摸打

export function draw(state: DkgState, seat: Seat, replacement = false): void {
  if (state.wall.length === 0) {
    endRound(state, 'wall');
    return;
  }
  const p = state.players[seat];
  state.dihuChance =
    !replacement && seat !== state.dealer && !p.hasDrawn && state.claimsOrKongs === 0;
  const tile = state.wall.shift()!;
  p.hand.push(tile);
  p.hasDrawn = true;
  p.passFan = null;
  if (!replacement) p.afterKong = false;
  state.turn = seat;
  state.drawnThisTurn = tile.id;
  state.window = null;
}

export function closeDiscarderKong(state: DkgState, seat: Seat): void {
  state.players[seat].afterKong = false;
}

function recordWinGroup(state: DkgState, seats: Seat[], supplier: Seat | null): void {
  if (!state.firstGroup) state.firstGroup = { seats, supplier };
}

/** 血战到底：只剩一家未胡即结束 */
export function finishIfLast(state: DkgState): boolean {
  const wonCount = state.players.filter((p) => p.won).length;
  if (wonCount >= state.players.length - 1) {
    endRound(state, 'last');
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 碰杠

export function payKong(
  state: DkgState,
  seat: Seat,
  type: KongType,
  from: Seat | null,
  kind: number,
): void {
  const entries: number[] = [];
  if (type === 'zhi') {
    if (from !== null) entries.push(addLedger(state, from, seat, KONG_SCORE, 'kong.zhi'));
  } else {
    const clause: PayClause = type === 'an' ? 'kong.an' : 'kong.ba';
    for (const s of others(state, seat)) {
      if (!state.players[s].won) entries.push(addLedger(state, s, seat, KONG_SCORE, clause));
    }
  }
  const p = state.players[seat];
  p.afterKong = true;
  if (entries.length > 0) {
    state.receipts.push({ seat, entries, gross: entries.length * KONG_SCORE, transferred: 0 });
    p.lastReceipt = state.receipts.length - 1;
  } else {
    p.lastReceipt = null;
  }
  state.claimsOrKongs++;
  pushEvent(state, { type: 'gang', seat, from, kongType: type, kind });
}

export function completeBa(state: DkgState, seat: Seat, tile: Tile): void {
  const p = state.players[seat];
  const meld = p.melds.find((m) => m.type === 'pung' && m.kind === kindOf(tile));
  if (!meld) return;
  meld.type = 'kong';
  meld.kongType = 'ba';
  meld.tiles = [...meld.tiles, tile];
  payKong(state, seat, 'ba', null, kindOf(tile));
  draw(state, seat, true);
}

// ---------------------------------------------------------------------------
// 弃牌窗口

export function openClaims(state: DkgState, discarder: Seat, tile: Tile): void {
  const kind = kindOf(tile);
  const w = newWindow(state, 'claims', []);
  w.source = discarder;
  w.tile = tile;
  w.afterKong = state.players[discarder].afterKong;
  let anyChoice = false;
  for (const s of others(state, discarder)) {
    const p = state.players[s];
    if (p.won) continue;
    w.required[s] = true;
    const opts: DkgClaimOpt[] = [];
    const v = winValue(state, p, tile, { selfDrawn: false, winKind: kind });
    // 5 对 + 1 张只能请胡，不能直接点炮（定稿 §5.4）——适用条件是「标准形不能成和」。
    // 这手牌只要能标准成和，就按标准形番点炮（哪怕请胡番更高，玩家也可以自己选请胡）。
    const cp = claimPath(v);
    if (cp && allowedHu(p, cp.fan) && canClaimWin(v)) opts.push('hu');
    const n = countOfKind(p.hand, kind);
    if (n === 3 && state.wall.length > 0) opts.push('gang');
    // 定稿 Q5：报胡后不允许碰（但可以杠）
    if (n >= 2 && !p.declared) opts.push('peng');
    if (opts.length === 0) {
      w.decisions[s] = { type: 'pass' };
      w.options[s] = ['pass'];
    } else {
      w.options[s] = [...opts, 'pass'];
      anyChoice = true;
    }
  }
  if (!anyChoice) {
    closeDiscarderKong(state, discarder);
    draw(state, nextActive(state, discarder));
    return;
  }
  state.window = w;
}

/** 抢杠窗口：补杠的第四张离手前，其他人可以和 */
export function openRob(state: DkgState, seat: Seat, tile: Tile, timely: boolean): void {
  const w = newWindow(state, 'rob', []);
  w.source = seat;
  w.tile = tile;
  w.timely = timely;
  let any = false;
  for (const s of others(state, seat)) {
    const p = state.players[s];
    if (p.won) continue;
    w.required[s] = true;
    const v = winValue(state, p, tile, { selfDrawn: false, winKind: kindOf(tile) });
    const cp = claimPath(v);
    if (cp && allowedHu(p, cp.fan) && canClaimWin(v)) {
      w.options[s] = ['hu', 'pass'];
      any = true;
    } else {
      w.options[s] = ['pass'];
      w.decisions[s] = { type: 'pass' };
    }
  }
  if (!any) {
    completeBa(state, seat, tile);
    return;
  }
  state.window = w;
}

// ---------------------------------------------------------------------------
// 和牌

function winContext(
  state: DkgState,
  p: DkgPlayer,
  opts: {
    selfDrawn: boolean;
    robbing?: boolean;
    afterKong?: boolean;
    fromQing?: boolean;
    viaQing?: boolean;
    dibao?: boolean;
  },
): WinContext {
  return {
    selfDrawn: opts.selfDrawn,
    afterKong: !!opts.afterKong,
    robbing: !!opts.robbing,
    haidi: state.wall.length === 0,
    tianhu: false,
    dihu: false,
    dibao: !!opts.dibao,
    declared: p.declared,
    viaQing: !!opts.viaQing,
    fromQing: !!opts.fromQing,
  };
}

export function ronWins(
  state: DkgState,
  winners: Seat[],
  supplier: Seat,
  tile: Tile,
  opts: { robbing: boolean; afterKong: boolean; fromQing?: boolean },
): void {
  const group = ++state.groups;
  const fromQing = !!opts.fromQing;
  const dibao =
    !fromQing &&
    !opts.robbing &&
    supplier === state.dealer &&
    state.discards === 1 &&
    state.claimsOrKongs === 0;
  for (const s of winners) {
    const p = state.players[s];
    const v = winValue(state, p, tile, { selfDrawn: false, winKind: kindOf(tile) });
    if (!v) continue;
    const ctx = winContext(state, p, {
      selfDrawn: false,
      robbing: opts.robbing,
      afterKong: opts.afterKong && !opts.robbing,
      fromQing,
      dibao,
    });
    // 点炮 / 抢杠 / 接请一律按标准形结算（能点炮的前提就是标准形成和）
    const score = scoreWin(v, ctx, state.options, 1, 'standard');
    p.won = {
      seat: s,
      group,
      selfDrawn: false,
      tile,
      from: supplier,
      viaQing: false,
      fromQing,
      score,
    };
    addLedger(state, supplier, s, score.points, fromQing ? 'pay.qing' : 'pay.dianpao');
    pushEvent(state, { type: opts.robbing ? 'rob' : 'hu', seat: s, from: supplier });
  }
  // 呼叫转移（定稿「注 1」）：杠上炮时杠分由胡牌者收取
  const supplierP = state.players[supplier];
  if (!opts.robbing && !fromQing && opts.afterKong && supplierP.lastReceipt !== null) {
    const r = state.receipts[supplierP.lastReceipt];
    if (r && r.gross > 0) {
      for (const s of winners) addLedger(state, supplier, s, r.gross, 'pay.hujiao_zhuanyi');
      r.transferred += r.gross * winners.length;
    }
  }
  recordWinGroup(state, winners, winners.length === 1 ? null : supplier);
}

export function selfDrawWin(state: DkgState, seat: Seat, opts: { viaQing?: boolean } = {}): void {
  const p = state.players[seat];
  const v = winValue(state, p, null, { selfDrawn: true, winKind: null });
  if (!v) return;
  const tianhu =
    seat === state.dealer &&
    state.discards === 0 &&
    state.claimsOrKongs === 0 &&
    state.drawnThisTurn === null;
  const ctx = winContext(state, p, { selfDrawn: true, viaQing: opts.viaQing });
  ctx.tianhu = tianhu;
  ctx.dihu = state.dihuChance;
  // 自摸由每一家未胡者各付一份，付家人数 = 除自己外的未胡者数量
  const payers = others(state, seat).filter((s) => !state.players[s].won);
  // 自摸声明请胡按请胡番结算，直接自摸胡按标准形番结算（同一手牌两个选项，番可能不同）
  const score = scoreWin(v, ctx, state.options, payers.length, opts.viaQing ? 'qing' : 'standard');
  const group = ++state.groups;
  const tile =
    (state.drawnThisTurn !== null ? p.hand.find((t) => t.id === state.drawnThisTurn) : undefined) ??
    p.hand[p.hand.length - 1];
  p.won = {
    seat,
    group,
    selfDrawn: true,
    tile,
    from: null,
    viaQing: !!opts.viaQing,
    fromQing: false,
    score,
  };
  for (const s of others(state, seat)) {
    if (!state.players[s].won) {
      addLedger(state, s, seat, score.points, opts.viaQing ? 'pay.qing' : 'pay.zimo');
    }
  }
  pushEvent(state, { type: opts.viaQing ? 'qing' : 'zimo', seat });
  recordWinGroup(state, [seat], null);
  p.afterKong = false;
  p.lastReceipt = null;
  p.qingTile = null;
  p.qingPending = false;
  if (!finishIfLast(state)) draw(state, nextActive(state, seat));
}

// ---------------------------------------------------------------------------
// 窗口结算

/**
 * 报胡窗口结束：它没有弃牌者、也没有牌张（`source` / `tile` 恒为 null），
 * 结束方式只有「交回庄家进入打牌阶段」一种，与弃牌窗口的结算路径完全无关。
 */
export function closeBaoWindow(state: DkgState): void {
  state.window = null;
  state.phase = 'play';
  state.turn = state.dealer;
  state.drawnThisTurn = null;
}

export function resolveWindow(state: DkgState): void {
  const w = state.window;
  if (!w) return;
  // 报胡窗口必须早退：走到下面会拿 source = null 去 closeDiscarderKong → players[null] 崩溃
  if (w.kind === 'bao') {
    closeBaoWindow(state);
    return;
  }
  const source = w.source!;
  const tile = w.tile!;
  const order = others(state, source);

  // 漏胡：当时能胡却没有胡成，记下番数门槛；只有更高番才能再胡
  for (const s of order) {
    if (!w.options[s]?.includes('hu')) continue;
    if (w.decisions[s]?.type === 'hu') continue;
    const v = winValue(state, state.players[s], tile, {
      selfDrawn: false,
      winKind: kindOf(tile),
    });
    if (!v) continue;
    // 漏胡门槛 = 他这次放弃的**点炮番**（标准形番，与点炮结算同源）
    const cp = claimPath(v);
    const p = state.players[s];
    p.passFan = Math.max(p.passFan ?? 0, cp ? cp.fan : v.fan);
  }

  state.window = null;

  if (w.kind === 'qing') {
    resolveQing(state, w);
    return;
  }

  if (w.kind === 'rob') {
    const huSeats = order.filter((s) => w.decisions[s]?.type === 'hu');
    if (huSeats.length > 0) {
      ronWins(state, huSeats, source, tile, { robbing: true, afterKong: false });
      closeDiscarderKong(state, source);
      if (!finishIfLast(state)) draw(state, nextActive(state, source));
    } else {
      completeBa(state, source, tile);
    }
    return;
  }

  const huSeats = order.filter((s) => w.decisions[s]?.type === 'hu');
  const discarder = state.players[source];
  if (huSeats.length > 0) {
    ronWins(state, huSeats, source, tile, {
      robbing: false,
      afterKong: w.afterKong,
    });
    closeDiscarderKong(state, source);
    if (!finishIfLast(state)) draw(state, nextActive(state, source));
    return;
  }

  const gangSeat = order.find((s) => w.decisions[s]?.type === 'gang');
  if (gangSeat !== undefined) {
    discarder.river.pop();
    state.lastDiscard = null;
    closeDiscarderKong(state, source);
    const p = state.players[gangSeat];
    const kind = kindOf(tile);
    const own = p.hand.filter((t) => kindOf(t) === kind);
    p.hand = p.hand.filter((t) => kindOf(t) !== kind);
    p.melds.push({ type: 'kong', kongType: 'zhi', kind, tiles: [...own, tile], from: source });
    payKong(state, gangSeat, 'zhi', source, kind);
    draw(state, gangSeat, true);
    return;
  }

  const pengSeat = order.find((s) => w.decisions[s]?.type === 'peng');
  if (pengSeat !== undefined) {
    discarder.river.pop();
    state.lastDiscard = null;
    closeDiscarderKong(state, source);
    const p = state.players[pengSeat];
    const kind = kindOf(tile);
    const own = p.hand.filter((t) => kindOf(t) === kind).slice(0, 2);
    const ids = new Set(own.map((t) => t.id));
    p.hand = p.hand.filter((t) => !ids.has(t.id));
    p.melds.push({ type: 'pung', kind, tiles: [...own, tile], from: source });
    state.claimsOrKongs++;
    pushEvent(state, { type: 'peng', seat: pengSeat, from: source, kind });
    state.turn = pengSeat;
    state.drawnThisTurn = null;
    state.dihuChance = false;
    return;
  }

  closeDiscarderKong(state, source);
  draw(state, nextActive(state, source));
}

// ---------------------------------------------------------------------------
// 请胡（定稿 Q1：自选亮牌；Q7：能接必须接；Q8：失败无额外代价）

export function openQing(state: DkgState, seat: Seat, tile: Tile): void {
  const p = state.players[seat];
  p.qingTile = tile;
  const w = newWindow(state, 'qing', others(state, seat));
  w.source = seat;
  w.tile = tile;
  let any = false;
  for (const s of others(state, seat)) {
    const o = state.players[s];
    if (o.won) {
      w.required[s] = false;
      continue;
    }
    w.required[s] = true;
    const v = winValue(state, o, tile, { selfDrawn: false, winKind: kindOf(tile) });
    // 接请：出手这张能让他走**标准形**成和就必须接（含「5 对 + 1 张」的交叉手牌）。
    // 这里不设番数门槛（Q7：0 番也接），只看标准形是否存在——请胡独占的手牌接不了。
    if (claimPath(v)) {
      // 能接就必须接，0 番也接（Q7）
      w.mustHu[s] = true;
      w.options[s] = ['hu'];
      any = true;
    } else {
      w.options[s] = ['pass'];
      w.decisions[s] = { type: 'pass' };
    }
  }
  if (!any) {
    selfDrawWin(state, seat, { viaQing: true });
    return;
  }
  state.window = w;
}

function resolveQing(state: DkgState, w: DkgWindow): void {
  const seat = w.source!;
  const tile = w.tile!;
  const winners = others(state, seat).filter((s) => w.decisions[s]?.type === 'hu');
  const p = state.players[seat];
  if (winners.length > 0) {
    // 请胡失手：亮出的那张转给接胡者，请胡者继续打（无额外代价，Q8）
    p.hand = p.hand.filter((t) => t.id !== tile.id);
    p.qingTile = null;
    p.qingPending = true;
    ronWins(state, winners, seat, tile, { robbing: false, afterKong: false, fromQing: true });
    if (!finishIfLast(state)) draw(state, nextActive(state, seat));
    return;
  }
  selfDrawWin(state, seat, { viaQing: true });
}

// ---------------------------------------------------------------------------
// 查叫与结算

export function visibleCounts(state: DkgState, viewer: Seat | null): number[] {
  const c = new Array<number>(27).fill(0);
  const add = (t: Tile) => c[kindOf(t)]++;
  state.players.forEach((p, s) => {
    for (const m of p.melds) for (const t of m.tiles) add(t);
    for (const t of p.river) add(t);
    if (p.won || s === viewer) for (const t of p.hand) add(t);
    if (p.qingTile) add(p.qingTile);
  });
  return c;
}

/**
 * 查叫：未胡者的最小番（定稿 §5 口径「赔最小番」）。
 * 5 对（10 张）参与查叫但**不算听牌**（Q12），因此在枚举听牌前按口径直接剔除，
 * 不依赖 `evaluateHand` 返回的 `skeleton`（那只是「最优展示路径」的标记）。
 * 番数取 `evaluateHand` 的 `fan`（两条路径的番高者）：交叉手牌（既是 5 对 + 1 单、
 * 也能标准成和）报的是他实际能赢到的番，不会再被请胡分支压到 2 番。
 * 死叫（某门全场可见 4 张）不影响判听：只要牌形是听的就算听（用户 12-10 拍板 A）。
 */
export function tingMinFan(state: DkgState, seat: Seat): TingEntry | null {
  const p = state.players[seat];
  if (p.won) return null;
  const melds = p.melds.length;
  const target = setsNeeded(melds) * 3 + 1;
  if (target < 0) return null;
  let hand = p.hand;
  if (hand.length > target) {
    // 只能丢掉「刚摸进的那张」。以前多一个 `state.turn === seat` 前置条件，且
    // 拿不到 id 时用 `slice(0, target)` 按数组顺序截断——截断留下的是别的牌、
    // 丢掉的是末尾那张，算出来的听牌是错的（流局结算可能停在别人的回合上）。
    const drawn = state.drawnThisTurn;
    const dropId = drawn !== null && hand.some((t) => t.id === drawn) ? drawn : null;
    hand = dropId !== null ? hand.filter((t) => t.id !== dropId) : hand.slice(0, target);
  }
  if (hand.length !== target) return null;
  const counts = countKinds(hand);
  if (isQingWait(counts, melds)) return null; // Q12：5 对不算听牌
  const shapes = meldShapes(p);
  let best: TingEntry | null = null;
  for (const k of dkgWaits(counts, melds)) {
    // 死叫（该门全场可见 4 张）**照样算听**，按牌形判听：用户 12-10 拍板 A
    // ——「死叫也算听牌，按牌形判听，不赔」。所以这里不再过滤可见张数；
    // `visibleCounts` 只剩「机器人出牌决策的活听数」（bot.ts）与界面展示两处用途，
    // 和查叫是两件事，不要混。
    const c = [...counts];
    c[k]++;
    // 这里**不能**要求 `v.skeleton === 'standard'`：一手 11 张恰好「5 对 + 1 单」
    // 的和牌同时可能也是标准 3 面子 + 将，玩家照样能靠这张牌成和，所以算听牌。
    // 番数取 `evaluateHand` 的 `fan`（两条路径番高者），即他实际能赢到的番。
    const v = evaluateHand(c, shapes, { selfDrawn: false, winKind: k });
    if (!v) continue;
    if (!best || v.fan < best.fan) best = { seat, kind: k, fan: v.fan, items: v.items };
  }
  return best;
}

/** 流局结算：查叫 + 晒太阳。已胡离桌者不参与（Q13 / 定稿 §5） */
export function settle(state: DkgState): { ting: TingEntry[]; notReady: Seat[] } {
  const cap = state.options.fanCap;
  const nonWon = seatsOf(state).filter((s) => !state.players[s].won);
  const ting: TingEntry[] = [];
  const notReady: Seat[] = [];
  for (const s of nonWon) {
    const t = tingMinFan(state, s);
    if (t) ting.push(t);
    else notReady.push(s);
  }
  for (const n of notReady) {
    for (const t of ting) addLedger(state, n, t.seat, scoreOf(t.fan, cap), 'tax.chajiao');
  }
  if (state.options.sunshine) {
    for (const s of notReady) {
      const p = state.players[s];
      if (!p.melds.some((m) => m.type === 'kong')) continue;
      for (const o of nonWon) {
        if (o !== s) addLedger(state, s, o, scoreOf(SUNSHINE_FAN, cap), 'tax.sunshine');
      }
    }
  }
  return { ting, notReady };
}

/** 庄家轮转（定稿 Q13） */
function nextDealerOf(state: DkgState, ledger: readonly LedgerEntry[]): Seat {
  const g = state.firstGroup;
  if (g) return g.seats.length === 1 ? g.seats[0] : (g.supplier ?? state.dealer);
  const n = state.players.length;
  const paid = new Array<number>(n).fill(0);
  for (const e of ledger) {
    if (e.clause === 'tax.chajiao' || e.clause === 'tax.sunshine') paid[e.from] += e.amount;
  }
  let worst = -1;
  let max = 0;
  for (let s = 0; s < n; s++) {
    if (paid[s] > max) {
      max = paid[s];
      worst = s;
    }
  }
  return worst >= 0 ? worst : state.dealer;
}

export function endRound(state: DkgState, reason: DkgRoundResult['reason']): void {
  state.window = null;
  const n = state.players.length;
  const { ting, notReady } = settle(state);
  const deltas = deltasOf(state.ledger, n);
  for (let s = 0; s < n; s++) state.scores[s] += deltas[s];
  const wins = state.players
    .filter((p) => p.won)
    .map((p) => p.won!)
    .sort((a, b) => a.group - b.group || a.seat - b.seat);
  state.result = {
    round: state.round,
    reason,
    wins,
    ledger: [...state.ledger],
    deltas,
    ting,
    notReady,
    // 结算手牌统一按「条→筒、各自 1→9」排序，界面直接渲染即可
    hands: state.players.map((p) => sortTiles(p.hand)),
    nextDealer: nextDealerOf(state, state.ledger),
  };
  state.history.push({
    round: state.round,
    deltas,
    wins: wins.map((w) => ({ seat: w.seat, fan: w.score.fanRaw })),
  });
  state.ready = seatsOf(state).map(() => false);
  const roundsDone = state.options.rounds > 0 && state.round >= state.options.rounds;
  state.phase = roundsDone ? 'matchOver' : 'roundOver';
}

/** 开局：发牌后进入报胡窗口（起手听牌者可声明，+2 番；定稿 Q5） */
export function startRound(state: DkgState): void {
  state.turn = state.dealer;
  state.drawnThisTurn = null;
  state.dihuChance = false;
  const w = newWindow(state, 'bao', []);
  let any = false;
  for (const s of seatsOf(state)) {
    if (canDeclare(state, s)) {
      w.required[s] = true;
      w.options[s] = ['bao', 'pass'];
      any = true;
    } else {
      w.options[s] = ['pass'];
      w.decisions[s] = { type: 'pass' };
    }
  }
  if (any) {
    state.phase = 'bao';
    state.window = w;
    return;
  }
  state.phase = 'play';
  state.window = null;
}

/**
 * 报胡资格：起手无副露，且「打掉一张之后」能听牌。
 * 非庄家起手 10 张本身就是等待形；庄家 11 张需要先打一张。
 */
export function canDeclare(state: DkgState, seat: Seat): boolean {
  const p = state.players[seat];
  if (p.won || p.melds.length > 0) return false;
  const counts = countKinds(p.hand);
  const total = totalOf(counts);
  const waiting = setsNeeded(0) * 3 + 1;
  if (total === waiting) return dkgWaits(counts, 0).length > 0;
  if (total === waiting + 1) {
    for (let k = 9; k <= 26; k++) {
      if (counts[k] === 0) continue;
      const c = [...counts];
      c[k]--;
      if (dkgWaits(c, 0).length > 0) return true;
    }
  }
  return false;
}
