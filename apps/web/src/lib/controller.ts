import type { AnyGame, TableSeat } from '@park/engine';
import { Table, getGame } from '@park/engine';
import { AVATARS } from '@park/protocol';
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { aiEvents, aiSpeech } from './ai/events';
import { aiReady } from './ai/settings';
import { aiCapable, aiTurn } from './ai/turn';
import { online, useOnline } from './online';
import { storage } from './platform';
import { navigate } from './router';
import { lastRoom, profile } from './store';

export interface PlayerInfo {
  name: string;
  avatar?: string;
  isBot: boolean;
  isMe: boolean;
  connected: boolean;
  auto: boolean;
  /** 正在思考（等待 AI 决策） */
  thinking?: boolean;
  /** AI 人机最近说的话 */
  speech?: string;
  /** 单机电脑玩家：AI 接管开关 */
  ai?: { on: boolean; toggle: () => void };
}

/**
 * 牌桌控制器：屏蔽"单机 / 联机"的差异。
 * 各玩法的界面只依赖这个接口，因此同一套界面可以同时用于两种模式。
 */
export interface GameController<V = any, A = any> {
  mode: 'local' | 'online';
  def: AnyGame;
  view: V | null;
  seat: number | null;
  players: PlayerInfo[];
  version: number;
  /** 各座位行动截止时间（本地时钟） */
  deadlines: Record<number, number>;
  /** 单次行动时限（毫秒），用作倒计时环分母；缺失时组件回退 30s */
  turnTimeout?: number;
  over: boolean;
  last: { seat: number; type: string } | null;
  /** 执行动作；单机模式会同步返回错误信息 */
  act(action: A): string | null;
  auto: boolean;
  setAuto(on: boolean): void;
  canRestart: boolean;
  restart(): void;
  /** 离开房间 / 对局：联机对局中会释放座位（真实离开） */
  leave(): void;
  /**
   * 联机对局中「托管离开」：座位进入托管并保留归属，人回到首页。
   * 单机模式等同于返回首页。
   */
  parkLeave(): void;
}

/** 为电脑玩家挑选互不重复的形象，名字取自形象 */
function pickBots(n: number, exclude: string | undefined): TableSeat[] {
  const pool = AVATARS.filter((a) => a.id !== exclude);
  const order = pool.map((a) => ({ a, r: Math.random() })).sort((x, y) => x.r - y.r);
  return Array.from({ length: n }, (_, i) => {
    const a = order[i % order.length].a;
    return { name: a.botName, isBot: true, avatar: a.id };
  });
}
const SAVE_KEY = 'park.local';

interface SavedLocal {
  gameId: string;
  seats: TableSeat[];
  options: Record<string, unknown>;
  state: unknown;
  version: number;
}

function makeTable(
  def: AnyGame,
  players: number,
  options: Record<string, unknown>,
  restore?: SavedLocal,
  aiSeats?: boolean[],
) {
  const me = profile.get();
  const seats: TableSeat[] = restore?.seats ?? [
    { name: me.name, isBot: false, avatar: me.avatar },
    ...pickBots(players - 1, me.avatar),
  ];
  seats[0].name = me.name;
  seats[0].avatar = me.avatar;
  seats[0].auto = false;
  aiSeats?.forEach((on, i) => {
    if (on && seats[i]?.isBot) seats[i].ai = true;
  });
  const table: Table = new Table(def, seats, restore?.options ?? options, {
    humanTimeoutMs: null,
    initialState: restore?.state,
    onError: (e) => console.warn('[table]', e),
    delegate: (seat) => aiTurn(table, seat),
  });
  return table;
}

export function loadSavedLocal(gameId: string): SavedLocal | null {
  const saved = storage.get<SavedLocal | null>(SAVE_KEY, null);
  if (!saved || saved.gameId !== gameId) return null;
  const def = getGame(gameId);
  if (!def || def.isOver(saved.state)) return null;
  return saved;
}

export function clearSavedLocal(): void {
  storage.remove(SAVE_KEY);
}

