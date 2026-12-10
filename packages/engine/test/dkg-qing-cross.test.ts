import { describe, expect, it } from 'vitest';
import { dkg as dk, dkgGame as def, mj } from '../src';

/**
 * #50 请胡分支遮蔽标准和牌（3 番带幺听 7 筒既不能胡、查叫也只按 2 番请胡算）。
 *
 * 口径（本文件逐条写死，实现不得偏离）：
 * 1. 「5 对 + 1 张」（请胡形）与「3 面子 + 1 将」（标准形）**可以同时成立**；
 *    两条路径都算番，取**番高者**，`skeleton` 填中选那条路径。
 * 2. 中选标准形 ⇒ 自摸 / 点炮 / 抢杠 / 被接请都必须可用；中选请胡 ⇒ 只能自摸
 *    声明请胡，不能点炮（定稿 §5.4 的「5 对 + 1 张不能直接点炮」只约束这类手牌）。
 * 3. 查叫番数 = 该手实际能赢的番（交叉手牌报带幺 3，而不是请胡 2）；
 *    「10 张全成对的 5 对不算听牌」(Q12) 不变。
 *
 * 穷举对拍基准：交叉手牌 = 全部 11 张标准和牌里「恰有一种牌是奇数张」的那些。
 * 参考实现独立重算两条路径（标准形逐拆法取高、请胡形按 2 番底 + 清一色 / 断幺九 / 钩），
 * 再与 `evaluateHand` 的番数逐手比对。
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

const KINDS_ALL = KINDS;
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

const numKey = (c: readonly number[]): string => c.join(',');

/** 全部 11 张标准和牌 → 过滤出「5 对 + 1 单」的交叉手牌 */
const CROSS_HANDS: number[][] = (() => {
  const seen = new Set<string>();
  const out: number[][] = [];
  for (const combo of setCombos(3)) {
    const base = new Array<number>(KINDS_ALL).fill(0);
    for (const i of combo) for (const k of SET_TYPES[i]) base[k]++;
    if (Math.max(...base) > 4) continue;
    for (let p = FIRST; p <= LAST; p++) {
      base[p] += 2;
      if (base[p] <= 4 && mj.isStandardWin(base, 3) && dk.isQingHand(base)) {
        const key = numKey(base);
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

// ---------------------------------------------------------------------------

describe('dkg #50：用户报的这手 3 番带幺（111s 99s 7p 88p 99p + 7p）', () => {
  // 11 张和牌：111s 99s 77p 88p 99p（1s3 / 9s2 / 7p2 / 8p2 / 9p2）
  const WIN = countsOf('111s 99s 77p 88p 99p');
  // 10 张待牌：111s 99s 7p 88p 99p，单等第二张 7 筒
  const WAIT = countsOf('111s 99s 7p 88p 99p');

  it('evaluateHand 判带幺 3 番（不是请胡 2 番），且确实同时是 5 对 + 1 单', () => {
    expect(mj.isStandardWin(WIN, 3)).toBe(true);
    expect(dk.isQingHand(WIN)).toBe(true);

    const v = dk.evaluateHand(WIN, [], { selfDrawn: true, winKind: null })!;
    expect(v.skeleton).toBe('standard');
    expect(v.fan).toBe(3);
    // items 明细：只有带幺 3 番这一项（无请胡、无清一色、无断幺九）
    expect(v.items).toEqual([{ id: 'daiyao', fan: 3 }]);
    expect(dk.BASE_FAN.daiyao).toBe(3);
  });

  it('自摸时 hu 与请胡同时可用（不再被请胡分支挡住）', () => {
    const tiles = tilesOf(WIN);
    const drawn = tiles[tiles.length - 1]; // 摸进的 7 筒
    const s = stateWith(tiles, { drawn: drawn.id, wall: [tileOfKind(9, 1)], turn: 0 });
    const L = dk.legalActions(s, 0)!;
    expect(L.qing).toBe(true);
    expect(L.hu).toBe(true);

    const scored = def.apply(s, 0, { type: 'hu' });
    const win = scored.players[0].won!;
    expect(win.selfDrawn).toBe(true);
    expect(win.score.skeleton).toBe('standard');
    expect(win.score.items).toEqual([{ id: 'daiyao', fan: 3 }]);
    expect(win.score.fanRaw).toBe(3);
    expect(win.score.points).toBe(8); // 2^3
  });

  it('点炮 7 筒时可选 hu，并按带幺 3 番计分', () => {
    const s = stateWith(tilesOf(WAIT), {
      // 1 号位持 10 张无关手牌（不是成和形），2 号位空手牌
      hands: [tilesOf(WAIT), tilesOf(countsOf('147s 258p 369p 1p')), []],
      turn: 1,
      wall: [tileOfKind(9, 1)],
    });

    const sevenP = tileOfKind(24, 2); // 第二张 7 筒（0 号位手里已有一张）
    dk._openClaims(s, 1, sevenP);
    const L = dk.legalActions(s, 0)!;
    expect(L.hu).toBe(true);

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

  it('抢杠 7 筒同样可以胡', () => {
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
    expect(dk.legalActions(s, 0)!.hu).toBe(true);
  });

  it('别人请胡亮 7 筒时，这手牌必须接（接请走标准形）', () => {
    const tiles = tilesOf(WAIT);
    const s = stateWith(tiles, { hands: [tiles, [], []], turn: 1, wall: [tileOfKind(9, 1)] });
    s.players[1].hand = [...tilesOf(WAIT), tileOfKind(24, 3)]; // 11 张：亮出一张 7 筒
    s.turn = 1;
    s.drawnThisTurn = s.players[1].hand[s.players[1].hand.length - 1].id;
    dk._openQing(s, 1, tileOfKind(24, 3));
    expect(s.window?.kind).toBe('qing');
    expect(s.window!.mustHu[0]).toBe(true);
    expect(s.window!.options[0]).toEqual(['hu']);
  });

  it('本人声明请胡也用同一份番数：带幺 3 番（不是请胡 2 番）', () => {
    const tiles = tilesOf(WIN);
    const drawn = tiles[tiles.length - 1];
    const s = stateWith(tiles, { drawn: drawn.id, wall: [tileOfKind(9, 1)], turn: 0 });
    s.players[1].hand = [];
    s.players[2].hand = [];
    const qingTile = tiles.find((t) => mj.kindOf(t) === FIRST)!; // 亮出一张 1 条（奇数张）
    const next = def.apply(s, 0, { type: 'qing', tile: qingTile.id });
    const win = next.players[0].won!;
    expect(win.viaQing).toBe(true);
    expect(win.score.skeleton).toBe('standard');
    expect(win.score.items).toEqual([{ id: 'daiyao', fan: 3 }]);
    expect(win.score.fanRaw).toBe(3);
  });

  it('查叫按带幺 3 番赔付（不是请胡 2 番）', () => {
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

describe('dkg #50：取番高者，而不是一律走标准形', () => {
  it('标准形 0 番 < 请胡 2 番：中选请胡，不能点炮', () => {
    // 666s + 123s + 123s + 44p：标准形是 0 番平胡（含 1 条不算断幺九），请胡 2 番
    const win = countsOf('123s 123s 666s 44p');
    expect(mj.isStandardWin(win, 3)).toBe(true);
    expect(dk.isQingHand(win)).toBe(true);

    const v = dk.evaluateHand(win, [], { selfDrawn: true, winKind: null })!;
    expect(v.skeleton).toBe('qing');
    expect(v.fan).toBe(2);
    expect(v.items).toEqual([{ id: 'qing', fan: 2 }]);

    // 点炮这张 6 条也不给 hu（只能自摸声明请胡）
    const wait = [...win];
    wait[14]--; // 去掉一张 6 条（条：1 条 = kind 9 … 6 条 = kind 14）
    const s = stateWith(tilesOf(wait), {
      hands: [tilesOf(wait), [], []],
      turn: 1,
      wall: [tileOfKind(9, 1)],
    });
    const sixS = tileOfKind(14, 2);
    dk._openClaims(s, 1, sixS);
    const L = dk.legalActions(s, 0)!;
    expect(L.hu).toBe(false); // 0 番标准形本来也不能点炮，且请胡番更高
    expect(L.peng).toBe(true); // 手里有两张 6 条，仍可碰
  });

  it('清一色交叉手牌：请胡 4 番 > 标准 2 番，取 4 番', () => {
    // 123s 123s 666s + 将 88s：标准形清一色 2 番，请胡 2+2 = 4 番
    const win = countsOf('123s 123s 666s 88s');
    expect(mj.isStandardWin(win, 3)).toBe(true);
    expect(dk.isQingHand(win)).toBe(true);
    const standard = dk.evaluateHand(win, [], { selfDrawn: true, winKind: null })!;
    expect(standard.fan).toBe(4);
    expect(standard.skeleton).toBe('qing');
    expect(standard.items).toEqual([
      { id: 'qing', fan: 2 },
      { id: 'qingyise', fan: 2 },
    ]);
  });

  it('同番取标准形（可点炮），请胡番不会因此丢失', () => {
    // 111s + 456s + 456s + 99p：标准形 0 番 + 硬卡 2 番 = 2，请胡 2 番 → 同番
    const win = countsOf('111s 456s 456s 99p');
    expect(dk.isQingHand(win), '手牌应同时是请胡形').toBe(true);
    const v = dk.evaluateHand(win, [], { selfDrawn: true, winKind: null })!;
    expect(v.fan).toBe(2);
    expect(v.skeleton).toBe('standard');
    expect(dk.canClaimWin(v)).toBe(true);
    // 非自摸（点炮）时硬卡只算 0 番，请胡 2 番更高 → 回到请胡，不能点炮
    const ron = dk.evaluateHand(win, [], { selfDrawn: false, winKind: 14 })!;
    expect(ron.fan).toBe(2);
    expect(ron.skeleton).toBe('qing');
    expect(dk.canClaimWin(ron)).toBe(false);
  });
});

describe('dkg #50：请胡独占语义不变（不能标准成和时）', () => {
  const QING_ONLY = '11s 22s 33s 44s 55s 6p';

  it('11 张请胡形且不能标准成和：仍是请胡 2 番、自摸声明专用', () => {
    const c = countsOf(QING_ONLY);
    expect(mj.isStandardWin(c, 3)).toBe(false);
    expect(dk.isQingHand(c)).toBe(true);
    const v = dk.evaluateHand(c, [], { selfDrawn: true, winKind: null })!;
    expect(v.skeleton).toBe('qing');
    expect(v.fan).toBe(2);
    expect(v.items).toEqual([{ id: 'qing', fan: 2 }]);

    const tiles = tilesOf(c);
    const s = stateWith(tiles, {
      drawn: tiles[tiles.length - 1].id,
      wall: [tileOfKind(9, 1)],
      turn: 0,
    });
    const L = dk.legalActions(s, 0)!;
    expect(L.qing).toBe(true);
    expect(L.hu).toBe(false);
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

describe('dkg #50：交叉手牌穷举对拍（全部 11 张 5 对+1 单且标准成和的手牌）', () => {
  it('规模守卫 + 每手断言番 = max(标准形番, 请胡番)、skeleton 与中选路径一致', () => {
    expect(CROSS_HANDS.length).toBeGreaterThan(100);

    const mismatches: string[] = [];
    const fail = (msg: string) => {
      if (mismatches.length < 20) mismatches.push(msg);
    };
    let standardChosen = 0;
    let qingChosen = 0;

    for (const c of CROSS_HANDS) {
      const qingFan = refQingFan(c);
      const oddKind = c.findIndex((n) => n % 2 === 1);
      for (const ctx of [
        { selfDrawn: true, winKind: null as number | null },
        { selfDrawn: false, winKind: oddKind },
      ]) {
        const stdFan = refStandardFan(c, [], ctx);
        const want = Math.max(stdFan, qingFan);
        const v = dk.evaluateHand(c, [], ctx);
        if (!v) {
          fail(`${fmt(c)} ${ctx.selfDrawn ? '自摸' : '点炮'}：应成和，实际 null`);
          continue;
        }
        if (v.fan !== want) {
          fail(
            `${fmt(c)} ${ctx.selfDrawn ? '自摸' : '点炮'}：应为 max(${stdFan}, ${qingFan}) = ${want}，实际 ${v.fan}`,
          );
          continue;
        }
        const wantSkeleton = stdFan >= qingFan ? 'standard' : 'qing';
        if (v.skeleton !== wantSkeleton) {
          fail(
            `${fmt(c)} ${ctx.selfDrawn ? '自摸' : '点炮'}：skeleton 应为 ${wantSkeleton}，实际 ${v.skeleton}`,
          );
        }
        // 中选标准形的手牌必须允许「点炮 / 抢杠 / 接请」，中选请胡的必须禁止
        if (dk.canClaimWin(v) !== (wantSkeleton === 'standard' && v.fan >= 1)) {
          fail(`${fmt(c)}：canClaimWin 与中选路径不一致`);
        }
      }
      const v = dk.evaluateHand(c, [], { selfDrawn: true, winKind: null })!;
      if (v.skeleton === 'standard') standardChosen++;
      else qingChosen++;
    }

    expect(mismatches).toEqual([]);
    // 两类都要有：只跑出一类说明枚举或比较写错了
    expect(standardChosen).toBeGreaterThan(0);
    expect(qingChosen).toBeGreaterThan(0);
  }, 120_000);

  it('交叉手牌不允许两条路径重复计番（中选请胡的 items 必须含请胡、中选标准形的必须不含）', () => {
    const tally = new Map<string, number>();
    let standardChosen = 0;
    for (const c of CROSS_HANDS) {
      const v = dk.evaluateHand(c, [], { selfDrawn: true, winKind: null })!;
      const ids = v.items.map((it) => it.id);
      const key = `${ids.map((id) => `${id}:${v.items.find((it) => it.id === id)!.fan}`).join('+')}@${v.fan}`;
      tally.set(key, (tally.get(key) ?? 0) + 1);
      if (v.skeleton === 'qing') {
        expect(ids[0], `${fmt(c)} 请胡形应含请胡番`).toBe('qing');
        expect(ids.filter((id) => id === 'qing')).toHaveLength(1);
        expect(v.fan).toBe(refQingFan(c));
      } else {
        expect(ids).not.toContain('qing');
        standardChosen++;
        // 中选标准形 ⇒ 其番数不低于请胡路径（否则就是漏取 max）
        expect(v.fan).toBeGreaterThanOrEqual(refQingFan(c));
        // 用户这手必须是带幺 3 番
        if (fmt(c) === '111s 99s 789p 789p') expect(ids).toContain('daiyao');
      }
    }
    // 两类都要出现：只跑出一类说明枚举或比较写错了
    expect(standardChosen).toBeGreaterThan(0);
    expect(standardChosen).toBeLessThan(CROSS_HANDS.length);
    // 带幺 3 番必须在清单里（用户报的那手）
    expect([...tally.keys()].some((k) => k.startsWith('daiyao:3'))).toBe(true);
  }, 120_000);
});
