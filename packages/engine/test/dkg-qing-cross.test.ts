import { describe, expect, it } from 'vitest';
import { dkg as dk, dkgGame as def, mj } from '../src';

/**
 * #50 请胡分支遮蔽标准和牌（3 番带幺听 7 筒既不能胡、查叫也只按 2 番请胡算）。
 *
 * 口径（本文件逐条写死，实现不得偏离）：
 * 1. 「5 对 + 1 张」（请胡形）与「3 面子 + 1 将」（标准形）是**并存的选项**，不是
 *    「这手牌的身份」。标准形能成和 ⇒ 自摸胡 / 点炮 / 抢杠 / 被接请**一律可用**，
 *    并按**标准形番**结算，与请胡番谁高谁低无关。
 * 2. 同时 `isQingHand` ⇒ **额外**多出「请胡」一项：仅自摸声明、亮出多余那张、
 *    别人能接就必须接，按请胡番结算。玩家可以要稳的那条，也可以贪高的那条。
 * 3. 只有「5 对 + 1 张且标准形不能成和」才退回请胡独占：只能自摸声明、不能点炮
 *    （定稿 §5.4 原文的适用条件正是这一条）。
 * 4. 查叫番数 = 该手实际能赢的番（`evaluateHand().fan`，两条路径番高者）；
 *    「10 张全成对的 5 对不算听牌」(Q12) 不变。
 *
 * 穷举对拍基准：交叉手牌 = 全部 11 张标准和牌里「恰有一种牌是奇数张」的那些。
 * 参考实现独立重算两条路径（标准形逐拆法取高、请胡形按 2 番底 + 清一色 / 断幺九 / 钩），
 * 再逐手比对 `standard` / `qing` 两条路径的番数与 claim 资格。
 */

const FIRST = 9;
const LAST = 26;
const KINDS = 27;

const rankOf = (kind: number): number => (kind % 9) + 1;
const isTerm = (kind: number): boolean => rankOf(kind) === 1 || rankOf(kind) === 9;
const is258 = (kind: number): boolean => [2, 5, 8].includes(rankOf(kind));

const tileOfKind = (kind: number, copy: number): mj.Tile =>
  mj.tileOf(Math.floor(kind / 9) * 36 + (kind % 9) * 4 + copy);

function tilesOf(c: readonly number[]): mj.Tile[] {
  const out: mj.Tile[] = [];
  for (let k = FIRST; k <= LAST; k++) for (let n = 0; n < c[k]; n++) out.push(tileOfKind(k, n));
  return out;
}

/** "123s 99p" → 计数（条 9..17、筒 18..26；本玩法没有万子） */
function countsOf(spec: string): number[] {
  const c = new Array<number>(KINDS).fill(0);
  for (const m of spec.matchAll(/(\d+)([sp])/g)) {
    const base = m[2] === 's' ? 0 : 9;
    for (const ch of m[1]) c[FIRST + base + Number(ch) - 1] += 1;
  }
  return c;
}

const fmt = (c: readonly number[]): string =>
  ['s', 'p']
    .map((suit, s) =>
      Array.from({ length: 9 })
        .map((_, r) => `${r + 1}${suit}`.repeat(c[FIRST + s * 9 + r]))
        .join(''),
    )
    .filter(Boolean)
    .join(' ');

function meldOf(type: 'pung' | 'kong', kind: number): dk.DkgMeld {
  return {
    type,
    kongType: type === 'kong' ? 'an' : undefined,
    kind,
    tiles: Array.from({ length: type === 'kong' ? 4 : 3 }, (_, i) => tileOfKind(kind, i)),
    from: null,
  };
}

interface CaseOpts {
  hands?: mj.Tile[][];
  wall?: mj.Tile[];
  turn?: number;
  drawn?: number | null;
  melds?: dk.DkgMeld[];
  players?: number;
}