/** 单机：在浏览器内运行牌桌，其余座位由电脑扮演。 */
export function useLocalController(
  gameId: string,
  players: number,
  options: Record<string, unknown>,
  resume: boolean,
): GameController | null {
  const def = getGame(gameId);
  const [table, setTable] = useState<Table | null>(() => {
    if (!def) return null;
    const saved = resume ? loadSavedLocal(gameId) : null;
    return makeTable(def, players, options, saved ?? undefined);
  });
  const [tick, bump] = useReducer((x: number) => x + 1, 0);
  const speech = useSyncExternalStore(aiSpeech.subscribe, aiSpeech.get, aiSpeech.get);
  useEffect(() => () => aiSpeech.clear(), []);

  useEffect(() => {
    if (!table) return;
    const save = () =>
      storage.set(SAVE_KEY, {
        gameId,
        seats: table.seats,
        options: table.options,
        state: table.state,
        version: table.version,
      } satisfies SavedLocal);
    const unsub = table.subscribe(() => {
      if (table.isOver()) clearSavedLocal();
      else save();
      bump();
    });
    save();
    table.start();
    return () => {
      unsub();
      table.stop();
    };
  }, [table, gameId]);

  const tableRef = useRef(table);
  tableRef.current = table;

  return useMemo<GameController | null>(() => {
    if (!table || !def) return null;
    const me = table.seats[0];
    const last = table.lastAction;
    return {
      mode: 'local',
      def,
      view: table.view(0),
      seat: 0,
      players: table.seats.map((s, i) => ({
        name: s.name,
        avatar: s.avatar,
        isBot: s.isBot,
        isMe: i === 0,
        connected: true,
        auto: !!s.auto,
        thinking: table.thinking.includes(i),
        speech: speech[i]?.text,
        ai: aiCapable(table, i)
          ? {
              on: !!s.ai,
              toggle: () => {
                if (!s.ai && !aiReady()) {
                  aiEvents.emit({ type: 'needConfig' });
                  return;
                }
                table.setSeat(i, { ai: !s.ai });
              },
            }
          : undefined,
      })),
      version: table.version,
      deadlines: {},
      over: table.isOver(),
      last: last
        ? { seat: last.seat, type: String((last.action as { type?: string }).type ?? '') }
        : null,
      act: (action) => table.act(0, action),
      auto: !!me.auto,
      setAuto: (on) => table.setAuto(0, on),
      canRestart: true,
      restart: () => {
        clearSavedLocal();
        setTable(
          makeTable(
            def,
            table.seats.length,
            table.options as Record<string, unknown>,
            undefined,
            table.seats.map((x) => !!x.ai),
          ),
        );
      },
      leave: () => navigate('/'),
      parkLeave: () => navigate('/'),
    };
    // table.version 变化时重新生成快照
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [table, def, table?.version, table?.seats[0]?.auto, tick, speech]);
}

/** 联机：状态来自服务器推送。 */
export function useOnlineController(): GameController | null {
  const s = useOnline();
  const room = s.room;
  const game = s.game;
  const def = room ? getGame(room.gameId) : undefined;

  return useMemo<GameController | null>(() => {
    if (!room || !def || !game || game.matchNo !== room.matchNo) return null;
    const seat = game.seat;
    const deadlines: Record<number, number> = {};
    for (const [k, v] of Object.entries(game.deadlines)) deadlines[Number(k)] = v - s.clockOffset;
    const mySeat = seat !== null ? room.seats[seat] : null;
    return {
      mode: 'online',
      def,
      view: game.view,
      seat,
      players: room.seats.map((p) => ({
        name: p.name ?? '空位',
        avatar: p.avatar,
        isBot: p.kind === 'bot',
        isMe: !!p.playerId && p.playerId === s.playerId,
        connected: p.kind === 'bot' ? true : p.connected !== false,
        auto: !!p.auto,
      })),
      version: game.version,
      deadlines,
      turnTimeout: game.turnTimeoutMs,
      over: game.over,
      last: game.last,
      act: (action) => {
        online.send({ t: 'act', action });
        return null;
      },
      auto: !!mySeat?.auto,
      setAuto: (on) => online.send({ t: 'auto', on }),
      canRestart: !!s.you?.isHost,
      restart: () => online.send({ t: 'start' }),
      leave: () => {
        lastRoom.set({ value: null });
        online.send({ t: 'leave' });
        navigate('/');
      },
      parkLeave: () => {
        // 观战者没有座位，托管无从谈起：退化为真离开（否则服务端丢弃请求，旧卡片会被推回来）
        if (seat === null) {
          lastRoom.set({ value: null });
          online.send({ t: 'leave' });
          online.clearRoom();
          navigate('/');
          return;
        }
        // 只发托管，不发 leave：座位保留归属，结算仍记在玩家账号上
        online.send({ t: 'auto', on: true, park: true });
        // 本地立刻清房态：首页只留「最近房间」卡片，避免旧的「你在房间」卡（带真实 leave）出现
        online.clearRoom();
        navigate('/');
      },
    };
  }, [room, def, game, s.clockOffset, s.playerId, s.you]);
}
