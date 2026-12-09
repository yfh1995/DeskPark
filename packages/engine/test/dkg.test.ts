import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Rng, Table, dkg as dk, dkgGame as def, mj, simulate } from '../src';

function setup(players: number, seed = 7, options = def.defaultOptions) {
  return def.setup({
    players: Array.from({ length: players }, (_, i) => ({ name: `P${i + 1}`, isBot: true })),
    options,
    seed,
  });
}

// ---------------------------------------------------------------------------
// 夹具：用 "123s456p" 记法生成牌（s 条、p 筒），id 按仓库规范分配且不重复

type Tile = mj.Tile;
const SUIT: Record<string, mj.MjSuit> = { s: 'tiao', p: 'tong' };

class Pool {
  used = new Map<number, number>();
  tiles(spec: string): Tile[] {
    const out: Tile[] = [];
    let digits: number[] = [];
    for (const ch of spec.replace(/\s+/g, '')) {
      if (/\d/.test(ch)) digits.push(Number(ch));
      else {
        for (const r of digits) out.push(this.one(SUIT[ch], r));
        digits = [];
      }
    }
    return out;
  }
  one(suit: mj.MjSuit, rank: number): Tile {
    const kind = mj.suitIndex(suit) * 9 + rank - 1;
    const copy = this.used.get(kind) ?? 0;
    if (copy >= 4) throw new Error(`more than 4 of ${rank}${suit}`);
    this.used.set(kind, copy + 1);
    return mj.tileOf(mj.suitIndex(suit) * 36 + (rank - 1) * 4 + copy);
  }
}

const counts = (spec: string) => mj.countKinds(new Pool().tiles(spec));
const kind = (spec: string) => mj.kindOf(new Pool().tiles(spec)[0]);
const NO_CTX: { selfDrawn: boolean; winKind: number | null } = { selfDrawn: true, winKind: null };

function value(spec: string, melds: dk.MeldShape[] = [], ctx = NO_CTX): dk.HandValue {
  const v = dk.evaluateHand(counts(spec), melds, ctx);
  if (!v) throw new Error(`evaluateHand 返回 null：${spec}`);
  return v;
}

const fanIds = (v: dk.HandValue) => v.items.map((it) => it.id);

describe('dkg 牌库与发牌', () => {
  it('72 张，只有条、筒，每种恰 4 张', () => {
    const tiles = dk.createDkgTiles();
    expect(tiles).toHaveLength(72);
    expect(new Set(tiles.map((t) => t.suit))).toEqual(new Set(['tiao', 'tong']));
    const c = mj.countKinds(tiles);
    for (let k = 0; k < mj.KINDS; k++) {
      if (k < 9) expect(c[k]).toBe(0);
      else expect(c[k]).toBe(4);
    }
  });

  it('4 人局：庄 11 张、其余 10 张，牌墙 31 张', () => {
    const state = setup(4);
    expect(state.players).toHaveLength(4);
    expect(state.players[state.dealer].hand).toHaveLength(11);
    state.players.forEach((p, s) => {
      if (s !== state.dealer) expect(p.hand).toHaveLength(10);
    });
    expect(state.wall).toHaveLength(31);
  });

  it('3 人局同样用 72 张：庄 11、其余 10，牌墙 41 张', () => {
    const state = setup(3);
    expect(state.players).toHaveLength(3);
    expect(state.players[state.dealer].hand).toHaveLength(11);
    expect(state.wall).toHaveLength(41);
    const all = [...state.wall, ...state.players.flatMap((p) => p.hand)];
    expect(all).toHaveLength(72);
  });
});

describe('dkg 和形（3 面子 + 1 将）', () => {
  it('11 张成和；未成将不算和', () => {
    expect(dk.isWinShape(counts('123s456s789s11p'), 0)).toBe(true);
    expect(dk.isWinShape(counts('123s456s789s1p2p'), 0)).toBe(false);
  });

  it('有副露时按 3 - 碰杠数 个面子判定', () => {
    expect(dk.isWinShape(counts('123s456s99p'), 1)).toBe(true);
    expect(dk.isWinShape(counts('123s45s99p'), 1)).toBe(false);
  });

  it('公共的 isWinningShape 是 4 面子口径，不能用于 11 张和形', () => {
    // 说明性断言：同一手牌在四川口径下不成立，防止后人误用共享原语
    expect(mj.isWinningShape(counts('123s456s789s11p'), 0)).toBe(false);
  });

  it('听牌：10 张再进一张能和', () => {
    expect(dk.dkgWaits(counts('123s456s789s1p'), 0)).toEqual([kind('1p')]);
    expect(dk.dkgWaits(counts('123s456s789s11p'), 0)).toEqual([]);
  });
});

describe('dkg 番型（可叠加）', () => {
  it('平胡 0 番', () => {
    const v = value('123s234s678s55p');
    expect(fanIds(v)).toEqual(['pinghu']);
    expect(v.fan).toBe(0);
  });

  it('大对子 1 番', () => {
    const v = value('111s222s333s55p');
    expect(fanIds(v)).toContain('duidui');
    expect(v.fan).toBe(1);
  });

  it('清一色 2 番，与硬卡叠加', () => {
    const v = value('123s456s789s11s');
    expect(fanIds(v)).toContain('qingyise');
    expect(fanIds(v)).toContain('yingka');
    expect(v.fan).toBe(3);
  });

  it('带幺 3 番，与清一色叠加（不再取最高）', () => {
    const v = value('123s789s111s99s');
    expect(fanIds(v)).toContain('daiyao');
    expect(fanIds(v)).toContain('qingyise');
    // 清一色 2 + 带幺 3，另有一钩（1 条共 4 张）
    expect(fanIds(v)).toContain('gou');
    expect(v.fan).toBe(6);
  });

  it('将对 4 番，与大对子、断幺九叠加', () => {
    const v = value('222s555s888s55p');
    expect(fanIds(v)).toContain('jiangdui');
    expect(fanIds(v)).toContain('duidui');
    expect(fanIds(v)).toContain('duanyao');
    expect(v.fan).toBe(6);
  });

  it('断幺九 +1：整手牌无 1/9 才有', () => {
    expect(value('234s567s678s55p').fan).toBe(1);
    expect(fanIds(value('123s234s678s55p'))).toEqual(['pinghu']);
  });

  it('带幺与断幺九互斥', () => {
    for (let i = 0; i < 200; i++) {
      const tiles = new Pool().tiles('123s789s111s99s');
      const c = mj.countKinds(tiles);
      const v = dk.evaluateHand(c, [], NO_CTX);
      if (!v) continue;
      const ids = fanIds(v);
      expect(ids.includes('daiyao') && ids.includes('duanyao')).toBe(false);
    }
  });

  it('硬卡：自摸按 456 顺子个数，点炮只在胡 5 时算 1 卡', () => {
    const spec = '456s456s789s99p';
    expect(value(spec).items.find((it) => it.id === 'yingka')?.fan).toBe(2);
    expect(
      value(spec, [], { selfDrawn: false, winKind: kind('5s') }).items.find(
        (it) => it.id === 'yingka',
      )?.fan,
    ).toBe(1);
    const ron4 = value(spec, [], { selfDrawn: false, winKind: kind('4s') });
    expect(ron4.items.some((it) => it.id === 'yingka')).toBe(false);
  });

  it('钩：每种四张相同算 1 番（含暗藏、碰 3 + 手 1、杠）', () => {
    expect(dk.countGou(counts('1111s'))).toBe(1);
    expect(dk.countGou(counts('1111s2222p'))).toBe(2);
    const v = value('123s456s99p', [{ type: 'pung', kind: kind('1s') }]);
    expect(v.items.find((it) => it.id === 'gou')?.fan).toBe(1);
    expect(v.items.find((it) => it.id === 'yingka')?.fan).toBe(1);
  });
});

