import { describe, expect, it } from 'vitest';
import { dkg } from '../src';

/**
 * 断卡钩和形判定的独立 oracle 对拍。
 *
 * 这里的拆牌是**本文件自己写的**递归（先取最小非零牌种，再试刻子 / 顺子），
 * 完全不引用 `standardDecomps` / `isStandardWin` / `decompsOf`——
 * 生产线实现就是被测对象，oracle 必须独立才能用来对拍（用户反馈「明明无法胡却被判胡」）。
 *
 * 口径：`isWinShape(counts, melds)` 里的 counts 是**暗手**，需要 `3 - melds` 个面子 + 1 将；
 * 顺子不跨门（条 9–17、筒 18–26），万子恒为空。
 */

const KINDS = 27;
const TIAO = 9;
const TONG = 18;

const totalOf = (c: readonly number[]): number => {
  let n = 0;
  for (const x of c) n += x;
  return n;
};

/** 把 c 全拆成 need 个面子（刻子或顺子），顺子不跨门 */
function canFormSets(c: number[], need: number): boolean {
  if (need === 0) return c.every((x) => x === 0);
  let i = 0;
  while (i < KINDS && c[i] === 0) i++;
  if (i === KINDS) return false;
  if (c[i] >= 3) {
    c[i] -= 3;
    const ok = canFormSets(c, need - 1);
    c[i] += 3;
    if (ok) return true;
  }
  // 顺子只能在同一门内：门内位次 <= 7 时 i+2 还在同一门
  if (i % 9 <= 6 && c[i + 1] > 0 && c[i + 2] > 0) {
    c[i]--;
    c[i + 1]--;
    c[i + 2]--;
    const ok = canFormSets(c, need - 1);
    c[i]++;
    c[i + 1]++;
    c[i + 2]++;
    if (ok) return true;
  }
  return false;
}

/** oracle：3 - melds 个面子 + 1 将 */
function oracleWin(counts: readonly number[], melds: number): boolean {
  const need = 3 - melds;
  if (need < 0) return false;
  if (totalOf(counts) !== need * 3 + 2) return false;
  const c = [...counts];
  for (let k = 0; k < KINDS; k++) {
    if (c[k] < 2) continue;
    c[k] -= 2;
    const ok = canFormSets(c, need);
    c[k] += 2;
    if (ok) return true;
  }
  return false;
}

/** 5 对 + 1 张（请胡手牌）：`evaluateHand` 会走请胡分支，和形对拍要排除 */
function qingLike(counts: readonly number[]): boolean {
  if (totalOf(counts) !== 11) return false;
  let odd = 0;
  for (const n of counts) if (n % 2 === 1) odd++;
  return odd === 1;
}

const emptyCounts = (): number[] => new Array<number>(KINDS).fill(0);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 在给定牌种集合上随机凑出恰好 total 张（每种 <= 4 张） */
function randomCounts(rand: () => number, kinds: number[], total: number): number[] {
  const c = emptyCounts();
  let left = total;
  let guard = 0;
  while (left > 0 && guard < 10000) {
    guard++;
    const k = kinds[Math.floor(rand() * kinds.length)];
    if (c[k] >= 4) continue;
    c[k]++;
    left--;
  }
  return c;
}

const ALL_KINDS = Array.from({ length: 18 }, (_, i) => TIAO + i);
const TIAO_RUN = [9, 10, 11, 12]; // 1s..4s
const EDGE_RUN = [16, 17, 18, 19]; // 8s、9s、1p、2p：专门压门边界

/** 随机拼一个成和暗手（`3 - melds` 个面子 + 1 将）；撞上 4 张上限就返回 null */
function builtWin(rand: () => number, melds: number): number[] | null {
  const need = 3 - melds;
  const c = emptyCounts();
  for (let s = 0; s < need; s++) {
    if (rand() < 0.5) {
      const k = ALL_KINDS[Math.floor(rand() * ALL_KINDS.length)];
      if (c[k] + 3 > 4) return null;
      c[k] += 3;
    } else {
      const base = (rand() < 0.5 ? TIAO : TONG) + Math.floor(rand() * 7); // 门内 1..7 起
      if (c[base] >= 4 || c[base + 1] >= 4 || c[base + 2] >= 4) return null;
      c[base]++;
      c[base + 1]++;
      c[base + 2]++;
    }
  }
  const pairKind = ALL_KINDS[Math.floor(rand() * ALL_KINDS.length)];
  if (c[pairKind] > 2) return null;
  c[pairKind] += 2;
  return c;
}