/** 造一个可以驱动窗口 / 胡牌的最小状态：0 号位是「玩家」，其余座位只放无关手牌 */
function stateWith(hand: mj.Tile[], opts: CaseOpts = {}): dk.DkgState {
  const n = opts.players ?? 3;
  return {
    options: def.defaultOptions,
    rng: 1,
    round: 1,
    phase: 'play',
    dealer: 0,
    wall: opts.wall ?? [],
    players: Array.from({ length: n }, (_, s) => ({
      ...dk.emptyPlayer(),
      hand: opts.hands?.[s] ?? (s === 0 ? hand : []),
      melds: s === 0 ? (opts.melds ?? []) : [],
    })),
    turn: opts.turn ?? 0,
    drawnThisTurn: opts.drawn ?? null,
    dihuChance: false,
    window: null,
    lastDiscard: null,
    discards: 0,
    claimsOrKongs: 0,
    groups: 0,
    firstGroup: null,
    receipts: [],
    ledger: [],
    scores: new Array<number>(n).fill(0),
    ready: new Array<boolean>(n).fill(false),
    result: null,
    history: [],
    events: [],
    eventSeq: 0,
  };
}

// ---------------------------------------------------------------------------
// 参考实现（与 scoring.ts 相互独立地重算两条路径）

function refPure(c: readonly number[]): boolean {
  let suits = 0;
  for (let s = 0; s < 2; s++)
    if (c.slice(FIRST + s * 9, FIRST + s * 9 + 9).some((n) => n > 0)) suits++;
  return suits === 1;
}

function refTerminal(c: readonly number[]): boolean {
  for (let k = FIRST; k <= LAST; k++) if (c[k] > 0 && isTerm(k)) return true;
  return false;
}

function refGou(c: readonly number[]): number {
  let n = 0;
  for (let k = FIRST; k <= LAST; k++) if (c[k] === 4) n++;
  return n;
}

/** 请胡路径番数：请胡 2 + 清一色 2 + 断幺九 1 + 钩（每种四张 1 番） */
function refQingFan(c: readonly number[]): number {
  let fan = 2;
  if (refPure(c)) fan += 2;
  if (!refTerminal(c)) fan += 1;
  fan += refGou(c);
  return fan;
}

/** 标准路径番数：逐拆法算（大对子 1 / 清一色 2 / 带幺 3 / 将对 4 + 断幺九 + 硬卡 + 钩） */
function refStandardFan(
  c: readonly number[],
  melds: readonly dk.MeldShape[],
  ctx: { selfDrawn: boolean; winKind: number | null },
): number {
  let best = -Infinity;
  for (const d of mj.standardDecomps(c, 3 - melds.length)) {
    let fan = 0;
    const allPung = d.sets.every((s) => s.type === 'pung');
    if (allPung) fan += 1;
    if (refPure(c)) fan += 2;
    const daiyao =
      isTerm(d.pair) &&
      d.sets.every((s) =>
        s.type === 'pung' ? isTerm(s.kind) : rankOf(s.kind) === 1 || rankOf(s.kind) === 7,
      );
    if (daiyao) fan += 3;
    const jiangdui =
      allPung &&
      melds.every((m) => is258(m.kind)) &&
      is258(d.pair) &&
      d.sets.every((s) => is258(s.kind));
    if (jiangdui) fan += 4;
    if (!refTerminal(c)) fan += 1;
    const ka = d.sets.filter((s) => s.type === 'chow' && rankOf(s.kind) === 4).length;
    fan += ctx.selfDrawn ? ka : ctx.winKind !== null && rankOf(ctx.winKind) === 5 && ka > 0 ? 1 : 0;
    fan += refGou(c);
    if (fan > best) best = fan;
  }
  return best;
}

// ---------------------------------------------------------------------------
// 交叉手牌全枚举（11 张标准和牌里「恰有一种牌是奇数张」的那些）

