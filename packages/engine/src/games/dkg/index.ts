import { clone } from '../../core/clone';
import { Rng } from '../../core/rng';
import type { GameDefinition, Seat } from '../../core/types';
import { sortTiles } from '../../mahjong/tiles';
import { createDkgTiles } from './tiles';
import type {
  DkgAction,
  DkgLegal,
  DkgOptions,
  DkgPlayer,
  DkgRoundResult,
  DkgState,
  DkgView,
} from './types';

export * from './types';
export * from './tiles';
export * from './rules';
export * from './scoring';

/**
 * 崇州断卡钩（S1 骨架）：72 张、10/11 张起手、只打条筒、血战到底。
 *
 * 本阶段只实现「发牌 → 摸打 → 牌墙摸完结算」，和形 / 番型 / 声明类机制由后续阶段补齐。
 */

/** 每人的起手张数（庄家多 1 张） */
export const START_HAND = 10;

export function others(state: DkgState, seat: Seat): Seat[] {
  return state.players.map((_, s) => s).filter((s) => s !== seat);
}

export function nextActive(state: DkgState, from: Seat): Seat {
  const n = state.players.length;
  for (let d = 1; d <= n; d++) {
    const s = (from + d) % n;
    if (!state.players[s].won) return s;
  }
  return from;
}

function emptyPlayer(): DkgPlayer {
  return {
    hand: [],
    melds: [],
    river: [],
    won: null,
    hasDrawn: false,
    declared: false,
    passFan: null,
    afterKong: false,
    qingPending: false,
    qingTile: null,
  };
}

export function deltasOf(ledger: readonly { from: Seat; to: Seat; amount: number }[], n: number) {
  const d = new Array<number>(n).fill(0);
  for (const e of ledger) {
    d[e.from] -= e.amount;
    d[e.to] += e.amount;
  }
  return d;
}

function deal(state: DkgState): void {
  const rng = new Rng(state.rng);
  const wall = rng.shuffle(createDkgTiles());
  state.rng = rng.state;
  const n = state.players.length;
  state.players = state.players.map(() => emptyPlayer());
  for (let i = 0; i < START_HAND; i++) for (let s = 0; s < n; s++) state.players[s].hand.push(wall.shift()!);
  state.players[state.dealer].hand.push(wall.shift()!);
  state.wall = wall;
  state.turn = state.dealer;
  state.drawnThisTurn = null;
  state.dihuChance = false;
  state.window = null;
  state.lastDiscard = null;
  state.discards = 0;
  state.claimsOrKongs = 0;
  state.groups = 0;
  state.firstGroup = null;
  state.receipts = [];
  state.ledger = [];
  state.result = null;
  state.ready = new Array<boolean>(n).fill(false);
  state.events = [];
  state.eventSeq = 0;
}

function endRound(state: DkgState, reason: DkgRoundResult['reason']): void {
  state.window = null;
  const n = state.players.length;
  const deltas = deltasOf(state.ledger, n);
  for (let s = 0; s < n; s++) state.scores[s] += deltas[s];
  const wins = state.players
    .filter((p) => p.won)
    .map((p) => p.won!)
    .sort((a, b) => a.group - b.group || a.seat - b.seat);
  state.result = {
    round: state.round,
    reason,
    wins,
    ledger: [...state.ledger],
    deltas,
    ting: [],
    notReady: state.players.map((_, s) => s).filter((s) => !state.players[s].won),
    hands: state.players.map((p) => sortTiles(p.hand)),
    nextDealer: state.dealer,
  };
  state.history.push({ round: state.round, deltas, wins: wins.map((w) => ({ seat: w.seat, fan: w.score.fanRaw })) });
  state.ready = new Array<boolean>(n).fill(false);
  const roundsDone = state.options.rounds > 0 && state.round >= state.options.rounds;
  state.phase = roundsDone ? 'matchOver' : 'roundOver';
}

function draw(state: DkgState, seat: Seat): void {
  if (state.wall.length === 0) {
    endRound(state, 'wall');
    return;
  }
  const p = state.players[seat];
  p.hand.push(state.wall.shift()!);
  p.hasDrawn = true;
  state.turn = seat;
  state.drawnThisTurn = p.hand[p.hand.length - 1].id;
  state.window = null;
}

