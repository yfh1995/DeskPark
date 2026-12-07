import { describe, expect, it } from 'vitest';
import { dkg as dk, dkgGame as def, mj } from '../src';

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
      value(spec, [], { selfDrawn: false, winKind: kind('5s') }).items.find((it) => it.id === 'yingka')
        ?.fan,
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
    const s = dk.scoreWin(v, ctx, { ...def.defaultOptions, fanCap: 0 });
    const ids = s.items.map((it) => it.id);
    expect(ids).toContain('baohu');
    expect(ids).toContain('jieqing');
    expect(ids).toContain('gangshanghua');
    expect(s.fanRaw).toBe(1 + 2 + 1 + 1);
    expect(s.points).toBe(2 ** s.fanRaw);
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