const SET_TYPES: readonly number[][] = (() => {
  const out: number[][] = [];
  for (let k = FIRST; k <= LAST; k++) out.push([k, k, k]);
  for (let s = 0; s < 2; s++)
    for (let r = 0; r < 7; r++) {
      const base = FIRST + s * 9 + r;
      out.push([base, base + 1, base + 2]);
    }
  return out;
})();

function* setCombos(n: number, from = 0, acc: number[] = []): Generator<number[]> {
  if (acc.length === n) {
    yield acc;
    return;
  }
  for (let i = from; i < SET_TYPES.length; i++) {
    acc.push(i);
    yield* setCombos(n, i, acc);
    acc.pop();
  }
}

/** 全部 11 张标准和牌 → 过滤出「5 对 + 1 单」的交叉手牌 */
const CROSS_HANDS: number[][] = (() => {
  const seen = new Set<string>();
  const out: number[][] = [];
  for (const combo of setCombos(3)) {
    const base = new Array<number>(KINDS).fill(0);
    for (const i of combo) for (const k of SET_TYPES[i]) base[k]++;
    if (Math.max(...base) > 4) continue;
    for (let p = FIRST; p <= LAST; p++) {
      base[p] += 2;
      if (base[p] <= 4 && mj.isStandardWin(base, 3) && dk.isQingHand(base)) {
        const key = base.join(',');
        if (!seen.has(key)) {
          seen.add(key);
          out.push([...base]);
        }
      }
      base[p] -= 2;
    }
  }
  return out;
})();

/** 交叉手牌里「点炮语境下标准形番 ≥ 1」的那些——本可点炮 / 抢杠 / 接请 */
const CLAIMABLE_HANDS: { c: number[]; oddKind: number; stdFan: number }[] = (() => {
  const out: { c: number[]; oddKind: number; stdFan: number }[] = [];
  for (const c of CROSS_HANDS) {
    const oddKind = c.findIndex((n) => n % 2 === 1);
    const stdFan = refStandardFan(c, [], { selfDrawn: false, winKind: oddKind });
    if (stdFan >= 1) out.push({ c, oddKind, stdFan });
  }
  return out;
})();

/** 自摸语境下「标准形番 ≥ 1、但展示路径取请胡（番更高）」的手牌——#50 返工前被误禁的那批 */
const QING_TOPPED_BUT_CLAIMABLE = CROSS_HANDS.filter((c) => {
  const std = refStandardFan(c, [], { selfDrawn: true, winKind: null });
  return std >= 1 && std < refQingFan(c);
});

// ---------------------------------------------------------------------------

