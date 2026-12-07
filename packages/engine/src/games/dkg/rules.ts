import type { StdDecomp } from '../../mahjong/analysis';
import { isStandardWin, standardDecomps } from '../../mahjong/analysis';
import { KINDS, kindRank } from '../../mahjong/tiles';
import type { MeldShape } from './types';

/**
 * 断卡钩规则纯函数（无副作用，可独立单测）。
 *
 * 和形与四川麻将不同：断卡钩是 **3 个面子 + 1 将**（11 张），所以拆牌只能走
 * `standardDecomps(counts, 3 - melds)` / `isStandardWin(counts, 3 - melds)`；
 * 公共的 `isWinningShape` / `waitingKinds` 把 4 面子写死，误用会静默返回空。
 */

/** 和牌需要的面子数 */
export const SETS = 3;

/** 断卡钩牌种范围：条 9–17、筒 18–26（万子恒为空） */
export const DKG_FIRST_KIND = 9;
export const DKG_LAST_KIND = 26;

export const totalOf = (counts: readonly number[]): number => counts.reduce((a, b) => a + b, 0);

export function setsNeeded(melds: number): number {
  return SETS - melds;
}

/** 和形：3 - melds 个面子 + 1 将 */
export function isWinShape(counts: readonly number[], melds: number): boolean {
  const need = setsNeeded(melds);
  if (need < 0) return false;
  return isStandardWin(counts, need);
}

export function decompsOf(counts: readonly number[], melds: number): StdDecomp[] {
  const need = setsNeeded(melds);
  if (need < 0) return [];
  return standardDecomps(counts, need);
}

/** 听牌：现有手牌再进一张能和的牌种（只看条、筒） */
export function dkgWaits(
  counts: readonly number[],
  melds: number,
  allowed?: (kind: number) => boolean,
): number[] {
  const out: number[] = [];
  const c = [...counts];
  for (let k = DKG_FIRST_KIND; k <= DKG_LAST_KIND; k++) {
    if (c[k] >= 4) continue;
    if (allowed && !allowed(k)) continue;
    c[k]++;
    if (isWinShape(c, melds)) out.push(k);
    c[k]--;
  }
  return out;
}

/** 请胡手牌：11 张且恰有一种牌是奇数张（5 对 + 1 单张，4 张相同算两对） */
export function isQingHand(counts: readonly number[]): boolean {
  if (totalOf(counts) !== 11) return false;
  let odd = 0;
  for (const n of counts) if (n % 2 === 1) odd++;
  return odd === 1;
}

/** 请胡可以亮出的「多余那张」：所有奇数张的牌种（请胡者自选） */
export function qingChoices(counts: readonly number[]): number[] {
  const out: number[] = [];
  for (let k = DKG_FIRST_KIND; k <= DKG_LAST_KIND; k++) if (counts[k] % 2 === 1) out.push(k);
  return out;
}

/** 5 对（10 张、每种都成对）：有请胡的叫，但不算听牌（定稿 Q12） */
export function isQingWait(counts: readonly number[], melds: number): boolean {
  return melds === 0 && totalOf(counts) === 10 && counts.every((n) => n % 2 === 0);
}

export function combinedCounts(concealed: readonly number[], melds: readonly MeldShape[]): number[] {
  const c = [...concealed];
  for (const m of melds) c[m.kind] += m.type === 'kong' ? 4 : 3;
  return c;
}

/** 钩：合并计数里每种「四张相同」算 1 钩 */
export function countGou(combined: readonly number[]): number {
  let n = 0;
  for (let k = 0; k < KINDS; k++) if (combined[k] === 4) n++;
  return n;
}

/**
 * 硬卡（几条算几番）：拆法里 456 顺子的个数。
 * 自摸时全部计入；点炮时只有胡的那张是 5、且确实构成 456 才算 1 卡。
 */
export function countKa(
  d: StdDecomp,
  winKind: number | null,
  selfDrawn: boolean,
): number {
  let chows = 0;
  for (const s of d.sets) {
    if (s.type !== 'chow') continue;
    if (kindRank(s.kind) === 4) chows++;
  }
  if (selfDrawn) return chows;
  return winKind !== null && kindRank(winKind) === 5 && chows > 0 ? 1 : 0;
}

export function isAllPung(d: StdDecomp): boolean {
  return d.sets.every((s) => s.type === 'pung');
}

const isTerminalKind = (kind: number) => kindRank(kind) === 1 || kindRank(kind) === 9;

