import type { Seat } from '../../core/types';
import { countKinds, kindOf } from '../../mahjong/tiles';
import { currentClaimant, waitingIn, winValue } from './flow';
import { isQingHand } from './rules';
import type { DkgLegal, DkgState } from './types';

/**
 * 唯一的合法性口径：`legalActions` 给出某个座位此刻允许的动作，
 * `validate` 只按这份结果判断，避免两处规则漂移。
 */
export function legalActions(state: DkgState, seat: Seat): DkgLegal | null {
  const L: DkgLegal = {
    discard: [],
    hu: false,
    qing: false,
    gang: [],
    peng: false,
    pass: false,
    bao: false,
    ready: false,
  };
  if (state.phase === 'matchOver') return null;
  if (state.phase === 'roundOver') {
    if (state.ready[seat]) return null;
    L.ready = true;
    return L;
  }

  const w = state.window;
  if (w) {
    if (!waitingIn(w, seat)) return null;
    // 窗口串行（#37）：还没轮到这一家时不提供任何按钮，否则玩家会看到一个
    // 点下去被 `act` 判为「还没轮到你」的按钮；优先级与 activeSeats 同源。
    if (currentClaimant(state) !== seat) return null;
    const opts = w.options[seat] ?? [];
    L.bao = opts.includes('bao');
    L.hu = opts.includes('hu');
    L.peng = opts.includes('peng');
    // 报胡窗口只有「报 / 不报」两种表态：不报走 `{ type: 'bao', declare: false }`。
    // 放行 pass 会走进弃牌窗口的结算路径（source 为 null）而崩溃。
    L.pass = w.kind !== 'bao' && opts.includes('pass');
    if (opts.includes('gang') && w.tile) L.gang = [{ tile: w.tile.id, type: 'zhi' }];
    return L;
  }

  if (state.phase !== 'play') return null;
  const p = state.players[seat];
  if (p.won || state.turn !== seat) return null;

  const counts = countKinds(p.hand);
  const drawn = state.drawnThisTurn;

  // 请胡：5 对 + 1 张（仅自摸；庄家起手的第 11 张等价于已摸牌）
  const qing = p.melds.length === 0 && isQingHand(counts);
  L.qing = qing;

  // 自摸胡：不看是否请胡形——「5 对 + 1 张」与标准形可以同时成立（如带幺 3 番
  // 的交叉手牌），此时 `evaluateHand` 中选标准形，自摸胡必须可用。真正只能请胡的
  // 手牌由 `skeleton: 'qing'` 挡下（`evaluateHand` 已把请胡番更高的手牌归到请胡）。
  const firstTurn = drawn === null && state.discards === 0 && state.claimsOrKongs === 0;
  if (drawn !== null || firstTurn) {
    const v = winValue(state, p, null, { selfDrawn: true, winKind: null });
    // 0 番自摸合法；请胡独占的手牌只能走请胡
    L.hu = !!v && v.skeleton === 'standard';
  }

  // 出牌：报胡后只能打摸上来的那张（定稿 Q5）
  L.discard = p.declared && drawn !== null ? [drawn] : p.hand.map((t) => t.id);

  // 杠：暗杠（4 张）、补杠（碰 3 + 手 1）；报胡允许杠（Q5）
  if (state.wall.length > 0) {
    for (let k = 9; k <= 26; k++) {
      if (counts[k] === 4) {
        const t = p.hand.find((x) => kindOf(x) === k);
        if (t) L.gang.push({ tile: t.id, type: 'an' });
      }
    }
    for (const m of p.melds) {
      if (m.type !== 'pung') continue;
      const t = p.hand.find((x) => kindOf(x) === m.kind);
      if (t) L.gang.push({ tile: t.id, type: 'ba' });
    }
  }
  return L;
}