describe('dkg #50：用户报的这手带幺（111s 99s 7p 88p 99p + 7p）', () => {
  // 11 张和牌：111s 99s 77p 88p 99p（1s3 / 9s2 / 7p2 / 8p2 / 9p2）
  const WIN = countsOf('111s 99s 77p 88p 99p');
  // 10 张待牌：111s 99s 7p 88p 99p，单等第二张 7 筒
  const WAIT = countsOf('111s 99s 7p 88p 99p');

  it('两条路径都算出来了：标准形 3 番（带幺）、请胡形 2 番，展示取高者', () => {
    expect(mj.isStandardWin(WIN, 3)).toBe(true);
    expect(dk.isQingHand(WIN)).toBe(true);

    const v = dk.evaluateHand(WIN, [], { selfDrawn: true, winKind: null })!;
    expect(v.standard).toEqual({ items: [{ id: 'daiyao', fan: 3 }], fan: 3 });
    // 请胡路径：带幺手里含幺九，无断幺九；不是清一色 → 只有请胡 2 番
    expect(v.qing).toEqual({ items: [{ id: 'qing', fan: 2 }], fan: 2 });
    // 展示 / 查叫用最优路径 = 带幺 3 番
    expect(v.skeleton).toBe('standard');
    expect(v.fan).toBe(3);
    expect(v.items).toEqual([{ id: 'daiyao', fan: 3 }]);
    expect(dk.BASE_FAN.daiyao).toBe(3);
  });

  it('自摸：hu 与请胡两个选项都在，hu 按 3 番、请胡按 2 番结算', () => {
    const tiles = tilesOf(WIN);
    const drawn = tiles[tiles.length - 1]; // 摸进的 7 筒
    const s = stateWith(tiles, { drawn: drawn.id, wall: [tileOfKind(9, 1)], turn: 0 });
    const L = dk.legalActions(s, 0)!;
    expect(L.hu).toBe(true);
    expect(L.qing).toBe(true);

    const hu = def.apply(s, 0, { type: 'hu' }).players[0].won!;
    expect(hu.selfDrawn).toBe(true);
    expect(hu.viaQing).toBe(false);
    expect(hu.score.skeleton).toBe('standard');
    expect(hu.score.items).toEqual([{ id: 'daiyao', fan: 3 }]);
    expect(hu.score.fanRaw).toBe(3);
    expect(hu.score.points).toBe(8); // 2^3

    const qingTile = tiles.find((t) => mj.kindOf(t) === FIRST)!;
    const qing = def.apply(s, 0, { type: 'qing', tile: qingTile.id }).players[0].won!;
    expect(qing.viaQing).toBe(true);
    expect(qing.score.skeleton).toBe('qing');
    expect(qing.score.items).toEqual([{ id: 'qing', fan: 2 }]);
    expect(qing.score.fanRaw).toBe(2);
  });

  it('点炮 7 筒：窗口里有 hu，按标准形（带幺 3 番）结算', () => {
    const s = stateWith(tilesOf(WAIT), {
      hands: [tilesOf(WAIT), tilesOf(countsOf('147s 258p 369p 1p')), []],
      turn: 1,
      wall: [tileOfKind(9, 1)],
    });
    const sevenP = tileOfKind(24, 2); // 第二张 7 筒
    dk._openClaims(s, 1, sevenP);
    expect(s.window!.options[0]).toContain('hu');
    expect(dk.legalActions(s, 0)!.hu).toBe(true);

    const scored = def.apply(s, 0, { type: 'hu' });
    const win = scored.players[0].won!;
    expect(win.selfDrawn).toBe(false);
    expect(win.tile.id).toBe(sevenP.id);
    expect(win.score.skeleton).toBe('standard');
    expect(win.score.items).toEqual([{ id: 'daiyao', fan: 3 }]);
    expect(win.score.fanRaw).toBe(3);
    expect(
      scored.ledger.some((e) => e.clause === 'pay.dianpao' && e.from === 1 && e.to === 0),
    ).toBe(true);
  });

  it('抢杠 7 筒：窗口里有 hu', () => {
    const tiles = tilesOf(WAIT);
    const s = stateWith(tiles, {
      hands: [tiles, [tileOfKind(24, 2)], []],
      turn: 1,
      wall: [tileOfKind(9, 1)],
    });
    s.players[1].melds = [meldOf('pung', 24)];
    const sevenP = s.players[1].hand[0];
    dk._openRob(s, 1, sevenP, true);
    expect(s.window?.kind).toBe('rob');
    expect(s.window!.options[0]).toContain('hu');
    expect(dk.legalActions(s, 0)!.hu).toBe(true);
  });

  it('接请：别人请胡亮 7 筒时这手必须接（mustHu）', () => {
    const tiles = tilesOf(WAIT);
    const s = stateWith(tiles, { hands: [tiles, [], []], turn: 1, wall: [tileOfKind(9, 1)] });
    s.players[1].hand = [...tilesOf(WAIT), tileOfKind(24, 3)]; // 11 张，亮出一张 7 筒
    s.turn = 1;
    dk._openQing(s, 1, tileOfKind(24, 3));
    expect(s.window?.kind).toBe('qing');
    expect(s.window!.mustHu[0]).toBe(true);
    expect(s.window!.options[0]).toEqual(['hu']);
  });

  it('查叫按 3 番赔付，settle 各赔 8 分', () => {
    const s = stateWith(tilesOf(WAIT), {
      hands: [
        tilesOf(WAIT),
        tilesOf(countsOf('1s 4s 7s 2p 5p 8p 1p 4p 7p 9s')),
        tilesOf(countsOf('1s 1s 3s 5s 7s 2p 4p 6p 8p 9p')),
      ],
    });
    s.phase = 'roundOver';
    const t = dk.tingMinFan(s, 0)!;
    expect(t.kind).toBe(24); // 7 筒
    expect(t.fan).toBe(3);
    expect(t.items).toEqual([{ id: 'daiyao', fan: 3 }]);

    const { ting, notReady } = dk._settle(s);
    expect(ting.map((x) => x.seat)).toContain(0);
    expect(notReady).not.toContain(0);
    const tax = s.ledger.filter((e) => e.clause === 'tax.chajiao' && e.to === 0);
    expect(tax.length).toBeGreaterThan(0);
    expect(tax.every((e) => e.amount === dk.scoreOf(3, s.options.fanCap))).toBe(true);
  });
});