/** 带幺：每个面子都含 1 或 9，且将牌是 1 / 9 的对子 */
export function isAllTerminal(d: StdDecomp): boolean {
  if (!isTerminalKind(d.pair)) return false;
  return d.sets.every((s) =>
    s.type === 'pung' ? isTerminalKind(s.kind) : kindRank(s.kind) === 1 || kindRank(s.kind) === 7,
  );
}

const is258Kind = (kind: number) => [2, 5, 8].includes(kindRank(kind));

/** 将对：全 2/5/8 且全刻（含副露碰杠） */
export function isAll258(d: StdDecomp, melds: readonly MeldShape[]): boolean {
  if (!isAllPung(d)) return false;
  if (melds.some((m) => !is258Kind(m.kind))) return false;
  return is258Kind(d.pair) && d.sets.every((s) => is258Kind(s.kind));
}

/** 清一色：整手牌（含副露）只有一门 */
export function isPureSuit(combined: readonly number[]): boolean {
  let suits = 0;
  for (let s = 0; s < 3; s++) {
    if (combined.slice(s * 9, s * 9 + 9).some((n) => n > 0)) suits++;
  }
  return suits === 1;
}

/** 整手牌是否含 1 / 9（断幺九的否定） */
export function hasTerminal(combined: readonly number[]): boolean {
  for (let k = 0; k < KINDS; k++) if (combined[k] > 0 && isTerminalKind(k)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 向听（本玩法本地实现：公共 `shantenStandard` 把 4 面子写死，S6 未执行）

type Partial = [mentsu: number, taatsu: number, pair: number];
const suitCache = new Map<string, Partial[]>();

/** 单门（9 种）的全部「面子数 / 搭子数 / 将」帕累托最优组合 */
function suitPartials(cs: readonly number[]): Partial[] {
  const key = cs.join('');
  const hit = suitCache.get(key);
  if (hit) return hit;
  const c = [...cs];
  const found = new Map<string, Partial>();
  const rec = (i: number, m: number, t: number, p: number) => {
    while (i < 9 && c[i] === 0) i++;
    if (i === 9) {
      found.set(`${m},${t},${p}`, [m, t, p]);
      return;
    }
    if (c[i] >= 3) {
      c[i] -= 3;
      rec(i, m + 1, t, p);
      c[i] += 3;
    }
    if (i <= 6 && c[i + 1] > 0 && c[i + 2] > 0) {
      c[i]--;
      c[i + 1]--;
      c[i + 2]--;
      rec(i, m + 1, t, p);
      c[i]++;
      c[i + 1]++;
      c[i + 2]++;
    }
    if (c[i] >= 2) {
      c[i] -= 2;
      if (p === 0) rec(i, m, t, 1);
      rec(i, m, t + 1, p);
      c[i] += 2;
    }
    if (i <= 7 && c[i + 1] > 0) {
      c[i]--;
      c[i + 1]--;
      rec(i, m, t + 1, p);
      c[i]++;
      c[i + 1]++;
    }
    if (i <= 6 && c[i + 2] > 0) {
      c[i]--;
      c[i + 2]--;
      rec(i, m, t + 1, p);
      c[i]++;
      c[i + 2]++;
    }
    c[i]--;
    rec(i, m, t, p);
    c[i]++;
  };
  rec(0, 0, 0, 0);
  const all = [...found.values()];
  const front = all.filter(
    (a) =>
      !all.some(
        (b) =>
          b !== a &&
          b[0] >= a[0] &&
          b[1] >= a[1] &&
          b[2] >= a[2] &&
          (b[0] > a[0] || b[1] > a[1] || b[2] > a[2]),
      ),
  );
  suitCache.set(key, front);
  return front;
}

/** 标准型向听（3 面子口径；-1 表示已和牌） */
export function dkgShanten(counts: readonly number[], melds: number): number {
  const parts = [0, 1, 2].map((s) => suitPartials(counts.slice(s * 9, s * 9 + 9)));
  let best = SETS * 2;
  for (const a of parts[0])
    for (const b of parts[1])
      for (const d of parts[2]) {
        const m = melds + a[0] + b[0] + d[0];
        const t = Math.min(a[1] + b[1] + d[1], Math.max(0, SETS - m));
        const p = a[2] + b[2] + d[2] > 0 ? 1 : 0;
        const s = SETS * 2 - 2 * m - t - p;
        if (s < best) best = s;
      }
  return best;
}

/** 请胡向听：还差几对才能凑成 5 对（只看对子数，够用即可） */
export function qingShanten(counts: readonly number[], melds: number): number {
  if (melds > 0) return 99;
  let pairs = 0;
  for (const n of counts) pairs += Math.floor(n / 2);
  return Math.max(0, 5 - Math.min(5, pairs));
}