/** S1 的合法动作：只能打牌（和形 / 碰杠 / 胡在 S3 补齐） */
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
  if (state.phase === 'roundOver') {
    if (state.ready[seat]) return null;
    L.ready = true;
    return L;
  }
  if (state.phase !== 'play') return null;
  const p = state.players[seat];
  if (p.won || state.turn !== seat || state.window) return null;
  L.discard = p.hand.map((t) => t.id);
  return L;
}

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
    botDelayMs: [450, 950],
    rules: [
      '崇州断卡钩：只用条、筒两门，每种 4 张共 72 张，不能吃，可以碰、杠、胡；3 人局同样 72 张。',
      '和牌形是 3 个面子 + 1 将，共 11 张；杠算一个面子。胡分 = 2 的番数次方，底分恒为 1。',
      '基础牌型可叠加：平胡 0、大对子 1、清一色 2、请胡 2、带幺 3、将对 4。',
      '加番项同样可叠加：断幺九 1、报胡 2、天胡 4、地胡 2、地报 2、硬卡（几条算几番）、钩（每四张同牌 1 番）、抢杠 1、杠上花 1、杠上炮 1、海底花 / 海底炮 1、接请 1、自摸 1（可选）。',
      '封顶番数开局设置：3 / 4 / 5 / 6 / 不限；杠分恒为 1，杠上炮时杠分转给胡牌者（呼叫转移）。',
      '报胡：起手听牌可声明，+2 番；报胡后不能碰，但可以杠，且只能打出摸上来的那张牌。',
      '请胡：5 对 + 1 张只能自摸声明请胡，亮出的多余那张由请胡者自选；有人能接胡就必须胡（0 番也接），接胡者加 1 番「接请」。',
      '血战到底：胡牌者离桌，直到只剩一人未胡或牌墙摸完；流局时未听牌者向听牌者按最小番赔付，5 对不算听牌。',
      '没有「最后四张必胡」的规则。',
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
    return state;
  },

  activeSeats(state) {
    if (state.phase === 'matchOver') return [];
    if (state.phase === 'roundOver') return state.players.map((_, s) => s).filter((s) => !state.ready[s]);
    if (state.window) return state.window.required.map((r, s) => (r ? s : -1)).filter((s) => s >= 0);
    return [state.turn];
  },

  validate(state, seat, action) {
    const L = legalActions(state, seat);
    if (!L) return '现在不是你的操作时机';
    if (action.type === 'ready') return L.ready ? null : '本盘尚未结束';
    if (action.type === 'discard') {
      return L.discard.includes(action.tile) ? null : '不能打这张牌';
    }
    return '未知操作';
  },

  apply(prev, seat, action) {
    const state = clone(prev);
    if (action.type === 'ready') {
      state.ready[seat] = true;
      if (state.ready.every(Boolean)) {
        state.round++;
        deal(state);
      }
      return state;
    }
    if (action.type === 'discard') {
      const p = state.players[seat];
      const tile = p.hand.find((t) => t.id === action.tile)!;
      p.hand = p.hand.filter((t) => t.id !== tile.id);
      p.river.push(tile);
      state.lastDiscard = { seat, id: tile.id };
      state.discards++;
      state.drawnThisTurn = null;
      draw(state, nextActive(state, seat));
      return state;
    }
    return state;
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
      turn: state.phase === 'play' ? state.turn : null,
      players: state.players.map((p, s) => ({
        handCount: p.hand.length,
        melds: p.melds,
        river: p.river,
        won: p.won,
        declared: p.declared,
        qingTile: p.qingTile,
        passFan: s === seat ? p.passFan : null,
        hand: over || p.won ? sortTiles(p.hand) : null,
      })),
      hand: me ? sortTiles(me.hand) : [],
      drawn: seat !== null && state.turn === seat && !w ? state.drawnThisTurn : null,
      legal: seat !== null ? legalActions(state, seat) : null,
      window: w && seat !== null && w.required[seat] ? { kind: w.kind, source: w.source, tile: w.tile } : null,
      lastDiscard: state.lastDiscard,
      visible: [],
      scores: state.scores,
      roundDeltas: deltasOf(state.ledger, state.players.length),
      events: state.events,
      log: [],
      result: state.result,
      ready: state.ready,
      history: state.history,
    };
  },

  isOver: (state) => state.phase === 'matchOver',

  bot(view, seat, rng) {
    const L = view.legal;
    if (!L) return { type: 'pass' };
    if (L.ready) return { type: 'ready' };
    const pool = L.discard;
    if (pool.length === 0) return { type: 'pass' };
    return { type: 'discard', tile: pool[rng.int(pool.length)] };
  },
};