describe('dkg #50：请胡番更高时也不没收普通和牌资格（本轮返工重点）', () => {
  // 11 张：1s×4 2s×4 3s×3。标准形 = 111s + 123s + 222s + 33s（清一色 2 + 钩 2 = 4 番），
  // 请胡形 = 6 番（请胡 2 + 清一色 2 + 钩 2）。14f66b6 按「取番高者」把这手判成纯请胡牌、
  // hu = false —— 错在把两条路径当成互斥身份：标准形能成和就永远是普通和牌。
  const A = countsOf('1111s 2222s 333s');
  // 10 张待牌：1s×4 2s×4 3s×2，等 3 条
  const B = countsOf('1111s 2222s 33s');

  it('案例 A（自摸 1s×4 2s×4 3s×3）：hu 与请胡同时可用；hu = 4 番，请胡 = 6 番', () => {
    expect(dk.isQingHand(A)).toBe(true);
    const tiles = tilesOf(A);
    const drawn = tiles[tiles.length - 1];
    const s = stateWith(tiles, { drawn: drawn.id, wall: [tileOfKind(9, 1)], turn: 0 });

    const v = dk.evaluateHand(A, [], { selfDrawn: true, winKind: null })!;
    expect(v.standard!.fan).toBe(4);
    expect(v.qing!.fan).toBe(6);
    expect(v.fan).toBe(6); // 展示/查叫取高
    expect(v.skeleton).toBe('qing');

    const L = dk.legalActions(s, 0)!;
    expect(L.hu).toBe(true);
    expect(L.qing).toBe(true);

    const hu = def.apply(s, 0, { type: 'hu' }).players[0].won!;
    expect(hu.viaQing).toBe(false);
    expect(hu.score.skeleton).toBe('standard');
    expect(hu.score.items).toEqual([
      { id: 'qingyise', fan: 2 },
      { id: 'gou', fan: 2 },
    ]);
    expect(hu.score.fanRaw).toBe(4);

    const qingTile = tiles.find((t) => mj.kindOf(t) === FIRST)!;
    const qing = def.apply(s, 0, { type: 'qing', tile: qingTile.id }).players[0].won!;
    expect(qing.viaQing).toBe(true);
    expect(qing.score.skeleton).toBe('qing');
    expect(qing.score.fanRaw).toBe(6);
  });

  it('案例 B（10 张 1s×4 2s×4 3s×2 等 3 条）：弃牌窗口含 hu，按 4 番结算', () => {
    const s = stateWith(tilesOf(B), {
      hands: [tilesOf(B), tilesOf(countsOf('147s 258p 369p 1p')), []],
      turn: 1,
      wall: [tileOfKind(9, 1)],
    });
    const threeS = tileOfKind(11, 2); // 第三条
    dk._openClaims(s, 1, threeS);
    expect(s.window!.options[0]).toContain('hu');
    expect(dk.legalActions(s, 0)!.hu).toBe(true);

    const win = def.apply(s, 0, { type: 'hu' }).players[0].won!;
    expect(win.score.skeleton).toBe('standard');
    expect(win.score.items).toEqual([
      { id: 'qingyise', fan: 2 },
      { id: 'gou', fan: 2 },
    ]);
    expect(win.score.fanRaw).toBe(4);
    expect(win.score.points).toBe(16); // 2^4
  });

  it('案例 B 抢杠：窗口含 hu，4 番 + 抢杠 1 = 5 番', () => {
    const tiles = tilesOf(B);
    const s = stateWith(tiles, {
      hands: [tiles, [tileOfKind(11, 2)], []],
      turn: 1,
      wall: [tileOfKind(9, 1)],
    });
    s.players[1].melds = [meldOf('pung', 11)];
    dk._openRob(s, 1, tileOfKind(11, 2), true);
    expect(s.window?.kind).toBe('rob');
    expect(s.window!.options[0]).toContain('hu');
    const win = def.apply(s, 0, { type: 'hu' }).players[0].won!;
    expect(win.score.skeleton).toBe('standard');
    expect(win.score.fanRaw).toBe(5); // 标准 4 + 抢杠 1
  });

  it('接请：这类手牌标准形能成和，必须接（mustHu），按 4 + 接请 1 = 5 番', () => {
    const tiles = tilesOf(B);
    const s = stateWith(tiles, { hands: [tiles, [], []], turn: 1, wall: [tileOfKind(9, 1)] });
    s.players[1].hand = [...tilesOf(A)];
    s.turn = 1;
    dk._openQing(s, 1, tileOfKind(11, 2));
    expect(s.window?.kind).toBe('qing');
    expect(s.window!.mustHu[0]).toBe(true);
    expect(s.window!.options[0]).toEqual(['hu']);
    const win = def.apply(s, 0, { type: 'hu' }).players[0].won!;
    expect(win.fromQing).toBe(true);
    expect(win.score.skeleton).toBe('standard');
    expect(win.score.fanRaw).toBe(5);
  });
});

