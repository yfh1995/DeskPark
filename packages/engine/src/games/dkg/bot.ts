import type { Rng } from '../../core/rng';
import type { Seat } from '../../core/types';
import { countKinds, kindOf, kindRank } from '../../mahjong/tiles';
import { dkgShanten, dkgWaits, qingChoices, qingShanten } from './rules';
import type { DkgAction, DkgView } from './types';

/**
 * 断卡钩电脑玩家：只读 `view`（与单机 / 联机一致）。
 *
 * - 报胡：起手听牌且进张够多时声明（+2 番，代价是锁手不能碰）；
 * - 请胡：5 对自摸一律声明，亮出多余那张；
 * - 碰杠：只在向听不变差时进行，杠本身有 1 分；
 * - 出牌：按 3 面子口径的向听 + 有效进张选择，兼顾 456 硬卡与幺九（带幺）。
 */

/** 打掉一张后能达到的最好向听 */
function bestAfterDiscard(counts: number[], melds: number): number {
  let best = 99;
  for (let k = 9; k <= 26; k++) {
    if (counts[k] === 0) continue;
    counts[k]--;
    const s = dkgShanten(counts, melds);
    counts[k]++;
    if (s < best) best = s;
  }
  return best;
}

export function dkgBot(view: DkgView, seat: Seat, rng: Rng): DkgAction {
  const L = view.legal;
  if (!L) return { type: 'pass' };
  if (L.ready) return { type: 'ready' };

  const me = view.players[seat];
  const melds = me.melds.length;
  const counts = countKinds(view.hand);

  if (L.bao) {
    const waits = dkgWaits(counts, melds);
    const live = waits.filter((k) => view.visible[k] < 4).length;
    return { type: 'bao', declare: live >= 2 };
  }

  if (view.window) {
    if (L.hu) return { type: 'hu' };
    if (view.window.kind !== 'claims') return { type: 'pass' };
    const kind = view.window.tile ? kindOf(view.window.tile) : null;
    if (kind === null) return { type: 'pass' };
    const now = dkgShanten(counts, melds);
    if (L.gang.length > 0) {
      const c = [...counts];
      c[kind] -= 3;
      if (dkgShanten(c, melds + 1) <= now) return { type: 'gang' };
    }
    if (L.peng) {
      const c = [...counts];
      c[kind] -= 2;
      if (bestAfterDiscard(c, melds + 1) <= now && rng.next() < 0.75) return { type: 'peng' };
    }
    return { type: 'pass' };
  }

  // 能直接胡就胡（番数 = 两条路径的番高者，与请胡声明同源），
  // 别为了请胡去开窗口让别人接胡。
  if (L.hu) return { type: 'hu' };

  // 请胡：5 对 + 1 张（只能自摸声明；标准形番更高时 `L.hu` 已经在上面走掉了）
  if (L.qing) {
    for (const k of qingChoices(counts)) {
      const t = view.hand.find((x) => kindOf(x) === k);
      if (t) return { type: 'qing', tile: t.id };
    }
  }

  if (L.gang.length > 0) {
    const now = dkgShanten(counts, melds);
    for (const g of L.gang) {
      const t = view.hand.find((x) => x.id === g.tile);
      if (!t) continue;
      const k = kindOf(t);
      const c = [...counts];
      if (g.type === 'an') {
        c[k] = 0;
        if (dkgShanten(c, melds + 1) <= now) return { type: 'gang', tile: g.tile };
      } else {
        c[k] -= 1;
        if (dkgShanten(c, melds) <= now) return { type: 'gang', tile: g.tile };
      }
    }
  }

  // 没有副露且已经摸到 4 对以上时，兼顾请胡路线：优先打孤张、保住对子
  const keepQing = melds === 0 && qingShanten(counts, melds) <= 1;

  let best: { id: number; score: number } | null = null;
  const tried = new Set<number>();
  for (const id of L.discard) {
    const t = view.hand.find((x) => x.id === id);
    if (!t) continue;
    const k = kindOf(t);
    if (tried.has(k)) continue;
    tried.add(k);
    const c = [...counts];
    c[k]--;
    const s = dkgShanten(c, melds);
    let uke = 0;
    for (let j = 9; j <= 26; j++) {
      const left = 4 - view.visible[j];
      if (left <= 0) continue;
      c[j]++;
      if (dkgShanten(c, melds) < s) uke += left;
      c[j]--;
    }
    let score = s * 1000 - uke * 10;
    const rank = kindRank(k);
    if (keepQing) {
      // 打掉孤张（打完后手上没有这张）优先，别拆对子
      if (c[k] === 0) score -= 30;
    }
    if (rank === 1 || rank === 9) score += 4; // 幺九留着做带幺
    if (rank === 4 || rank === 5 || rank === 6) score += 2; // 456 顺子值钱
    score += rng.next();
    if (!best || score < best.score) best = { id, score };
  }

  if (!best) return { type: 'pass' };
  return { type: 'discard', tile: best.id };
}
