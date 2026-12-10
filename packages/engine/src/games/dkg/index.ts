import { clone } from '../../core/clone';
import { Rng } from '../../core/rng';
import type { GameDefinition } from '../../core/types';
import { countKinds, kindOf, sortTiles, tileOf } from '../../mahjong/tiles';
import {
  closeBaoWindow,
  deal,
  deltasOf,
  draw,
  emptyPlayer,
  openClaims,
  openQing,
  openRob,
  passDominated,
  payKong,
  pushEvent,
  resolveWindow,
  currentClaimant,
  selfDrawWin,
  startRound,
  visibleCounts,
  windowDone,
} from './flow';
import { dkgBot } from './bot';
import { legalActions } from './legal';
import { logLines } from './log';
import { qingChoices } from './rules';
import type { DkgAction, DkgLegal, DkgOptions, DkgState, DkgView } from './types';

export * from './types';
export * from './tiles';
export * from './rules';
export * from './scoring';
export * from './legal';
export { dkgBot } from './bot';
export { describeResult, logLines, describeWin, eventText, CLAUSE_NAME } from './log';
/** 供测试直接驱动流程的入口（与四川麻将的 `_settle` 同风格） */
export {
  deal as _deal,
  draw as _draw,
  endRound as _endRound,
  finishIfLast as _finishIfLast,
  nextActive,
  openClaims as _openClaims,
  openQing as _openQing,
  openRob as _openRob,
  others,
  passDominated,
  payKong as _payKong,
  currentClaimant as _currentClaimant,
  resolveWindow as _resolveWindow,
  ronWins as _ronWins,
  selfDrawWin as _selfDrawWin,
  settle as _settle,
  tingMinFan,
  visibleCounts,
  deltasOf,
  windowDone,
  waitingIn,
  emptyPlayer,
  meldShapes,
  winValue,
  allowedHu,
  startRound,
  canDeclare,
  openClaims,
  resolveWindow,
} from './flow';

/**
 * 崇州断卡钩：只打条、筒 72 张，11 张和形（3 面子 + 1 将），血战到底。
 *
 * - 基础牌型与加番项都可叠加；封顶由开局选项决定，底分恒为 1（分 = 2^番）。
 * - 报胡：起手听牌声明，+2 番；不能碰、可以杠、只能打摸上来的那张。
 * - 请胡：5 对 + 1 张自摸声明，亮出多余那张（自选）；有人能接必须接（+1 番「接请」）。
 * - 杠分恒为 1；杠上炮触发呼叫转移（杠分转给胡牌者）。
 * - 没有「最后四张必胡」；流局查叫按最小番赔付，5 对不算听牌。
 */