/** 穷举：在 4 个牌种上各 0..4 张、合计 total 的所有组合 */
function enumerateCounts(kinds: number[], total: number): number[][] {
  const out: number[][] = [];
  const c = emptyCounts();
  const rec = (i: number, left: number) => {
    if (i === kinds.length) {
      if (left === 0) out.push([...c]);
      return;
    }
    for (let n = 0; n <= Math.min(4, left); n++) {
      c[kinds[i]] = n;
      rec(i + 1, left - n);
    }
    c[kinds[i]] = 0;
  };
  rec(0, total);
  return out;
}

function compareAll(cases: number[][], melds: number): { checked: number; wins: number } {
  let wins = 0;
  for (const counts of cases) {
    const want = oracleWin(counts, melds);
    const got = dkg.isWinShape(counts, melds);
    if (want !== got) {
      throw new Error(
        `和形判定漂移：counts=${JSON.stringify(counts)} melds=${melds} oracle=${want} engine=${got}`,
      );
    }
    if (want) wins++;
  }
  return { checked: cases.length, wins };
}

describe('dkg 和形对拍（独立 oracle，不引用 standardDecomps）', () => {
  it('穷举 1s–4s：3 面子 + 1 将（11 张）', () => {
    const r = compareAll(enumerateCounts(TIAO_RUN, 11), 0);
    expect(r.checked).toBeGreaterThan(50);
    expect(r.wins).toBeGreaterThan(0);
  });

  it('穷举 8s/9s/1p/2p：顺子不跨门（9s1p2p 不算面子）', () => {
    const cases = enumerateCounts(EDGE_RUN, 11);
    const r = compareAll(cases, 0);
    expect(r.checked).toBeGreaterThan(0);
    // 该组合若跨门成立，说明门边界被破坏
    const cross = emptyCounts();
    cross[17] = 1;
    cross[18] = 1;
    cross[19] = 1;
    expect(oracleWin(cross, 2)).toBe(false);
    expect(dkg.isWinShape(cross, 2)).toBe(false);
  });

  it('穷举副露口径：1 / 2 / 3 个副露（8 / 5 / 2 张暗手）', () => {
    const r8 = compareAll(enumerateCounts(TIAO_RUN, 8), 1);
    const r5 = compareAll(enumerateCounts(TIAO_RUN, 5), 2);
    const r2 = compareAll(enumerateCounts(TIAO_RUN, 2), 3);
    expect(r8.checked).toBeGreaterThan(0);
    expect(r5.checked).toBeGreaterThan(0);
    expect(r2.checked).toBeGreaterThan(0);
    // 3 个副露时暗手只剩将：只有对子算和形
    expect(r2.wins).toBe(4); // 1s..4s 各一对
  });

  it('随机对拍：18 个牌种 × 0..3 副露，各 2500 手', () => {
    const rand = mulberry32(20260708);
    let checked = 0;
    let wins = 0;
    for (const melds of [0, 1, 2, 3]) {
      const total = (3 - melds) * 3 + 2;
      const cases: number[][] = [];
      for (let i = 0; i < 2500; i++) cases.push(randomCounts(rand, ALL_KINDS, total));
      const r = compareAll(cases, melds);
      checked += r.checked;
      wins += r.wins;
    }
    expect(checked).toBe(10000);
    expect(wins).toBeGreaterThan(0);
  });

  it('随机对拍：张数不符的手牌一律不算和（含 10 张、12 张）', () => {
    const rand = mulberry32(7);
    let checked = 0;
    for (let i = 0; i < 2000; i++) {
      const total = 6 + Math.floor(rand() * 8); // 6..13 张，故意包含 10 / 12
      const counts = randomCounts(rand, ALL_KINDS, total);
      const want = oracleWin(counts, 0);
      expect(dkg.isWinShape(counts, 0)).toBe(want);
      checked++;
    }
    expect(checked).toBe(2000);
  });

  it('构造正面用例：随机拼出的成和手牌必须判和', () => {
    const rand = mulberry32(99);
    let built = 0;
    for (const melds of [0, 1, 2, 3]) {
      for (let n = 0; n < 600; n++) {
        const c = builtWin(rand, melds);
        if (!c) continue;
        expect(oracleWin(c, melds)).toBe(true);
        expect(dkg.isWinShape(c, melds)).toBe(true);
        if (melds === 0 && !qingLike(c)) {
          const v = dkg.evaluateHand(c, [], { selfDrawn: true, winKind: null });
          expect(v === null ? null : v.skeleton).toBe('standard');
        }
        built++;
      }
    }
    expect(built).toBeGreaterThan(400);
  });

  it('标准和型 / 将 / 副露口径的定点用例', () => {
    const counts = (spec: [number, number][]): number[] => {
      const c = emptyCounts();
      for (const [k, n] of spec) c[k] += n;
      return c;
    };
    // 123s 456s 789s + 11p
    const standard = counts([
      [9, 1],
      [10, 1],
      [11, 1],
      [12, 1],
      [13, 1],
      [14, 1],
      [15, 1],
      [16, 1],
      [17, 1],
      [18, 2],
    ]);
    expect(oracleWin(standard, 0)).toBe(true);
    expect(dkg.isWinShape(standard, 0)).toBe(true);
    // 将不对：123s 456s 789s + 1p 2p
    const badPair = [...standard];
    badPair[18] = 1;
    badPair[19] = 1;
    expect(oracleWin(badPair, 0)).toBe(false);
    expect(dkg.isWinShape(badPair, 0)).toBe(false);
    // 副露 1 个：123s 456s + 99p
    const oneMeld = counts([
      [9, 1],
      [10, 1],
      [11, 1],
      [12, 1],
      [13, 1],
      [14, 1],
      [26, 2],
    ]);
    expect(oracleWin(oneMeld, 1)).toBe(true);
    expect(dkg.isWinShape(oneMeld, 1)).toBe(true);
    expect(dkg.isWinShape(oneMeld, 0)).toBe(false);
    // 副露 2 个：123s + 99p（剩 1 个面子）
    const twoMelds = counts([
      [9, 1],
      [10, 1],
      [11, 1],
      [26, 2],
    ]);
    expect(oracleWin(twoMelds, 2)).toBe(true);
    expect(dkg.isWinShape(twoMelds, 2)).toBe(true);
    // 副露 3 个：只剩将
    const threeMelds = counts([[18, 2]]);
    expect(oracleWin(threeMelds, 3)).toBe(true);
    expect(dkg.isWinShape(threeMelds, 3)).toBe(true);
    // 副露数超过 3 个：永远不和
    expect(oracleWin(threeMelds, 4)).toBe(false);
    expect(dkg.isWinShape(threeMelds, 4)).toBe(false);
  });

  it('evaluateHand 与 oracle 在非请胡手牌上口径一致（含 0 番自摸）', () => {
    const rand = mulberry32(4242);
    let standards = 0;
    // A. 随机 11 张：绝大多数不成和，重点是「不能假胡」
    for (let i = 0; i < 4000; i++) {
      const counts = randomCounts(rand, ALL_KINDS, 11);
      const win = oracleWin(counts, 0);
      expect(dkg.isWinShape(counts, 0)).toBe(win);
      const v = dkg.evaluateHand(counts, [], { selfDrawn: true, winKind: null });
      if (win && !qingLike(counts)) {
        expect(v === null ? null : v.skeleton).toBe('standard');
        standards++;
      } else if (!v) {
        // 既不成标准形、也不是 5 对 + 1 单：没有和牌值
        expect(win).toBe(false);
        expect(qingLike(counts)).toBe(false);
      } else if (v.skeleton === 'standard') {
        // 交叉手牌（既能标准成和、又是 5 对 + 1 单）：取番高者，同番取标准形（#50）
        expect(win).toBe(true);
        expect(qingLike(counts)).toBe(true);
        standards++;
      } else {
        // 中选请胡：只可能是「5 对 + 1 单」，且请胡番高于标准形番
        expect(qingLike(counts)).toBe(true);
      }
    }
    // B. 构造的成和手牌：必须判为标准型
    for (let i = 0; i < 400; i++) {
      const c = builtWin(rand, 0);
      if (!c || qingLike(c)) continue;
      expect(dkg.evaluateHand(c, [], { selfDrawn: true, winKind: null })!.skeleton).toBe(
        'standard',
      );
      standards++;
    }
    expect(standards).toBeGreaterThan(100);

    // C. 0 番自摸：123s 234s 678s 55p（平胡、无断幺九、无硬卡）
    const zero = emptyCounts();
    for (const k of [9, 10, 11, 10, 11, 12, 14, 15, 16]) zero[k]++;
    zero[22] += 2; // 5p
    expect(oracleWin(zero, 0)).toBe(true);
    expect(dkg.isWinShape(zero, 0)).toBe(true);
    expect(qingLike(zero)).toBe(false);
    const v = dkg.evaluateHand(zero, [], { selfDrawn: true, winKind: null })!;
    expect(v.skeleton).toBe('standard');
    expect(v.fan).toBe(0);
    expect(dkg.canRon(v)).toBe(false); // 0 番不能点炮
    const score = dkg.scoreWin(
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
      { rounds: 8, fanCap: 4, zimoFan: false, sunshine: true },
      3,
    );
    expect(score.points).toBe(1); // 2^0
    expect(score.payers).toBe(3);
  });
});
