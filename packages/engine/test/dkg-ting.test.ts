import { describe, expect, it } from 'vitest';
import { dkg as dk, dkgGame as def, mj, Rng } from '../src';

/**
 * 查叫（听牌判定）穷举对拍与回归。
 *
 * 口径（测试里逐条写死，实现不得偏离）：
 * 1. 听牌 = 暗手再进一张就能凑成「3 面子 + 1 将」（副露按 3 - 副露数 折算）；
 * 2. 死叫（某牌种全场可见 4 张，含自己暗手、自己副露/牌河）**仍算听牌**，按牌形判听、
 *    不赔（用户 12-10 拍板 A）；活听数只用于机器人出牌决策（`bot.ts`），与查叫无关；
 * 3. 5 对（无副露 10 张、每种都成对）不算听牌，即使它能靠标准 3 面子 + 将 成和（Q12）。
 *
 * 朴素参考实现（对拍基准）：不看番、不看 `skeleton`，只做「试加一张 + `isStandardWin`」，
 * 再按上面第 3 条口径单独剔除。**不以 `evaluateHand` 的 skeleton 作为听牌依据**——
 * 一手 11 张恰好「5 对 + 1 单」的和牌与标准形可以同时成立（#50 起 `evaluateHand`
 * 对两条路径都算番取高者，`skeleton` 只是「中选哪条路径」的标记）；旧实现无条件走
 * 请胡分支（`skeleton: 'qing'`），要求 `skeleton === 'standard'` 就把它整门丢掉（#49 的错判根因）。
 *
 * 枚举方式：全部 11 张标准和牌都能拆成「3 个面子 + 1 将」，而面子只有 18 种刻子 +
 * 14 种顺子共 32 种，因此「面子 ×3 + 将」的全部组合就是全部和牌（本文件逐手用
 * `isStandardWin` 复核）。把每手和牌的任意一张抽掉，就得到「(10 张暗手, 听这张)」的
 * 全枚举——这正好覆盖所有「应该判听」的手牌，而不用把 796 万手无听手牌挨个跑一遍
 * （无听手牌的 `dkgWaits` 为空，实现必然返回 null，见 `flow.ts` 的 `dkgWaits` 循环）。
 */

const FIRST = 9;
const LAST = 26;
const KINDS = 27;

/** 按 kind 造牌：同 kind 的 id 依次递增，最多 4 张 */
const tileOfKind = (kind: number, copy: number): mj.Tile =>
  mj.tileOf(Math.floor(kind / 9) * 36 + (kind % 9) * 4 + copy);

function tilesOf(c: readonly number[]): mj.Tile[] {
  const out: mj.Tile[] = [];
  for (let k = FIRST; k <= LAST; k++) for (let n = 0; n < c[k]; n++) out.push(tileOfKind(k, n));
  return out;
}

/** '123s 99s 123p 89p' 这样的牌谱 → 计数（条 9..17、筒 18..26） */
function countsOf(spec: string): number[] {
  const c = new Array<number>(KINDS).fill(0);
  for (const m of spec.matchAll(/(\d+)([sp])/g)) {
    const suit = m[2] === 's' ? 1 : 2;
    for (const ch of m[1]) c[suit * 9 + Number(ch) - 1] += 1;
  }
  return c;
}

function meldOf(type: 'pung' | 'kong', kind: number): dk.DkgMeld {
  const n = type === 'kong' ? 4 : 3;
  return {
    type,
    kongType: type === 'kong' ? 'an' : undefined,
    kind,
    tiles: Array.from({ length: n }, (_, i) => tileOfKind(kind, i)),
    from: null,
  };
}

interface CaseOpts {
  melds?: dk.DkgMeld[];
  river?: mj.Tile[];
  drawn?: number | null;
  turn?: number;
  players?: number;
}