describe('dkg #50：纯请胡手牌与 Q12 口径不退化', () => {
  const QING_ONLY = '11s 22s 33s 44s 55s 6p';

  it('标准形不能成和：只有请胡，没有 hu，点炮窗口无 hu', () => {
    const c = countsOf(QING_ONLY);
    expect(mj.isStandardWin(c, 3)).toBe(false);
    expect(dk.isQingHand(c)).toBe(true);
    const v = dk.evaluateHand(c, [], { selfDrawn: true, winKind: null })!;
    expect(v.standard).toBeNull();
    expect(v.qing).toEqual({ items: [{ id: 'qing', fan: 2 }], fan: 2 });
    expect(v.skeleton).toBe('qing');
    expect(v.fan).toBe(2);
    expect(dk.claimPath(v)).toBeNull();
    expect(dk.canClaimWin(v)).toBe(false);

    const tiles = tilesOf(c);
    const s = stateWith(tiles, {
      drawn: tiles[tiles.length - 1].id,
      wall: [tileOfKind(9, 1)],
      turn: 0,
    });
    const L = dk.legalActions(s, 0)!;
    expect(L.qing).toBe(true);
    expect(L.hu).toBe(false);

    // 别人打出这张 6 筒（凑成 5 对 + 1 张）也不能点炮：弃牌窗口没有 hu
    const wait = countsOf('11s 22s 33s 44s 55s');
    const ron = stateWith(tilesOf(wait), {
      // 2 号位手里有 6 筒对子，让窗口一定打开（他可选择碰），再检查 0 号位拿不到 hu
      hands: [tilesOf(wait), [], tilesOf(countsOf('66p 1s 4s 7s 2p 5p 8p 3s 9s'))],
      turn: 1,
      wall: [tileOfKind(9, 1)],
    });
    dk._openClaims(ron, 1, tileOfKind(23, 0)); // 6 筒
    expect(ron.window).not.toBeNull();
    expect(ron.window!.options[0] ?? []).not.toContain('hu');
    expect(
      dk.claimPath(dk.evaluateHand(countsOf(QING_ONLY), [], { selfDrawn: false, winKind: 23 })),
    ).toBeNull();
  });

  it('10 张 5 对仍然不算听牌 (Q12)', () => {
    // 123s 123s 77s 55p：全成对、10 张，能靠标准成和（进 7 条）但不算听牌
    const five = countsOf('123s 123s 77s 55p');
    expect(five.reduce((a, b) => a + b, 0)).toBe(10);
    expect(dk.isQingWait(five, 0)).toBe(true);
    const win = [...five];
    win[15]++; // 7 条
    expect(mj.isStandardWin(win, 3)).toBe(true);
    const s = stateWith(tilesOf(five));
    s.phase = 'roundOver';
    expect(dk.tingMinFan(s, 0)).toBeNull();
  });
});