describe('dkg 请胡识别', () => {
  it('5 对 + 1 张是请胡手牌，多余那张由请胡者自选', () => {
    const c = counts('11s22s33s44s55s6p');
    expect(dk.isQingHand(c)).toBe(true);
    expect(dk.qingChoices(c)).toEqual([kind('6p')]);
    const v = dk.evaluateHand(c, [], NO_CTX)!;
    expect(v.skeleton).toBe('qing');
    expect(fanIds(v)).toContain('qing');
    expect(v.fan).toBe(2);
  });

  it('3 张相同的情况：亮出其中一张，其余恰好成 5 对', () => {
    const c = counts('111s22s33s44s55s');
    expect(dk.isQingHand(c)).toBe(true);
    expect(dk.qingChoices(c)).toEqual([kind('1s')]);
  });

  it('不是 5 对 + 1 张就不是请胡', () => {
    expect(dk.isQingHand(counts('11s22s33s44s55s66p'))).toBe(false);
    expect(dk.isQingHand(counts('11s22s33s44s56s7p'))).toBe(false);
  });

  it('5 对（10 张）有请胡的叫，但不是标准听牌（定稿 Q12）', () => {
    const c = counts('11s22s44s55s77s');
    expect(dk.isQingWait(c, 0)).toBe(true);
    expect(dk.dkgWaits(c, 0)).toEqual([]);
  });
});

describe('dkg 计分（2^番、封顶、底分 1）', () => {
  it('封顶档位 3 / 4 / 5 / 6 / 不限', () => {
    expect(dk.scoreOf(0, 4)).toBe(1);
    expect(dk.scoreOf(1, 4)).toBe(2);
    expect(dk.scoreOf(3, 4)).toBe(8);
    expect(dk.scoreOf(5, 4)).toBe(16);
    expect(dk.scoreOf(9, 4)).toBe(16);
    expect(dk.scoreOf(5, 3)).toBe(8);
    expect(dk.scoreOf(2, 6)).toBe(4);
    expect(dk.scoreOf(7, 6)).toBe(64);
    expect(dk.scoreOf(9, 0)).toBe(512);
  });

  it('0 番自摸合法，0 番不能点炮', () => {
    const v = value('123s234s678s55p');
    expect(dk.canRon(v)).toBe(false);
    const opts = { ...def.defaultOptions };
    const score = dk.scoreWin(
      v,
      {
        selfDrawn: true,
        afterKong: false,
        robbing: false,
        haidi: false,
        tianhu: false,
        dihu: false,
        dibao: false,
        declared: false,
        viaQing: false,
        fromQing: false,
      },
      opts,
      1,
    );
    expect(score.points).toBe(1);
  });

  it('报胡 +2、接请 +1、抢杠 +1、杠上花 +1 全部叠加', () => {
    const v = value('123s456s789s11p'); // 平胡 + 硬卡 = 1
    const ctx = {
      selfDrawn: true,
      afterKong: true,
      robbing: false,
      haidi: false,
      tianhu: false,
      dihu: false,
      dibao: false,
      declared: true,
      viaQing: false,
      fromQing: true,
    };
    const s = dk.scoreWin(v, ctx, { ...def.defaultOptions, fanCap: 0 }, 1);
    const ids = s.items.map((it) => it.id);
    expect(ids).toContain('baohu');
    expect(ids).toContain('jieqing');
    expect(ids).toContain('gangshanghua');
    expect(s.fanRaw).toBe(1 + 2 + 1 + 1);
    expect(s.points).toBe(2 ** s.fanRaw);
  });

  it('报胡（+2）与天胡（+4）叠加（定稿 Q11）', () => {
    const v = value('222s555s888s55p'); // 将对 4 + 大对子 1 + 断幺九 1 = 6 番
    const s = dk.scoreWin(
      v,
      {
        selfDrawn: true,
        afterKong: false,
        robbing: false,
        haidi: false,
        tianhu: true,
        dihu: false,
        dibao: false,
        declared: true,
        viaQing: false,
        fromQing: false,
      },
      { ...def.defaultOptions, fanCap: 0 },
      1,
    );
    const ids = s.items.map((it) => it.id);
    expect(ids).toContain('tianhu');
    expect(ids).toContain('baohu');
    expect(s.fanRaw).toBe(v.fan + 4 + 2);
  });

  it('封顶后分 = 2^封顶，且保留原始番数', () => {
    const v = value('222s555s888s55p'); // 6 番
    const s = dk.scoreWin(
      v,
      {
        selfDrawn: false,
        afterKong: false,
        robbing: false,
        haidi: false,
        tianhu: false,
        dihu: false,
        dibao: false,
        declared: false,
        viaQing: false,
        fromQing: false,
      },
      { ...def.defaultOptions, fanCap: 3 },
      1,
    );
    expect(s.fanRaw).toBeGreaterThanOrEqual(6);
    expect(s.fanCharged).toBe(3);
    expect(s.points).toBe(8);
  });
});