/** 只造出 tingMinFan 需要的那部分状态，其余字段用中性值 */
function stateWith(hand: mj.Tile[], opts: CaseOpts = {}): dk.DkgState {
  const n = opts.players ?? 3;
  return {
    options: def.defaultOptions,
    rng: 1,
    round: 1,
    phase: 'roundOver',
    dealer: 0,
    wall: [],
    players: Array.from({ length: n }, (_, s) => ({
      ...dk.emptyPlayer(),
      hand: s === 0 ? hand : [],
      melds: s === 0 ? (opts.melds ?? []) : [],
      river: s === 0 ? (opts.river ?? []) : [],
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

const fmt = (c: readonly number[]): string =>
  ['s', 'p']
    .map((suit, s) =>
      Array.from({ length: 9 })
        .map((_, r) => `${r + 1}${suit}`.repeat(c[FIRST + s * 9 + r]))
        .join(''),
    )
    .filter(Boolean)
    .join(' ');

/** 条 ↔ 筒 互换（查叫规则对两门完全对称） */
const swapSuits = (c: readonly number[]): number[] => {
  const out = new Array<number>(KINDS).fill(0);
  for (let k = FIRST; k <= LAST; k++) out[k] = c[k < 18 ? k + 9 : k - 9];
  return out;
};

/** 计数 → 数字键（每种 0..4，5 进制 18 位，5^18 < 2^53） */
const POW5 = Array.from({ length: 18 }, (_, i) => 5 ** i);
const numKey = (c: readonly number[]): number => {
  let k = 0;
  for (let i = 0; i < 18; i++) k += c[FIRST + i] * POW5[i];
  return k;
};

/** 18 种刻子 + 14 种顺子 */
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

/** 全部「setsNeeded 个面子 + 1 将」的暗手计数（用 isStandardWin 复核） */
function winningCounts(setsNeeded: number): number[][] {
  const out: number[][] = [];
  for (const combo of setCombos(setsNeeded)) {
    const base = new Array<number>(KINDS).fill(0);
    for (const i of combo) for (const k of SET_TYPES[i]) base[k]++;
    if (Math.max(...base) > 4) continue;
    for (let p = FIRST; p <= LAST; p++) {
      base[p] += 2;
      if (base[p] <= 4 && mj.isStandardWin(base, setsNeeded)) out.push([...base]);
      base[p] -= 2;
    }
  }
  return out;
}

interface Tally {
  cases: number;
  mismatches: string[];
}

interface CheckOpts {
  /** 无副露时按「条 ↔ 筒」对称只跑一半手牌，另一半由对称性覆盖 */
  symmetry?: boolean;
  /** 是否逐门核对「最小番」（副露场景只看听牌门，省时间） */
  fanCheck?: boolean;
}

/**
 * 对拍一个「暗手 + 副露」空间：waits 由和牌反推得到（覆盖全部应听手牌）。
 *
 * 参考实现只按**牌形**判听（#51：死叫也算听牌，用户 12-10 拍板 A），因此这里不按
 * 「副露 + 手牌 ≤ 4 张」剔除——某门场上已经绝张、甚至副露吃掉 4 张后只剩「形上」能等，
 * 都算听。可见张数只服务机器人出牌决策（`bot.ts`）与界面展示。
 */
function crossCheck(wins: number[][], melds: dk.DkgMeld[], opts: CheckOpts = {}): Tally {
  const hands = new Map<number, { counts: number[]; waits: Set<number> }>();
  for (const win of wins) {
    for (let k = FIRST; k <= LAST; k++) {
      if (win[k] === 0) continue;
      const h = [...win];
      h[k]--;
      const key = numKey(h);
      let rec = hands.get(key);
      if (!rec) {
        rec = { counts: h, waits: new Set<number>() };
        hands.set(key, rec);
      }
      rec.waits.add(k);
    }
  }

  const shapes = melds.map((m) => ({ type: m.type, kind: m.kind }));
  const state = stateWith([], { melds });
  const tally: Tally = { cases: 0, mismatches: [] };
  const fail = (msg: string) => {
    if (tally.mismatches.length < 20) tally.mismatches.push(msg);
  };

  for (const { counts, waits } of hands.values()) {
    if (opts.symmetry && numKey(counts) > numKey(swapSuits(counts))) continue;
    tally.cases++;
    state.players[0].hand = tilesOf(counts);
    const got = dk.tingMinFan(state, 0);
    if (melds.length === 0 && dk.isQingWait(counts, 0)) {
      // 口径 3：5 对不算听牌，即使存在标准成和的听牌
      if (got !== null) fail(`${fmt(counts)} 5 对口径应判未听，实际 ${got.kind}`);
      continue;
    }
    if (got === null) {
      fail(`${fmt(counts)} 应判听（${[...waits].join('/')}），实际未听`);
      continue;
    }
    if (!waits.has(got.kind)) {
      fail(`${fmt(counts)} 返回的听牌 ${got.kind} 不在 ${[...waits].join('/')} 中`);
      continue;
    }
    if (opts.fanCheck === false) continue;
    const fans = [...waits].map((k) => {
      const c = [...counts];
      c[k]++;
      return dk.evaluateHand(c, shapes, { selfDrawn: false, winKind: k })?.fan ?? Infinity;
    });
    const minFan = Math.min(...fans);
    if (got.fan !== minFan) fail(`${fmt(counts)} 最小番应为 ${minFan}，实际 ${got.fan}`);
  }
  return tally;
}

const ZERO_MELD_WINS = winningCounts(3);

describe('dkg 查叫：0 副露穷举对拍', () => {
  it('全部 10 张听牌手牌都判听，且取最小番', () => {
    const t = crossCheck(ZERO_MELD_WINS, [], { symmetry: true });
    // 全枚举规模守卫：漏枚举会让下面的断言变成空转
    expect(t.cases).toBeGreaterThan(150000);
    expect(t.mismatches).toEqual([]);
  }, 240_000);

  it('条 ↔ 筒 对称性成立（对称采样的前提）', () => {
    // 抽样校验：手牌与「条筒互换」的手牌判听结果必须互为镜像
    let seed = 20251210;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const state = stateWith([]);
    for (let n = 0; n < 200; n++) {
      const c = new Array<number>(KINDS).fill(0);
      let left = 10;
      while (left > 0) {
        const k = FIRST + Math.floor(rnd() * 18);
        if (c[k] >= 4) continue;
        c[k]++;
        left--;
      }
      state.players[0].hand = tilesOf(c);
      const a = dk.tingMinFan(state, 0);
      state.players[0].hand = tilesOf(swapSuits(c));
      const b = dk.tingMinFan(state, 0);
      expect(a === null).toBe(b === null);
      if (a && b) expect(b.kind).toBe(a.kind < 18 ? a.kind + 9 : a.kind - 9);
    }
  });
});

describe('dkg 查叫：副露（碰/杠）对拍', () => {
  // 副露只通过「副露数量」参与判定（张数折算）；可见张数不再参与查叫（#51），
  // 因此碰/杠的区别只剩暗手张数不同，两种都跑。
  const MELD_KINDS = [9, 13, 17, 18, 22, 26];

  for (const kind of MELD_KINDS) {
    for (const type of ['pung', 'kong'] as const) {
      it(`1 副露（${type} ${kind}）全部 7 张暗手判听正确`, () => {
        const melds = [meldOf(type, kind)];
        const t = crossCheck(winningCounts(2), melds, { fanCheck: false });
        expect(t.cases).toBeGreaterThan(10000);
        expect(t.mismatches).toEqual([]);
      }, 120_000);
    }
  }

  it('2 副露（4 张暗手）对拍', () => {
    const melds = [meldOf('pung', 9), meldOf('kong', 26)];
    const t = crossCheck(winningCounts(1), melds, { fanCheck: false });
    expect(t.cases).toBeGreaterThan(100);
    expect(t.mismatches).toEqual([]);
  }, 120_000);

  it('3 副露（单张等将）对拍', () => {
    const melds = [meldOf('pung', 9), meldOf('pung', 13), meldOf('kong', 26)];
    const t = crossCheck(winningCounts(0), melds, { fanCheck: false });
    expect(t.cases).toBeGreaterThan(10);
    expect(t.mismatches).toEqual([]);
  }, 120_000);
});

describe('dkg 查叫：用户报的错判场景（带幺听 7 筒）', () => {
  // 111s 99s 7p 88p 99p：进 7p 成 111s + 99s + 789p + 789p（带幺 3 番）
  // 但这手 11 张同时是「5 对 + 1 单」（11s/99s/77p/88p/99p + 单 1s），
  // 旧实现走请胡分支 → skeleton: 'qing' → 整门听牌被丢掉 → 判未听。
  it('听 7 筒判听（kind = 7 筒）', () => {
    const state = stateWith(tilesOf(countsOf('111s 99s 7p 88p 99p')));
    const t = dk.tingMinFan(state, 0);
    expect(t).not.toBeNull();
    expect(mj.kindSuit(t!.kind)).toBe('tong');
    expect(t!.kind % 9).toBe(6); // 7 筒
    // 这手 11 张确实同时命中两个口径：标准 3 面子 + 将 和牌、以及 5 对 + 1 单（请胡）
    const c = countsOf('111s 99s 7p 88p 99p');
    c[24] += 1;
    expect(mj.isStandardWin(c, 3)).toBe(true);
    expect(dk.isQingHand(c)).toBe(true);
  });

  it('settle 把该座位算作听牌，不再按未听赔付', () => {
    const s = stateWith(tilesOf(countsOf('111s 99s 7p 88p 99p')), { players: 3 });
    s.players[1].hand = tilesOf(countsOf('1s 4s 7s 2p 5p 8p 1p 4p 7p 9s'));
    s.players[2].hand = tilesOf(countsOf('1s 1s 3s 5s 7s 2p 4p 6p 8p 9p'));
    const { ting, notReady } = dk._settle(s);
    expect(ting.map((t) => t.seat)).toContain(0);
    expect(notReady).not.toContain(0);
    const tax = s.ledger.filter((e) => e.clause === 'tax.chajiao');
    expect(tax.some((e) => e.to === 0)).toBe(true); // 有人赔给 0 号位
    expect(tax.every((e) => e.from !== 0)).toBe(true); // 0 号位不再是赔钱方
    expect(notReady).toEqual([1, 2]);
  });

  // #51（用户 12-10 拍板 A）：死叫不改变查叫结论——只要牌形是听的就算听，不赔。
  // 这手牌就是用户实报的 `123s 99s 123p 89p`，唯一听门 7 筒全场 4 张全现。
  function deadWaitState(): dk.DkgState {
    const s = stateWith(tilesOf(countsOf('123s 99s 123p 89p')), {
      river: [tileOfKind(24, 3)], // 自己牌河 1 张 7 筒
    });
    s.players[1].melds = [meldOf('pung', 24)]; // 对手碰 7 筒 3 张
    return s;
  }

  it('死叫也算听牌：7 筒 4 张全现仍判听，fan 按牌形算 3', () => {
    const s = deadWaitState();
    expect(dk.visibleCounts(s, 0)[24]).toBe(4); // 确认真的是死叫
    const t = dk.tingMinFan(s, 0);
    expect(t).not.toBeNull();
    expect(t!.kind).toBe(24);
    expect(t!.fan).toBe(3);
    expect(t!.items.map((i) => i.id)).toContain('daiyao');
  });

  it('settle 把死叫听牌列入 ting，不再按未听赔付', () => {
    const s = deadWaitState();
    s.players[1].hand = tilesOf(countsOf('1s 4s 9s 2p 5p 8p 1p 4p 9p 3s'));
    s.players[2].hand = tilesOf(countsOf('1s 1s 3p 5p 8p 2p 4p 6p 1p 9p'));
    const { ting, notReady } = dk._settle(s);
    expect(ting.map((t) => t.seat)).toContain(0);
    expect(notReady).not.toContain(0);
    const tax = s.ledger.filter((e) => e.clause === 'tax.chajiao');
    expect(tax.every((e) => e.from !== 0)).toBe(true); // 0 号位不再是赔钱方
  });
});

describe('dkg 查叫：口径断言', () => {
  it('5 对（10 张）不算听牌，即使能标准成和（Q12）', () => {
    // 123s 123s 77s 55p 是 5 对；进 7s 成 123s 123s 777s 55p（标准 3 面子 + 将）
    const c = new Array<number>(KINDS).fill(0);
    for (const k of [9, 10, 11, 9, 10, 11, 15, 15, 22, 22]) c[k]++;
    expect(dk.isQingWait(c, 0)).toBe(true);
    const win = [...c];
    win[15]++;
    expect(mj.isStandardWin(win, 3)).toBe(true);
    expect(dk.tingMinFan(stateWith(tilesOf(c)), 0)).toBeNull();
  });

  it('死叫也算听牌：可见 3 张、4 张都判听（12-10 拍板 A）', () => {
    // 123s 456s 789s + 7 筒：单等 7 筒 成将
    const c = new Array<number>(KINDS).fill(0);
    for (const k of [9, 10, 11, 12, 13, 14, 15, 16, 17, 24]) c[k]++;

    // 牌河 2 张 7 筒 => 可见 3 张：算听
    const few = [tileOfKind(24, 1), tileOfKind(24, 2)];
    const ok = dk.tingMinFan(stateWith(tilesOf(c), { river: few }), 0);
    expect(ok).not.toBeNull();
    expect(ok!.kind).toBe(24);

    // 牌河 3 张 7 筒 => 可见 4 张（含自己手上那张），死叫：按牌形仍判听
    const all = [tileOfKind(24, 1), tileOfKind(24, 2), tileOfKind(24, 3)];
    const dead = dk.tingMinFan(stateWith(tilesOf(c), { river: all }), 0);
    expect(dead).not.toBeNull();
    expect(dead!.kind).toBe(24);
  });

  it('暗杠的 4 张仍计入可见张数，但查叫按牌形判听（不再看死叫）', () => {
    // 杠 1s 4 张 + 456s 789s 1p：等 1p 成将，正常判听
    const melds = [meldOf('kong', 9)];
    const c = new Array<number>(KINDS).fill(0);
    for (const k of [12, 13, 14, 15, 16, 17, 18]) c[k]++;
    const st = stateWith(tilesOf(c), { melds });
    // 暗杠 4 张照旧算「可见」（活听数 / 界面用），只是查叫不再据此剔除
    expect(dk.visibleCounts(st, 0)[9]).toBe(4);
    const t = dk.tingMinFan(st, 0);
    expect(t).not.toBeNull();
    expect(t!.kind).toBe(18);
  });

  it('副露后手牌张数按 3 - 副露数 折算', () => {
    // 1 副露（碰 1s）→ 暗手 7 张：456s 789s 1p，等 1p 成将
    const melds = [meldOf('pung', 9)];
    const c = new Array<number>(KINDS).fill(0);
    for (const k of [12, 13, 14, 15, 16, 17, 18]) c[k]++;
    const t = dk.tingMinFan(stateWith(tilesOf(c), { melds }), 0);
    expect(t).not.toBeNull();
    expect(t!.kind).toBe(18);
  });

  it('多出的那张按「摸进的牌 id」丢弃，不依赖是否正好轮到本座位', () => {
    // 正常流程里流局时不会有人手里多一张；这里模拟状态异常（drawnThisTurn 不是
    // 本座位的回合、且摸进的牌不在末位），旧实现会 slice(0, 10) 丢掉别的牌。
    const base = new Array<number>(KINDS).fill(0);
    for (const k of [9, 10, 11, 12, 13, 14, 25, 26, 18, 18]) base[k]++; // 123s 456s 89p 11p
    const tiles = tilesOf(base);
    const drawn = tileOfKind(17, 0); // 摸进 9 条
    const merged = [...tiles, drawn].sort((a, b) => a.id - b.id); // 排序后摸进的牌不在末位
    const st = stateWith(merged, { drawn: drawn.id, turn: 2 });
    const t = dk.tingMinFan(st, 0);
    expect(t).not.toBeNull();
    expect(t!.kind).toBe(24); // 丢回 9 条后仍单听 7 筒
  });
});

// #51 的边界：查叫不再看死叫，但**机器人出牌决策**仍按活听数（`bot.ts` 的
// `view.visible[k] < 4`）——机器人不该追已经绝张的听门。两件事必须分开验证。
describe('dkg 机器人报胡：活听数仍排除死叫（与查叫口径分离）', () => {
  // 123s 456p 99p 78s：听 6 条 / 9 条 两门（死一门时活听数 = 2 → 1）
  function baoState(): dk.DkgState {
    const s = stateWith(tilesOf(countsOf('123s 456p 99p 78s')));
    s.phase = 'bao';
    s.window = {
      kind: 'bao',
      required: [true, false, false],
      decisions: [null, { type: 'pass' }, { type: 'pass' }],
      options: [['bao', 'pass'], ['pass'], ['pass']],
      mustHu: [false, false, false],
      source: null,
      tile: null,
      afterKong: false,
      timely: false,
    };
    return s;
  }

  it('两门都活时声明报胡', () => {
    const s = baoState();
    expect(def.bot(def.view(s, 0), 0, new Rng(1))).toEqual({ type: 'bao', declare: true });
  });

  it('一门死叫（9 条 4 张全现）时活听只剩 1 门，不声明报胡', () => {
    const s = baoState();
    s.players[1].river = [0, 1, 2, 3].map((i) => tileOfKind(17, i));
    expect(dk.visibleCounts(s, 0)[17]).toBe(4); // 9 条确实是死叫
    // 查叫这边仍然判听（牌形成立），机器人这边只剩 1 门活听 → 不报
    expect(dk.tingMinFan(s, 0)).not.toBeNull();
    expect(def.bot(def.view(s, 0), 0, new Rng(1))).toEqual({ type: 'bao', declare: false });
  });
});