describe('dkg #50：交叉手牌穷举对拍（两条路径 + claim 资格）', () => {
  it('规模守卫：4458 手交叉牌，各种「标准形可点炮」子集的量级正确', () => {
    expect(CROSS_HANDS.length).toBe(4458);
    // 自摸语境下标准形番 ≥1（自摸胡必定可用）；点炮语境（无硬卡加成）略少
    const selfClaimable = CROSS_HANDS.filter(
      (c) => refStandardFan(c, [], { selfDrawn: true, winKind: null }) >= 1,
    ).length;
    expect(selfClaimable).toBe(3158);
    expect(CLAIMABLE_HANDS.length).toBe(3002);
    // 请胡番更高、但标准形本来就能点炮的那批（14f66b6 把这些的点炮/抢杠/接请全禁了）
    expect(QING_TOPPED_BUT_CLAIMABLE.length).toBe(2612);
    // 另外 1300 手标准形 0 番（请胡才有 2 番）：它们本来就只能自摸声明请胡
    expect(CROSS_HANDS.length - selfClaimable).toBe(1300);
  }, 120_000);

  it('逐手断言两条路径番数、展示路径与 claim 资格（自摸 ctx）', () => {
    const bad: string[] = [];
    const fail = (msg: string) => {
      if (bad.length < 20) bad.push(msg);
    };
    let claimable = 0;
    let standardTop = 0;

    for (const c of CROSS_HANDS) {
      const v = dk.evaluateHand(c, [], { selfDrawn: true, winKind: null })!;
      if (!v) {
        fail(`${fmt(c)}：应成和，实际 null`);
        continue;
      }
      const stdWant = refStandardFan(c, [], { selfDrawn: true, winKind: null });
      const qingWant = refQingFan(c);
      if (!v.standard) fail(`${fmt(c)}：标准形路径缺失`);
      else if (v.standard.fan !== stdWant)
        fail(`${fmt(c)}：标准形番应为 ${stdWant}，实际 ${v.standard.fan}`);
      if (!v.qing) fail(`${fmt(c)}：请胡路径缺失`);
      else if (v.qing.fan !== qingWant)
        fail(`${fmt(c)}：请胡番应为 ${qingWant}，实际 ${v.qing.fan}`);
      // 展示 / 查叫取高者，同番取标准形
      const want = Math.max(stdWant, qingWant);
      if (v.fan !== want) fail(`${fmt(c)}：展示番应为 ${want}，实际 ${v.fan}`);
      const wantSkeleton = stdWant >= qingWant ? 'standard' : 'qing';
      if (v.skeleton !== wantSkeleton)
        fail(`${fmt(c)}：skeleton 应为 ${wantSkeleton}，实际 ${v.skeleton}`);
      if (v.skeleton === 'standard') standardTop++;
      // claim 资格只看标准形（存在且 ≥1 番），与请胡番高低无关
      if (v.standard!.fan >= 1) {
        claimable++;
        if (!dk.canClaimWin(v)) fail(`${fmt(c)}：标准形 ${stdWant} 番却不能 claim`);
        else if (dk.claimPath(v)!.fan !== stdWant)
          fail(`${fmt(c)}：claim 番应为标准形 ${stdWant}，实际 ${dk.claimPath(v)!.fan}`);
      } else if (dk.canClaimWin(v)) {
        fail(`${fmt(c)}：标准形 0 番不该能 claim`);
      }
      // 两条路径互不污染：标准形 items 不含请胡，请胡 items 恰含一个 qing
      if (v.standard!.items.some((it) => it.id === 'qing'))
        fail(`${fmt(c)}：标准形路径混入了请胡番`);
      if (v.qing!.items.filter((it) => it.id === 'qing').length !== 1)
        fail(`${fmt(c)}：请胡路径缺少唯一 qing 番`);
    }

    expect(bad).toEqual([]);
    expect(claimable).toBeGreaterThan(3000);
    expect(standardTop).toBeGreaterThan(0); // 标准形番更高的手牌展示仍取标准形
    expect(standardTop).toBeLessThan(CROSS_HANDS.length);
  }, 120_000);

  it('逐手断言点炮语境（winKind = 奇数张）claim 番 = 标准形番', () => {
    const bad: string[] = [];
    let claimable = 0;
    for (const c of CROSS_HANDS) {
      const oddKind = c.findIndex((n) => n % 2 === 1);
      const v = dk.evaluateHand(c, [], { selfDrawn: false, winKind: oddKind })!;
      const stdWant = refStandardFan(c, [], { selfDrawn: false, winKind: oddKind });
      if (v.standard!.fan !== stdWant)
        bad.push(`${fmt(c)}：点炮标准番 ${v.standard!.fan} ≠ ${stdWant}`);
      if (v.qing!.fan !== refQingFan(c)) bad.push(`${fmt(c)}：点炮语境请胡番应保持不变`);
      const cp = dk.claimPath(v);
      if (stdWant >= 1) {
        claimable++;
        if (!cp || !dk.canClaimWin(v)) bad.push(`${fmt(c)}：标准形 ${stdWant} 番却不能点炮`);
        else if (cp.fan !== stdWant) bad.push(`${fmt(c)}：claim 番 ${cp.fan} ≠ 标准形 ${stdWant}`);
      } else if (cp && dk.canClaimWin(v)) {
        bad.push(`${fmt(c)}：标准形 0 番不该能点炮`);
      }
    }
    expect(bad.slice(0, 20)).toEqual([]);
    expect(claimable).toBe(CLAIMABLE_HANDS.length); // 两次独立计算必须一致
  }, 120_000);

  it('穷举实测：可点炮子集把牌打进弃牌窗口，全部出现 hu 选项', () => {
    const bad: string[] = [];
    let checked = 0;
    for (const { c, oddKind } of CLAIMABLE_HANDS) {
      const wait = [...c];
      wait[oddKind]--; // 10 张待牌
      const tiles = tilesOf(wait);
      const s = stateWith(tiles, {
        hands: [tiles, tilesOf(countsOf('147s 258p 369p 1p')), []],
        turn: 1,
        wall: [tileOfKind(9, 1)],
      });
      dk._openClaims(s, 1, tileOfKind(oddKind, 1));
      const opts = s.window?.options[0] ?? [];
      if (!opts.includes('hu')) bad.push(`${fmt(c)}：窗口 ${JSON.stringify(opts)} 缺 hu`);
      checked++;
    }
    expect(bad.slice(0, 20)).toEqual([]);
    expect(checked).toBe(CLAIMABLE_HANDS.length);
    expect(checked).toBeGreaterThan(3000);
  }, 120_000);
});