export const dkg: GameDefinition<DkgState, DkgAction, DkgView, DkgOptions> = {
  meta: {
    id: 'dkg',
    category: 'mahjong',
    name: '崇州断卡钩',
    nameEn: 'Duanka Gou',
    tagline: '只打条筒七十二张，卡、钩、幺九都能翻番',
    minPlayers: 3,
    maxPlayers: 4,
    defaultPlayers: 4,
    // #37：机器人每个动作固定 1s（lo === hi 时引擎取 delay = lo，见 core/table.ts:256）
    botDelayMs: [1000, 1000],
    rules: [
      '崇州断卡钩：只用条、筒两门，每种 4 张共 72 张，不能吃，可以碰、杠、胡；3 人局同样 72 张。',
      '和牌形是 3 个面子 + 1 将，共 11 张；杠算一个面子。胡分 = 2 的番数次方，底分恒为 1。',
      '基础牌型可叠加：平胡 0、大对子 1、清一色 2、请胡 2、带幺 3、将对 4。',
      '加番项同样可叠加：断幺九 1、报胡 2、天胡 4、地胡 2、地报 2、硬卡（几条算几番）、钩（每四张同牌 1 番）、抢杠 1、杠上花 1、杠上炮 1、海底花 / 海底炮 1、接请 1、自摸 1（可选）。',
      '封顶番数开局设置：3 / 4 / 5 / 6 / 不限；杠分恒为 1，杠上炮时杠分转给胡牌者（呼叫转移）。',
      '报胡：起手听牌可声明，+2 番；报胡后不能碰，但可以杠，且只能打出摸上来的那张牌。',
      '请胡：5 对 + 1 张可自摸声明请胡，亮出的多余那张由请胡者自选；有人能接胡就必须胡（0 番也接），接胡者加 1 番「接请」。能标准成和的手牌照常可以胡、点炮、抢杠，请胡只是额外多出的一条路（不能标准成和的手牌才只能请胡、不能点炮）。',
      '血战到底：胡牌者离桌，直到只剩一人未胡或牌墙摸完；流局时未听牌者向听牌者按最小番赔付，5 对不算听牌。',
      '只支持条、筒的 3 人或 4 人局；没有「最后四张必胡」的规则。',
    ],
  },

  defaultOptions: { rounds: 8, fanCap: 4, zimoFan: false, sunshine: true },

  optionFields: [
    {
      key: 'fanCap',
      label: '封顶',
      hint: '胡分 = 2^番数（封顶后），底分恒为 1',
      type: 'select',
      choices: [
        { value: 3, label: '3 番' },
        { value: 4, label: '4 番' },
        { value: 5, label: '5 番' },
        { value: 6, label: '6 番' },
        { value: 0, label: '不限番' },
      ],
    },
    {
      key: 'rounds',
      label: '盘数',
      type: 'select',
      choices: [
        { value: 4, label: '4 盘' },
        { value: 8, label: '8 盘' },
        { value: 16, label: '16 盘' },
        { value: 0, label: '不限' },
      ],
    },
    { key: 'zimoFan', label: '自摸加番', type: 'toggle' },
    {
      key: 'sunshine',
      label: '晒太阳',
      hint: '未胡、无叫且至少有一杠者，赔其他未胡者各 3 番',
      type: 'toggle',
    },
  ],

  setup({ players, options, seed }) {
    const rng = new Rng(seed);
    const n = players.length;
    const state: DkgState = {
      options: { ...dkg.defaultOptions, ...options },
      rng: rng.state,
      round: 1,
      phase: 'play',
      dealer: rng.int(n),
      wall: [],
      players: players.map(() => emptyPlayer()),
      turn: 0,
      drawnThisTurn: null,
      dihuChance: false,
      window: null,
      lastDiscard: null,
      discards: 0,
      claimsOrKongs: 0,
      groups: 0,
      firstGroup: null,
      receipts: [],
      ledger: [],
      scores: players.map(() => 0),
      ready: players.map(() => false),
      result: null,
      history: [],
      events: [],
      eventSeq: 0,
    };
    deal(state);
    startRound(state);
    return state;
  },

  activeSeats(state) {
    if (state.phase === 'matchOver') return [];
    if (state.phase === 'roundOver') {
      return state.players.map((_, s) => s).filter((s) => !state.ready[s]);
    }
    if (state.window) {
      // #37 碰杠胡窗口串行：同一时刻只放出一家表态（胡 > 杠 > 碰，同级按座次），
      // 它表态后 `decisions` 落值，`waitingIn` 自然放出下一家，于是牌桌一次只排
      // 一个 timer（core/table.ts 对每个 active 座位各排一个），天然 1s 一步。
      const seat = currentClaimant(state);
      return seat === null ? [] : [seat];
    }
    if (state.phase === 'play') return [state.turn];
    return [];
  },

  validate(state, seat, action) {
    const L: DkgLegal | null = legalActions(state, seat);
    if (!L) return '现在不是你的操作时机';
    switch (action.type) {
      case 'ready':
        return L.ready ? null : '本盘尚未结束';
      case 'bao':
        return L.bao ? null : '现在不能报胡';
      case 'qing': {
        if (!L.qing) return '现在不能请胡';
        const p = state.players[seat];
        const tile = p.hand.find((t) => t.id === action.tile);
        if (!tile) return '请选择自己的手牌';
        if (!qingChoices(countKinds(p.hand)).includes(kindOf(tile))) {
          return '亮出的牌必须能让其余手牌成 5 对';
        }
        return null;
      }
      case 'discard':
        return L.discard.includes(action.tile) ? null : '不能打这张牌';
      case 'hu':
        return L.hu ? null : '还不能胡';
      case 'peng':
        return L.peng ? null : '不能碰';
      case 'gang': {
        if (state.window) return L.gang.length > 0 ? null : '不能杠';
        const p = state.players[seat];
        const t = p.hand.find((x) => x.id === action.tile);
        if (!t) return '请选择要杠的牌';
        return L.gang.some((g) => kindOf(tileOf(g.tile)) === kindOf(t)) ? null : '不能杠';
      }
      case 'pass':
        return L.pass ? null : '现在不能过';
      default:
        return '未知操作';
    }
  },

  apply(prev, seat, action) {
    const state = clone(prev);
    const p = state.players[seat];
    switch (action.type) {
      case 'ready': {
        state.ready[seat] = true;
        if (state.ready.every(Boolean)) {
          state.dealer = state.result!.nextDealer;
          state.round++;
          deal(state);
          startRound(state);
        }
        return state;
      }
      case 'bao': {
        const w = state.window!;
        w.decisions[seat] = action;
        if (action.declare) {
          p.declared = true;
          pushEvent(state, { type: 'bao', seat, declare: true });
        } else {
          pushEvent(state, { type: 'bao', seat, declare: false });
        }
        if (windowDone(w)) closeBaoWindow(state);
        return state;
      }
      case 'qing': {
        const tile = p.hand.find((t) => t.id === action.tile)!;
        openQing(state, seat, tile);
        return state;
      }
      case 'discard': {
        const tile = p.hand.find((t) => t.id === action.tile)!;
        p.hand = p.hand.filter((t) => t.id !== tile.id);
        p.river.push(tile);
        state.lastDiscard = { seat, id: tile.id };
        state.discards++;
        state.drawnThisTurn = null;
        state.dihuChance = false;
        p.qingTile = null;
        pushEvent(state, { type: 'discard', seat, kind: kindOf(tile) });
        openClaims(state, seat, tile);
        return state;
      }
      case 'hu': {
        if (state.window) {
          state.window.decisions[seat] = action;
          passDominated(state);
          if (windowDone(state.window)) resolveWindow(state);
          return state;
        }
        selfDrawWin(state, seat);
        return state;
      }
      case 'gang': {
        if (state.window) {
          state.window.decisions[seat] = action;
          passDominated(state);
          if (windowDone(state.window)) resolveWindow(state);
          return state;
        }
        const target = p.hand.find((t) => t.id === action.tile)!;
        const kind = kindOf(target);
        const pung = p.melds.find((m) => m.type === 'pung' && m.kind === kind);
        if (pung) {
          const timely = state.drawnThisTurn === target.id;
          p.hand = p.hand.filter((t) => t.id !== target.id);
          state.drawnThisTurn = null;
          openRob(state, seat, target, timely);
          return state;
        }
        const four = p.hand.filter((t) => kindOf(t) === kind);
        p.hand = p.hand.filter((t) => kindOf(t) !== kind);
        p.melds.push({ type: 'kong', kongType: 'an', kind, tiles: four, from: null });
        state.drawnThisTurn = null;
        payKong(state, seat, 'an', null, kind);
        draw(state, seat, true);
        return state;
      }
      case 'peng':
      case 'pass': {
        const w = state.window!;
        w.decisions[seat] = action;
        passDominated(state);
        if (windowDone(w)) resolveWindow(state);
        return state;
      }
      default:
        return state;
    }
  },

  view(state, seat) {
    const over = state.phase === 'roundOver' || state.phase === 'matchOver';
    const w = state.window;
    const me = seat !== null ? state.players[seat] : null;
    return {
      seat,
      phase: state.phase,
      round: state.round,
      options: state.options,
      dealer: state.dealer,
      wallCount: state.wall.length,
      turn: state.phase === 'play' && !w ? state.turn : null,
      players: state.players.map((p, s) => ({
        handCount: p.hand.length,
        melds: p.melds,
        river: p.river,
        won: p.won,
        declared: p.declared,
        qingTile: p.qingTile,
        passFan: s === seat ? p.passFan : null,
        // 只有本盘 / 本场结束后才公开整手牌；血战中途已胡者只公开胡的那一张（winTile）
        hand: over ? sortTiles(p.hand) : null,
        winTile: p.won?.tile ?? null,
      })),
      hand: me ? sortTiles(me.hand) : [],
      drawn: seat !== null && state.turn === seat && !w ? state.drawnThisTurn : null,
      legal: seat !== null ? legalActions(state, seat) : null,
      window:
        w && seat !== null && w.required[seat]
          ? { kind: w.kind, source: w.source, tile: w.tile }
          : null,
      lastDiscard: state.lastDiscard,
      visible: visibleCounts(state, seat),
      scores: state.scores,
      roundDeltas: deltasOf(state.ledger, state.players.length),
      events: state.events,
      log: logLines(state.events),
      result: state.result,
      ready: state.ready,
      history: state.history,
    };
  },

  /**
   * 准备阶段的人工门：结算后「准备下一盘」必须由真人自己点，不允超时代准备。
   * 只在本盘已结束（roundOver）时生效；托管 / 掉线 / 电脑座位由牌桌照常自动准备。
   * matchOver 不返回任何人——结算弹窗走「再来一场」，不经过准备门。
   */
  humanGateSeats(state) {
    if (state.phase !== 'roundOver') return [];
    return state.players.map((_, s) => s).filter((s) => !state.ready[s]);
  },

  isOver: (state) => state.phase === 'matchOver',

  bot: dkgBot,
};