describe('dkg 向听（本地实现，3 面子口径）', () => {
  it('已和牌 -1、听牌 0、普通手牌 >= 1', () => {
    expect(dk.dkgShanten(counts('123s456s789s11p'), 0)).toBe(-1);
    expect(dk.dkgShanten(counts('123s456s789s1p'), 0)).toBe(0);
    expect(dk.dkgShanten(counts('147s258p369p1p'), 0)).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// 对局流程

const players = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ name: `P${i + 1}`, isBot: true }));

function dkgPlayer(
  spec: string,
  opts: { melds?: dk.DkgMeld[]; won?: dk.DkgWin | null; declared?: boolean } = {},
): dk.DkgPlayer {
  const p = dk.emptyPlayer();
  p.hand = spec ? new Pool().tiles(spec) : [];
  p.melds = opts.melds ?? [];
  p.won = opts.won ?? null;
  p.declared = !!opts.declared;
  return p;
}

function fakeWin(seat: number, group = 1): dk.DkgWin {
  return {
    seat,
    group,
    selfDrawn: true,
    tile: new Pool().tiles('1p')[0],
    from: null,
    viaQing: false,
    fromQing: false,
    score: { skeleton: 'standard', items: [], fanRaw: 0, fanCharged: 0, points: 0, payers: 1 },
  };
}

function craft(
  hands: (string | dk.DkgPlayer)[],
  opts: Partial<dk.DkgOptions> = {},
  dealer = 0,
): dk.DkgState {
  const s = def.setup({
    players: players(hands.length),
    options: { ...def.defaultOptions, ...opts },
    seed: 11,
  });
  s.players = hands.map((h) => (typeof h === 'string' ? dkgPlayer(h) : h));
  s.wall = [];
  s.ledger = [];
  s.receipts = [];
  s.scores = hands.map(() => 0);
  s.ready = hands.map(() => false);
  s.phase = 'play';
  s.dealer = dealer;
  s.turn = dealer;
  s.drawnThisTurn = null;
  s.dihuChance = false;
  s.window = null;
  s.lastDiscard = null;
  s.discards = 0;
  s.claimsOrKongs = 0;
  s.groups = 0;
  s.firstGroup = null;
  s.result = null;
  s.history = [];
  s.events = [];
  s.eventSeq = 0;
  return s;
}

const tile = (spec: string) => new Pool().tiles(spec)[0];

describe('dkg 流局查叫', () => {
  it('未听牌者按听牌者的最小番赔付', () => {
    // 0 号位听 2p / 5p：胡 5p 时 456s 成名副其实的硬卡（1 番），胡 2p 只有 0 番 → 取最小 0 番
    const s = craft(['456s789s55p34p', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    const { ting, notReady } = dk._settle(s);
    expect(ting).toHaveLength(1);
    expect(ting[0].seat).toBe(0);
    expect(ting[0].fan).toBe(0);
    expect(notReady).toEqual([1, 2, 3]);
    const chajiao = s.ledger.filter((e) => e.clause === 'tax.chajiao');
    expect(chajiao).toHaveLength(3);
    for (const e of chajiao) {
      expect(e.to).toBe(0);
      expect(e.amount).toBe(1); // 2^0：最小番 0 番
    }
  });

  it('已胡离桌者不参与查叫', () => {
    const s = craft([
      '456s789s55p34p',
      dkgPlayer('123s456s789s1p', { won: fakeWin(1) }),
      '147s258p369p1p',
    ]);
    dk._settle(s);
    expect(s.ledger.length).toBeGreaterThan(0);
    for (const e of s.ledger) {
      expect(e.from).not.toBe(1);
      expect(e.to).not.toBe(1);
    }
  });

  it('5 对参与查叫但不算听牌，按无叫赔付', () => {
    const s = craft(['11s22s44s55s77s', '123s456s789s1p', '147s258p369p1p']);
    const { ting, notReady } = dk._settle(s);
    expect(ting.map((t) => t.seat)).toEqual([1]);
    expect(notReady).toContain(0);
    const paid = s.ledger.filter((e) => e.clause === 'tax.chajiao' && e.from === 0);
    expect(paid).toHaveLength(1);
  });

  it('晒太阳：未胡 + 无叫 + 至少一杠，赔其他未胡者各 3 番', () => {
    const kongMeld: dk.DkgMeld = {
      type: 'kong',
      kongType: 'an',
      kind: kind('1s'),
      tiles: new Pool().tiles('1111s'),
      from: null,
    };
    const s = craft([
      dkgPlayer('147s258p369p1p', { melds: [kongMeld] }),
      '147s258p369p1p',
      '147s258p369p1p',
    ]);
    const { notReady } = dk._settle(s);
    expect(notReady).toContain(0);
    const sunshine = s.ledger.filter((e) => e.clause === 'tax.sunshine');
    expect(sunshine.filter((e) => e.from === 0)).toHaveLength(2);
    for (const e of sunshine) expect(e.amount).toBe(8); // 2^3
  });
});

describe('dkg 杠分与呼叫转移', () => {
  it('杠分恒为 1；杠上炮时杠分转给胡牌者', () => {
    const s = craft(['123s456s789s2p', '123s456s789s1p', '147s258p369p1p', '147s258p369p1p']);
    s.players[0].hand = new Pool().tiles('123s456s789s2p');
    dk._payKong(s, 1, 'an', null, kind('1s'));
    const kongEntries = s.ledger.filter((e) => e.clause === 'kong.an');
    expect(kongEntries).toHaveLength(3); // 其余三家各付 1
    for (const e of kongEntries) {
      expect(e.amount).toBe(1);
      expect(e.to).toBe(1);
    }
    expect(s.players[1].afterKong).toBe(true);

    const riverTile = new Pool().tiles('2p')[0];
    dk._ronWins(s, [0], 1, riverTile, { robbing: false, afterKong: true });
    const win = s.players[0].won!;
    expect(win.score.items.map((i) => i.id)).toContain('gangshangpao');
    const transfer = s.ledger.filter((e) => e.clause === 'pay.hujiao_zhuanyi');
    expect(transfer).toHaveLength(1);
    expect(transfer[0].from).toBe(1);
    expect(transfer[0].to).toBe(0);
    expect(transfer[0].amount).toBe(3); // 本次杠收 3 分，全部转给胡牌者
    expect(s.ledger.reduce((a, e) => a + e.amount, 0)).toBeGreaterThan(0);
    const deltas = dk.deltasOf(s.ledger, s.players.length);
    expect(deltas.reduce((a, b) => a + b, 0)).toBe(0);
  });
});

describe('dkg 一炮多响与庄家轮转', () => {
  it('一炮多响：点炮者付所有胡家，由放炮者坐庄', () => {
    const s = craft(['123s456s789s2p', '123s456s789s2p', '123s456s789s1p', '147s258p369p1p']);
    s.players[0].hand = new Pool().tiles('123s456s789s2p');
    s.players[1].hand = new Pool().tiles('123s456s789s2p');
    const riverTile = new Pool().tiles('2p')[0];
    dk._ronWins(s, [0, 1], 2, riverTile, { robbing: false, afterKong: false });
    expect(s.players[0].won).not.toBeNull();
    expect(s.players[1].won).not.toBeNull();
    const paid = s.ledger.filter((e) => e.clause === 'pay.dianpao');
    expect(paid).toHaveLength(2);
    for (const e of paid) {
      expect(e.from).toBe(2);
      expect(e.amount).toBe(s.players[0].won!.score.points);
    }
    expect(s.firstGroup).toEqual({ seats: [0, 1], supplier: 2 });
    dk._endRound(s, 'wall');
    expect(s.result!.nextDealer).toBe(2);
  });

  it('单个首胡者坐庄', () => {
    const s = craft(['123s456s789s2p', '123s456s789s1p', '147s258p369p1p', '147s258p369p1p']);
    dk._ronWins(s, [2], 1, new Pool().tiles('2p')[0], { robbing: false, afterKong: false });
    dk._endRound(s, 'wall');
    expect(s.result!.nextDealer).toBe(2);
  });

  it('无人胡：无人赔分连庄，有人赔分则赔分最多者坐庄', () => {
    const hands = ['147s258p369p1p', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p'];
    const stay = craft(hands, {}, 1);
    dk._endRound(stay, 'wall');
    expect(stay.result!.nextDealer).toBe(1);

    const s = craft(hands, {}, 1);
    s.ledger = [
      { from: 1, to: 0, amount: 2, clause: 'tax.chajiao' },
      { from: 2, to: 0, amount: 8, clause: 'tax.chajiao' },
    ];
    dk._endRound(s, 'wall');
    expect(s.result!.nextDealer).toBe(2);
  });
});

describe('dkg 血战结束', () => {
  it('4 人局 3 胡结束；3 人局 2 胡结束', () => {
    const s4 = craft(['147s258p369p1p', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    s4.players[0].won = fakeWin(0);
    s4.players[1].won = fakeWin(1, 2);
    expect(dk._finishIfLast(s4)).toBe(false);
    s4.players[2].won = fakeWin(2, 3);
    expect(dk._finishIfLast(s4)).toBe(true);
    expect(s4.phase).toBe('roundOver');

    const s3 = craft(['147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    s3.players[0].won = fakeWin(0);
    expect(dk._finishIfLast(s3)).toBe(false);
    s3.players[1].won = fakeWin(1, 2);
    expect(dk._finishIfLast(s3)).toBe(true);
  });
});

describe('dkg 整局模拟与不变量', () => {
  function checkInvariants(state: dk.DkgState) {
    let total = state.wall.length;
    for (const p of state.players) {
      total += p.hand.length;
      total += p.river.length;
      for (const m of p.melds) total += m.tiles.length;
    }
    // 补杠在抢杠窗口里，第四张暂时只存在于 window.tile
    if (state.window?.kind === 'rob' && state.window.tile) total += 1;
    expect(total).toBe(72);
    const counts = mj.countKinds([
      ...state.wall,
      ...state.players.flatMap((p) => [...p.hand, ...p.river, ...p.melds.flatMap((m) => m.tiles)]),
      ...(state.window?.kind === 'rob' && state.window.tile ? [state.window.tile] : []),
    ]);
    for (let k = 0; k < mj.KINDS; k++) expect(counts[k]).toBeLessThanOrEqual(4);
  }

  function playThrough(n: number, seed: number) {
    const rng = new Rng(seed);
    let state = def.setup({
      players: players(n),
      options: { ...def.defaultOptions, rounds: 2, sunshine: true },
      seed,
    });
    let steps = 0;
    while (!def.isOver(state) && steps < 20000) {
      const active = def.activeSeats(state);
      expect(active.length).toBeGreaterThan(0);
      const seat = active[rng.int(active.length)];
      const action = def.bot(def.view(state, seat), seat, rng);
      const err = def.validate(state, seat, action);
      expect(err).toBeNull();
      state = def.apply(state, seat, action);
      checkInvariants(state);
      steps++;
    }
    expect(steps).toBeLessThan(20000);
    expect(state.phase).toBe('matchOver');
    for (const h of state.history) {
      expect(h.deltas.reduce((a, b) => a + b, 0)).toBe(0);
    }
    expect(state.players).toHaveLength(n);
    return state;
  }

  it('4 人局：整局跑通、账本守恒、牌数守恒', () => {
    for (const seed of [1, 2, 3]) playThrough(4, seed);
  });

  it('3 人局：同样 72 张，整局跑通', () => {
    for (const seed of [4, 5, 6]) playThrough(3, seed);
  });
});

// ---------------------------------------------------------------------------
// 声明类机制

describe('dkg 报胡', () => {
  it('报胡窗口：只有起手听牌者可以声明，声明后进入打牌', () => {
    const s = craft(['123s456s789s1p', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    dk.startRound(s);
    expect(s.phase).toBe('bao');
    expect(s.window?.kind).toBe('bao');
    expect(dk.legalActions(s, 0)?.bao).toBe(true);
    expect(dk.legalActions(s, 1)).toBeNull();
    const next = def.apply(s, 0, { type: 'bao', declare: true });
    expect(next.players[0].declared).toBe(true);
    expect(next.phase).toBe('play');
    expect(next.window).toBeNull();
  });

  it('报胡后锁手：只能打摸上来的那张', () => {
    const s = craft(['123s456s789s1p', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    s.players[0].declared = true;
    s.turn = 0;
    const drawn = s.players[0].hand[0];
    s.drawnThisTurn = drawn.id;
    const L = dk.legalActions(s, 0)!;
    expect(L.discard).toEqual([drawn.id]);
    expect(def.validate(s, 0, { type: 'discard', tile: drawn.id })).toBeNull();
  });

  it('报胡后不能碰，但可以杠', () => {
    const s = craft(['111s22s33s44s55s', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    s.players[0].declared = true;
    s.wall = [tile('9p')];
    dk._openClaims(s, 1, tile('1s'));
    expect(s.window?.kind).toBe('claims');
    expect(s.window!.options[0]).toContain('gang');
    expect(s.window!.options[0]).not.toContain('peng');
    const L = dk.legalActions(s, 0)!;
    expect(L.peng).toBe(false);
    expect(L.gang).toHaveLength(1);
  });

  it('报胡 +2 番叠加到和牌', () => {
    const s = craft(['123s456s789s22p', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    s.players[0].declared = true;
    s.turn = 0;
    s.wall = [tile('9p')];
    s.drawnThisTurn = s.players[0].hand[s.players[0].hand.length - 1].id;
    const L = dk.legalActions(s, 0)!;
    expect(L.hu).toBe(true);
    const next = def.apply(s, 0, { type: 'hu' });
    const win = next.players[0].won!;
    const ids = win.score.items.map((i) => i.id);
    expect(ids).toContain('baohu');
    expect(win.score.fanRaw).toBeGreaterThanOrEqual(2);
  });

  it('报胡窗口不放行 pass；旧客户端直接下发 pass 也不会崩（回归）', () => {
    const s = craft(['123s456s789s1p', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    dk.startRound(s);
    expect(s.phase).toBe('bao');
    expect(s.window?.kind).toBe('bao');
    expect(s.window?.source).toBeNull();
    const L = dk.legalActions(s, 0)!;
    expect(L.bao).toBe(true);
    expect(L.pass).toBe(false);
    expect(def.validate(s, 0, { type: 'pass' })).not.toBeNull();
    // 不报的唯一合法说法是 { type: 'bao', declare: false }
    expect(def.validate(s, 0, { type: 'bao', declare: false })).toBeNull();

    // 绕过 validate 的老脚本/旧客户端：pass 仍必须安全收尾，
    // 不得再抛 "Cannot set properties of undefined (setting 'afterKong')"
    expect(() => def.apply(s, 0, { type: 'pass' })).not.toThrow();
    const next = def.apply(s, 0, { type: 'pass' });
    expect(next.window).toBeNull();
    expect(next.phase).toBe('play');
    expect(next.turn).toBe(next.dealer);
    expect(next.drawnThisTurn).toBeNull();
  });
});

describe('dkg 请胡', () => {
  const qingHand = '11s22s33s44s55s6p';

  it('5 对自摸才能请胡，亮出的多余那张由请胡者自选', () => {
    const s = craft([qingHand, '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    s.turn = 0;
    const sixP = s.players[0].hand.find((t) => mj.kindOf(t) === kind('6p'))!;
    s.drawnThisTurn = sixP.id;
    const L = dk.legalActions(s, 0)!;
    expect(L.qing).toBe(true);
    expect(L.hu).toBe(false);
    expect(def.validate(s, 0, { type: 'qing', tile: sixP.id })).toBeNull();
    const oneS = s.players[0].hand.find((t) => mj.kindOf(t) === kind('1s'))!;
    expect(def.validate(s, 0, { type: 'qing', tile: oneS.id })).not.toBeNull();
  });

  it('他人弃牌时不能请胡，5 对只能碰或过', () => {
    const s = craft(['11s22s44s55s99p', '147s258p369p1p', '147s258p369p1p']);
    s.wall = [tile('5p')];
    dk._openClaims(s, 1, tile('9p'));
    const L = dk.legalActions(s, 0)!;
    expect(L.qing).toBe(false);
    expect(L.hu).toBe(false);
    expect(L.peng).toBe(true);
  });

  it('无人能接时请胡成功：按自摸结算，请胡者离桌', () => {
    const s = craft([qingHand, '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    s.turn = 0;
    s.wall = [tile('9p')];
    const sixP = s.players[0].hand.find((t) => mj.kindOf(t) === kind('6p'))!;
    s.drawnThisTurn = sixP.id;
    const next = def.apply(s, 0, { type: 'qing', tile: sixP.id });
    expect(next.window).toBeNull();
    const win = next.players[0].won!;
    expect(win.viaQing).toBe(true);
    expect(win.selfDrawn).toBe(true);
    expect(win.score.skeleton).toBe('qing');
    expect(win.score.items.some((i) => i.id === 'qing')).toBe(true);
    const pays = next.ledger.filter((e) => e.clause === 'pay.qing');
    expect(pays).toHaveLength(3);
    for (const e of pays) {
      expect(e.to).toBe(0); // 请胡成功按自摸：其余未胡者各付一份
      expect(e.from).not.toBe(0);
      expect(e.amount).toBe(win.score.points);
    }
  });

  it('有人能接必须接（0 番也接）：接胡者 +1 番「接请」，请胡者继续打', () => {
    const s = craft([qingHand, '123s456s789s6p', '147s258p369p1p', '147s258p369p1p']);
    s.turn = 0;
    s.wall = [tile('9p')];
    const sixP = s.players[0].hand.find((t) => mj.kindOf(t) === kind('6p'))!;
    s.drawnThisTurn = sixP.id;
    const opened = def.apply(s, 0, { type: 'qing', tile: sixP.id });
    expect(opened.window?.kind).toBe('qing');
    expect(opened.window!.mustHu[1]).toBe(true);
    expect(opened.window!.options[1]).toEqual(['hu']);
    const L1 = dk.legalActions(opened, 1)!;
    expect(L1.hu).toBe(true);
    expect(L1.pass).toBe(false);

    const after = def.apply(opened, 1, { type: 'hu' });
    const win = after.players[1].won!;
    expect(win.from).toBe(0);
    expect(win.fromQing).toBe(true);
    expect(win.score.items.some((i) => i.id === 'jieqing')).toBe(true);
    expect(dk.describeScore(win.score)).toContain('接请');
    expect(after.players[0].won).toBeNull();
    expect(after.players[0].qingPending).toBe(true);
    expect(after.players[0].hand).toHaveLength(10);
    expect(after.players[0].qingTile).toBeNull();
    expect(after.ledger.some((e) => e.clause === 'pay.qing' && e.from === 0)).toBe(true);
  });
});

describe('dkg 抢杠', () => {
  it('补杠开抢杠窗口；被抢则补杠不成立、记 +1 番', () => {
    const pungMeld: dk.DkgMeld = {
      type: 'pung',
      kind: kind('5p'),
      tiles: new Pool().tiles('555p'),
      from: 2,
    };
    const s = craft([
      dkgPlayer('5p123s456s99s', { melds: [pungMeld] }),
      '123s456s789s5p',
      '147s258p369p1p',
      '147s258p369p1p',
    ]);
    s.wall = [tile('9p')];
    s.turn = 0;
    const five = s.players[0].hand.find((t) => mj.kindOf(t) === kind('5p'))!;
    const L = dk.legalActions(s, 0)!;
    expect(L.gang.some((g) => g.type === 'ba')).toBe(true);

    const opened = def.apply(s, 0, { type: 'gang', tile: five.id });
    expect(opened.window?.kind).toBe('rob');
    expect(opened.players[0].melds[0].type).toBe('pung');

    const after = def.apply(opened, 1, { type: 'hu' });
    const win = after.players[1].won!;
    expect(win.score.items.some((i) => i.id === 'qianggang')).toBe(true);
    expect(after.players[0].melds[0].type).toBe('pung');
    expect(after.ledger.some((e) => e.clause.startsWith('kong.'))).toBe(false);
  });
});

describe('dkg 漏胡', () => {
  it('弃胡后同番不能再胡，摸牌后解除', () => {
    const s = craft(['222s555s888s5p', '147s258p369p1p', '147s258p369p1p']);
    s.wall = [tile('9p'), tile('9p'), tile('9p')];
    dk._openClaims(s, 1, tile('5p'));
    expect(s.window!.options[0]).toContain('hu');
    s.window!.decisions[0] = { type: 'pass' };
    dk._resolveWindow(s);
    const f = s.players[0].passFan;
    expect(f).not.toBeNull();
    expect(f!).toBeGreaterThan(0);
    expect(dk.allowedHu(s.players[0], f!)).toBe(false);
    expect(dk.allowedHu(s.players[0], f! + 1)).toBe(true);

    // 同番再次打出 → 不再提供胡（无人可表态，窗口直接关闭）
    dk._openClaims(s, 1, tile('5p'));
    expect(s.window).toBeNull();

    dk._draw(s, 0);
    expect(s.players[0].passFan).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 电脑玩家与出牌记录

describe('dkg 电脑玩家与出牌记录', () => {
  it('14 个种子 × 3/4 人：电脑玩家从不产生非法动作，账本守恒', () => {
    for (let seed = 1; seed <= 14; seed++) {
      const n = seed % 2 === 0 ? 4 : 3;
      const { state } = simulate(def, n, { ...def.defaultOptions, rounds: 2 }, seed);
      expect(state.phase).toBe('matchOver');
      expect(state.players).toHaveLength(n);
      for (const h of state.history) {
        expect(h.deltas.reduce((a, b) => a + b, 0)).toBe(0);
      }
    }
  });

  it('信息隐藏：他人手牌不可见，请胡亮牌公开，窗口只发给需要表态的座位', () => {
    const s = craft([qingHandOf(), '123s456s789s6p', '147s258p369p1p', '147s258p369p1p']);
    s.turn = 0;
    const sixP = s.players[0].hand.find((t) => mj.kindOf(t) === kind('6p'))!;
    s.drawnThisTurn = sixP.id;
    const opened = def.apply(s, 0, { type: 'qing', tile: sixP.id });

    const v1 = def.view(opened, 1);
    expect(v1.players[0].qingTile).not.toBeNull(); // 规则要求公开
    expect(v1.players[0].hand).toBeNull(); // 他人手牌仍然隐藏
    expect(v1.hand.length).toBeGreaterThan(0); // 自己的手牌单独给
    expect(v1.hand).toHaveLength(opened.players[1].hand.length);
    expect(v1.players[0].passFan).toBeNull();

    const spectator = def.view(opened, null);
    expect(spectator.window).toBeNull();
    expect(spectator.players.every((p) => p.hand === null)).toBe(true);
    expect(spectator.hand).toEqual([]);
  });

  it('出牌记录只输出公开信息', () => {
    const s = craft(['123s456s789s1p', '147s258p369p1p', '147s258p369p1p', '147s258p369p1p']);
    s.turn = 0;
    const tileToDiscard = s.players[0].hand[0];
    s.drawnThisTurn = tileToDiscard.id;
    s.wall = [tile('9p')];
    const next = def.apply(s, 0, { type: 'discard', tile: tileToDiscard.id });
    const v = def.view(next, 2);
    expect(v.log.length).toBeGreaterThan(0);
    expect(v.log[v.log.length - 1]).toContain('打出');
    expect(v.players[0].hand).toBeNull();
  });

  it('碰牌出牌记录带牌名，不再出现 NaN/undefined', () => {
    const s = craft(['33p456s789s11p', '3p147s258p369p', '147s258p369p1p', '147s258p369p1p']);
    s.wall = [tile('9p')];
    dk._openClaims(s, 1, tile('3p'));
    expect(s.window?.kind).toBe('claims');
    expect(dk.legalActions(s, 0)!.peng).toBe(true);

    const next = def.apply(s, 0, { type: 'peng' });
    expect(next.players[0].melds).toHaveLength(1);
    expect(next.players[0].melds[0]).toMatchObject({ type: 'pung', kind: kind('3p') });
    expect(next.events.at(-1)).toMatchObject({ type: 'peng', seat: 0, from: 1, kind: kind('3p') });

    const text = def.view(next, 2).log.at(-1)!;
    expect(text).toBe('1 号位碰 3筒');
    expect(text).not.toMatch(/NaN|undefined/);
  });

  it('杠事件同样带牌名', () => {
    const s = craft(['123s456s789s2p', '123s456s789s1p', '147s258p369p1p', '147s258p369p1p']);
    dk._payKong(s, 1, 'an', null, kind('1s'));
    const text = dk.eventText(s.events.at(-1)!);
    expect(text).toBe('2 号位暗杠 1条');
    expect(text).not.toMatch(/NaN|undefined/);
  });

  it('旧事件缺 kind 时只显示动作，不显示牌名', () => {
    const legacy = { seq: 1, type: 'peng', seat: 1, from: 0 } as unknown as dk.DkgEvent;
    expect(dk.eventText(legacy)).toBe('2 号位碰');
    expect(dk.eventText(legacy)).not.toMatch(/NaN|undefined/);
  });
});

function qingHandOf(): string {
  return '11s22s33s44s55s6p';
}

// ---------------------------------------------------------------------------
// 断卡钩修复（2/4）：自摸付家人数、查叫番型项

describe('dkg 自摸付家人数（5a）与查叫番型项（6）', () => {
  const filler = '147s258p369p1p';

  function selfDraw(hands: dk.DkgPlayer[]): dk.DkgState {
    const s = craft(hands);
    s.wall = [tile('9p')];
    s.drawnThisTurn = s.players[0].hand[s.players[0].hand.length - 1].id;
    dk._selfDrawWin(s, 0);
    return s;
  }

  it('自摸 payers = 除自己外的未胡者数量，账本仍是逐家各付一份', () => {
    const s = selfDraw([
      dkgPlayer('123s456s789s22p'),
      dkgPlayer(filler),
      dkgPlayer(filler),
      dkgPlayer(filler),
    ]);
    const win = s.players[0].won!;
    expect(win.selfDrawn).toBe(true);
    expect(win.score.payers).toBe(3);
    const zimo = s.ledger.filter((e) => e.clause === 'pay.zimo');
    expect(zimo).toHaveLength(3);
    for (const e of zimo) expect(e.amount).toBe(win.score.points);
    expect(dk.deltasOf(s.ledger, 4)).toEqual([
      win.score.points * 3,
      -win.score.points,
      -win.score.points,
      -win.score.points,
    ]);
  });

  it('已胡者不付自摸分：payers 随未胡人数下降', () => {
    const s = selfDraw([
      dkgPlayer('123s456s789s22p'),
      dkgPlayer(filler, { won: fakeWin(1) }),
      dkgPlayer(filler),
      dkgPlayer(filler),
    ]);
    const win = s.players[0].won!;
    expect(win.score.payers).toBe(2);
    expect(s.ledger.filter((e) => e.clause === 'pay.zimo')).toHaveLength(2);
  });

  it('点炮 payers 恒为 1（不分摊）', () => {
    const s = craft(['123s456s789s1p', '123s456s789s2p', filler, filler]);
    dk._ronWins(s, [1], 0, new Pool().tiles('2p')[0], { robbing: false, afterKong: false });
    const win = s.players[1].won!;
    expect(win).not.toBeNull();
    expect(win.selfDrawn).toBe(false);
    expect(win.score.payers).toBe(1);
    expect(s.ledger.filter((e) => e.clause === 'pay.dianpao')).toHaveLength(1);
  });

  it('查叫带出听牌者的牌型与加番项（items 与 fan 同源）', () => {
    // 0 番最小番：听 2p 时平胡（无断幺九、无硬卡）
    const s = craft(['456s789s55p34p', filler, filler, filler]);
    const { ting } = dk._settle(s);
    expect(ting).toHaveLength(1);
    expect(ting[0].seat).toBe(0);
    expect(ting[0].fan).toBe(0);
    expect(ting[0].items.map((it) => it.id)).toEqual(['pinghu']);
    expect(ting[0].items.reduce((a, b) => a + b.fan, 0)).toBe(ting[0].fan);
  });

  it('查叫的最小番若不是 0 番，items 同样跟着最小番走', () => {
    // 清一色听 1s：2 番起（456s 的硬卡只在自摸或胡 5 时才算，这里的叫不是 5）
    const s = craft(['123s456s789s1s', filler, filler, filler]);
    const t = dk.tingMinFan(s, 0)!;
    expect(t.kind).toBe(kind('1s'));
    expect(t.fan).toBe(2);
    expect(t.items).toEqual([{ id: 'qingyise', fan: 2 }]);
  });
});

// ---------------------------------------------------------------------------
// 断卡钩修复（3）：血战未结束时的揭示范围 + 准备阶段的人工门

describe('dkg 胡牌揭示范围', () => {
  const filler = '147s258p369p1p';

  it('血战中途已胡者：整手牌不公开，其余座位也不公开', () => {
    const win = fakeWin(1);
    const s = craft([filler, dkgPlayer('123s456s789s1p', { won: win }), filler, filler]);
    expect(s.phase).toBe('play'); // 一人胡牌，phase 仍是 play
    const other = def.view(s, 0);
    expect(other.players.map((p) => p.hand)).toEqual([null, null, null, null]);
    const own = def.view(s, 1);
    expect(own.players[1].hand).toBeNull();
    const spectator = def.view(s, null);
    expect(spectator.players.every((p) => p.hand === null)).toBe(true);
  });

  it('winTile 等于该玩家胡的那张：自摸牌与放炮牌都只公开这一张', () => {
    const zimo = fakeWin(1);
    const s1 = craft([filler, dkgPlayer('123s456s789s1p', { won: zimo }), filler, filler]);
    const v1 = def.view(s1, 0);
    expect(v1.players[1].winTile!.id).toBe(zimo.tile.id);
    expect(v1.players[0].winTile).toBeNull();
    expect(v1.players[2].winTile).toBeNull();
    expect(v1.players[3].winTile).toBeNull();

    const s2 = craft(['123s456s789s1p', '123s456s789s2p', filler, filler]);
    const pao = new Pool().tiles('2p')[0];
    dk._ronWins(s2, [1], 0, pao, { robbing: false, afterKong: false });
    const v2 = def.view(s2, 2);
    expect(v2.players[1].won!.selfDrawn).toBe(false);
    expect(v2.players[1].winTile!.id).toBe(pao.id);
    expect(mj.kindOf(v2.players[1].winTile!)).toBe(kind('2p'));
    expect(v2.players[1].hand).toBeNull();
  });

  it('本盘结束后（roundOver）所有座位的手牌都公开', () => {
    const s = craft([filler, dkgPlayer('123s456s789s1p', { won: fakeWin(1) }), filler, filler]);
    dk._endRound(s, 'wall');
    expect(s.phase).toBe('roundOver');
    const v = def.view(s, 0);
    for (const p of v.players) {
      expect(p.hand).not.toBeNull();
      expect(p.hand!.length).toBeGreaterThan(0);
    }
    expect(v.players[1].winTile).not.toBeNull();
  });
});

describe('dkg 准备阶段人工门', () => {
  const filler = '147s258p369p1p';
  const opts = { ...def.defaultOptions, rounds: 8 };

  /** 「本盘已结束、全员未准备」的状态 */
  function roundOverState(): dk.DkgState {
    const s = craft([filler, filler, filler, filler], { rounds: 8 });
    dk._endRound(s, 'wall');
    expect(s.phase).toBe('roundOver');
    return s;
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('roundOver：真人仍在 activeSeats 内，但不排超时定时器，60s 后仍未准备', () => {
    const table = new Table(
      def,
      [
        { name: '我', isBot: false, connected: true },
        { name: 'B1', isBot: true },
        { name: 'B2', isBot: true },
        { name: 'B3', isBot: true },
      ],
      opts,
      { initialState: roundOverState(), humanTimeoutMs: 30_000 },
    );
    try {
      table.start();
      // 人工门不改变 activeSeats：真人必须留在放行门里才能自己点「准备」
      expect(def.activeSeats(table.state)).toContain(0);
      expect(table.deadlines).not.toHaveProperty('0');
      expect(table.deadlines[0]).toBeUndefined();

      vi.advanceTimersByTime(30_000);
      vi.advanceTimersByTime(30_000);
      expect(table.state.phase).toBe('roundOver');
      expect(table.state.ready[0]).toBe(false);
      // 机器人照常自动准备
      expect(table.state.ready.slice(1)).toEqual([true, true, true]);

      // 真人自己点准备，才会开下一盘
      expect(table.act(0, { type: 'ready' })).toBeNull();
      expect(table.state.round).toBe(2);
      expect(table.state.players[table.state.dealer].hand).toHaveLength(11);
      expect(table.state.wall.length).toBeGreaterThan(0);
      // 发牌后可能先进报胡窗口：各座位过掉即进入 play
      for (let guard = 0; table.state.phase === 'bao' && guard < 10; guard++) {
        const seat = def.activeSeats(table.state)[0];
        if (seat === undefined) break;
        expect(table.act(seat, { type: 'bao', declare: false })).toBeNull();
      }
      expect(table.state.phase).toBe('play');
    } finally {
      table.dispose();
    }
  });

  it('跨阶段残留：上一阶段的超时定时器在进入 roundOver 时被清掉', () => {
    const play = craft([filler, filler, filler, filler], { rounds: 8 });
    const table = new Table(
      def,
      [
        { name: '我', isBot: false, connected: true },
        { name: 'B1', isBot: true },
        { name: 'B2', isBot: true },
        { name: 'B3', isBot: true },
      ],
      opts,
      { initialState: play, humanTimeoutMs: 30_000 },
    );
    try {
      table.start();
      expect(table.state.phase).toBe('play');
      expect(table.deadlines[0]).toBeGreaterThan(0); // 自己的回合有倒计时

      // 别的座位让本盘结束：换成结算后的局面并重新调度
      table.state = roundOverState();
      table.start();
      expect(table.deadlines[0]).toBeUndefined();

      vi.advanceTimersByTime(60_000);
      expect(table.state.ready[0]).toBe(false);
      expect(table.state.phase).toBe('roundOver');
    } finally {
      table.dispose();
    }
  });

  it('托管 / 掉线 / 电脑座位仍自动准备', () => {
    const table = new Table(
      def,
      [
        { name: '我', isBot: false, connected: true },
        { name: '托管', isBot: false, auto: true, connected: true },
        { name: '掉线', isBot: false, connected: false },
        { name: '电脑', isBot: true },
      ],
      opts,
      { initialState: roundOverState(), humanTimeoutMs: 30_000 },
    );
    try {
      table.start();
      expect(table.deadlines).not.toHaveProperty('0');
      vi.advanceTimersByTime(5_000);
      expect(table.state.ready).toEqual([false, true, true, true]);
      expect(table.state.phase).toBe('roundOver');
    } finally {
      table.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// #37 机器人节奏：每步固定 1s + 碰杠胡窗口串行
//
// 串行顺序（与 `resolveWindow` 的结算顺序同源）：
//   1. 只有一家有选择 → 就是它自己（单座位窗口）；
//   2. 多家有选择 → 能胡者优先，其次杠，最后碰；同一优先级按座次升序，
//      与结算里的 `order = others(state, source)` 逐项对齐（碰杠胡窗口）；
//   3. 报胡窗口没有源位，按座次升序；
//   4. 一旦有人胡，只能胡的座位仍要表态（一炮多响），其余杠/碰被压制；
//      一旦有人杠或碰，后面同级的座位都被压制——否则会让人点一个注定被忽略的按钮。

describe('dkg 机器人节奏（1s / 窗口串行）', () => {
  const bots = (n: number) => players(n);
  const opts = { ...def.defaultOptions, rounds: 8 };

  it('元数据：每步固定 1000ms（lo === hi，引擎取 delay = lo）', () => {
    expect(def.meta.botDelayMs).toEqual([1000, 1000]);
    const [lo, hi] = def.meta.botDelayMs!;
    // core/table.ts: delay = lo + Math.random() * (hi - lo) → lo === hi 时恒为 1000
    expect(lo).toBe(hi);
  });

  it('单座位窗口：activeSeats 只返回这一家；全部 pass 后回到出牌者下家', () => {
    const s = craft(['33p147s258p69p', '147s258p369s', '147s258p369s1p']);
    s.wall = [tile('9p'), tile('9p'), tile('9p')];
    dk._openClaims(s, 1, tile('3p'));
    expect(s.window!.options[0]).toEqual(['peng', 'pass']);
    expect(def.activeSeats(s)).toEqual([0]);
    expect(dk._currentClaimant(s)).toBe(0);

    const next = def.apply(s, 0, { type: 'pass' });
    expect(next.window).toBeNull();
    expect(next.turn).toBe(2); // nextActive(1) = 2
    expect(next.drawnThisTurn).not.toBeNull();
  });

  it('双家可碰：同优先级按座次排队，前一家表态后才轮到后一家', () => {
    // 真实 72 张牌堆不可能出现两家各 2 张同牌（2 + 2 + 弃牌 > 4），
    // 这里是刻意的合成局面，只用来验证「同一优先级的排队顺序」。
    const s = craft(['33p147s258p69p', '147s258p369s', '33p147s258p69p']);
    s.wall = [tile('9p')];
    dk._openClaims(s, 1, tile('3p'));
    expect(s.window!.options[0]).toContain('peng');
    expect(s.window!.options[2]).toContain('peng');
    // 同级按座次升序（= resolveWindow 的 others(state, 1) = [0, 2]）
    expect(def.activeSeats(s)).toEqual([0]);
    expect(dk.legalActions(s, 2)).toBeNull();
    expect(def.validate(s, 2, { type: 'peng' })).not.toBeNull();

    const afterPass = def.apply(s, 0, { type: 'pass' });
    expect(afterPass.window).not.toBeNull();
    expect(def.activeSeats(afterPass)).toEqual([2]);

    const afterPeng = def.apply(afterPass, 2, { type: 'peng' });
    expect(afterPeng.window).toBeNull();
    expect(afterPeng.players[2].melds).toHaveLength(1);
    expect(afterPeng.players[0].melds).toHaveLength(0);
  });

  it('一胡一碰：能胡者先表态，碰家被压制（不会先碰走本该胡的牌）', () => {
    // 碰家在座次上更靠前（order = [0, 2] 里的第一个），能胡的是 2 号位
    const s = craft(['55p147s258s69s', '147s258p369s', '222s555s888s5p']);
    s.wall = [tile('9p'), tile('9p'), tile('9p')];
    dk._openClaims(s, 1, tile('5p'));
    expect(s.window!.options[0]).toEqual(['peng', 'pass']);
    expect(s.window!.options[2]).toContain('hu');
    // 座次上碰家 0 在胡家 2 前面，但优先级胡 > 碰 → 先问 2
    expect(def.activeSeats(s)).toEqual([2]);
    expect(dk.legalActions(s, 0)).toBeNull();

    const next = def.apply(s, 2, { type: 'hu' });
    expect(next.window).toBeNull(); // 碰家被压制，直接结算
    expect(next.players[2].won).not.toBeNull();
    expect(next.players[0].melds).toHaveLength(0);
    expect(next.players[0].won).toBeNull();
  });

  it('双家可胡：一炮多响仍然串行表态，两家都胡', () => {
    const s = craft(['222s555s888s5p', '147s258p369s', '222s555s888s5p']);
    s.wall = [tile('9p'), tile('9p'), tile('9p')];
    dk._openClaims(s, 1, tile('5p'));
    expect(s.window!.options[0]).toContain('hu');
    expect(s.window!.options[2]).toContain('hu');
    expect(def.activeSeats(s)).toEqual([0]); // 同级座次升序，先问 0

    const afterOne = def.apply(s, 0, { type: 'hu' });
    expect(afterOne.window).not.toBeNull(); // 还有一家能胡，窗口不结算
    expect(def.activeSeats(afterOne)).toEqual([2]);

    const afterBoth = def.apply(afterOne, 2, { type: 'hu' });
    expect(afterBoth.window).toBeNull();
    expect(afterBoth.players[0].won).not.toBeNull();
    expect(afterBoth.players[2].won).not.toBeNull();
  });

  it('抢杠窗口：同样只放出一家，表态后立即结算', () => {
    const pungMeld: dk.DkgMeld = {
      type: 'pung',
      kind: kind('5p'),
      tiles: new Pool().tiles('555p'),
      from: 2,
    };
    const s = craft([
      dkgPlayer('5p123s456s99s', { melds: [pungMeld] }),
      '123s456s789s5p',
      '147s258p369s1p',
      '147s258p369s1p',
    ]);
    s.wall = [tile('9p')];
    s.turn = 0;
    const five = s.players[0].hand.find((t) => mj.kindOf(t) === kind('5p'))!;
    const opened = def.apply(s, 0, { type: 'gang', tile: five.id });
    expect(opened.window?.kind).toBe('rob');
    const active = def.activeSeats(opened);
    expect(active).toHaveLength(1);
    expect(active[0]).toBe(1);
    for (const other of [2, 3]) expect(dk.legalActions(opened, other)).toBeNull();

    const after = def.apply(opened, 1, { type: 'hu' });
    expect(after.window).toBeNull();
    expect(after.players[1].won).not.toBeNull();
  });

  it('请胡窗口：两家能接也串行，一家表态后才放下一个', () => {
    const qingHand = '11s22s33s44s55s6p';
    const s = craft([qingHand, '123s456s789s6p', '123s456s789s6p']);
    s.wall = [tile('9p'), tile('9p'), tile('9p')];
    s.turn = 0;
    const sixP = s.players[0].hand.find((t) => mj.kindOf(t) === kind('6p'))!;
    s.drawnThisTurn = sixP.id;
    const opened = def.apply(s, 0, { type: 'qing', tile: sixP.id });
    expect(opened.window?.kind).toBe('qing');
    expect(opened.window!.mustHu[1]).toBe(true);
    expect(opened.window!.mustHu[2]).toBe(true);
    expect(def.activeSeats(opened)).toEqual([1]);
    expect(dk.legalActions(opened, 2)).toBeNull();

    const afterOne = def.apply(opened, 1, { type: 'hu' });
    expect(afterOne.window).not.toBeNull();
    expect(def.activeSeats(afterOne)).toEqual([2]);

    const afterBoth = def.apply(afterOne, 2, { type: 'hu' });
    expect(afterBoth.window).toBeNull();
    expect(afterBoth.players[1].won).not.toBeNull();
    expect(afterBoth.players[2].won).not.toBeNull();
  });

  it('报胡窗口：多家可报也串行，按座次一家一家来', () => {
    const s = craft(['123s456s789s1p', '123s456s789s1p', '147s258p369s']);
    dk.startRound(s);
    expect(s.phase).toBe('bao');
    expect(s.window!.required[0]).toBe(true);
    expect(s.window!.required[1]).toBe(true);
    expect(def.activeSeats(s)).toEqual([0]);
    expect(dk.legalActions(s, 1)).toBeNull();

    const afterOne = def.apply(s, 0, { type: 'bao', declare: false });
    expect(afterOne.phase).toBe('bao');
    expect(def.activeSeats(afterOne)).toEqual([1]);

    const afterBoth = def.apply(afterOne, 1, { type: 'bao', declare: false });
    expect(afterBoth.phase).toBe('play');
    expect(afterBoth.window).toBeNull();
  });

  it('牌桌：同一窗口内两家表态相隔 1000ms（串行，不是同时到点）', () => {
    vi.useFakeTimers();
    // 两家都能胡同一张：串行表态，一炮多响
    const s = craft(['222s555s888s5p', '147s258p369s', '222s555s888s5p']);
    s.wall = [tile('9p'), tile('9p'), tile('9p')];
    dk._openClaims(s, 1, tile('5p'));
    const table = new Table(def, bots(3), opts, { initialState: s });
    try {
      table.start();
      const v = table.version;
      vi.advanceTimersByTime(999);
      expect(table.version).toBe(v); // 1000ms 之前没人动
      vi.advanceTimersByTime(1);
      expect(table.version).toBe(v + 1); // 座次靠前的 2 号位先表态
      expect(table.state.window).not.toBeNull();
      expect(table.state.window!.decisions.filter((d) => d?.type === 'hu')).toHaveLength(1);

      vi.advanceTimersByTime(999);
      expect(table.state.window).not.toBeNull(); // 第二家还没到点
      expect(table.state.window!.decisions.filter((d) => d?.type === 'hu')).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(table.state.window).toBeNull(); // 第二家表态后才结算
      expect(table.state.players.filter((p) => p.won)).toHaveLength(2);
    } finally {
      table.dispose();
      vi.useRealTimers();
    }
  });

  it('牌桌：连续多步的间隔恒为 1000ms（不再随机 450~950）', () => {
    vi.useFakeTimers();
    const table = new Table(def, bots(3), opts, { initialState: setup(3, 5) });
    try {
      table.start();
      for (let i = 0; i < 6; i++) {
        const v = table.version;
        vi.advanceTimersByTime(999);
        expect(table.version).toBe(v);
        vi.advanceTimersByTime(1);
        expect(table.version).toBe(v + 1);
      }
    } finally {
      table.dispose();
      vi.useRealTimers();
    }
  });
});
