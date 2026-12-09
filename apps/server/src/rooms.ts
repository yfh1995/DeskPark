import type { AnyGame, TableSeat } from '@park/engine';
import { Table, getGame, normalizeOptions } from '@park/engine';
import type {
  ChatMessage,
  ClientMessage,
  RoomSnapshot,
  SeatInfo,
  ServerMessage,
} from '@park/protocol';
import {
  AVATARS,
  CHAT_HISTORY,
  cleanChatText,
  PROTOCOL_VERSION,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  isAvatarId,
  normalizeRoomCode,
} from '@park/protocol';
import { randomBytes } from 'node:crypto';

/** 一个连接到服务器的玩家（以 token 识别，断线重连后身份不变）。 */
export interface Client {
  id: string;
  token: string;
  name: string;
  avatar?: string;
  send: ((msg: ServerMessage) => void) | null;
  roomCode: string | null;
  lastSeen: number;
  /** 最近的发言时间，用于限流 */
  chatTimes?: number[];
}

/**
 * 通过鉴权的连接携带的账号身份（由 apps/server/src/auth 提供）。
 * 有身份时 hello 忽略客户端传来的 token/name/avatar，改用 acct:<accountId>。
 */
export interface PlayerIdentity {
  accountId: string;
  displayName: string;
  avatar?: string;
}

/** 账号身份的 token 前缀；旧的浏览器随机 token 不会以此开头，不会串号。 */
const ACCOUNT_TOKEN_PREFIX = 'acct:';

interface SeatState extends SeatInfo {
  /** 断线时间，用于等待阶段清理座位 */
  disconnectedAt?: number;
  /**
   * 对局中「托管离开」：座位保留归属（playerId 不变），人已退回首页。
   * 与手动托管不同：手动托管的人仍算在线，离开的人不算，房间可被全员托管回收。
   */
  parked?: boolean;
}

export interface ServerConfig {
  turnTimeoutMs: number;
  /** 等待中的房间里，断线多久后释放座位 */
  seatGraceMs: number;
  /** 房间里没有在线真人多久后删除 */
  roomIdleMs: number;
  log?: (...args: unknown[]) => void;
}

export const DEFAULT_CONFIG: ServerConfig = {
  turnTimeoutMs: 30_000,
  seatGraceMs: 120_000,
  roomIdleMs: 15 * 60_000,
};

function humanSeat(c: Client): SeatState {
  return { kind: 'human', playerId: c.id, name: c.name, avatar: c.avatar, connected: true };
}

/** 电脑座位：挑一个房间里还没人用的形象，名字取自形象 */
function botSeat(seats: SeatInfo[]): SeatState {
  const used = new Set(seats.map((x) => x.avatar));
  const free = AVATARS.filter((a) => !used.has(a.id));
  const pool = free.length ? free : AVATARS;
  const a = pool[Math.floor(Math.random() * pool.length)];
  return { kind: 'bot', name: a.botName, avatar: a.id };
}

function randomId(bytes = 9): string {
  return randomBytes(bytes).toString('base64url');
}

function cleanName(name: unknown): string {
  const s = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  return [...s].slice(0, 12).join('') || '玩家';
}

class Room {
  seats: SeatState[];
  spectators = new Set<string>();
  table: Table | null = null;
  status: RoomSnapshot['status'] = 'waiting';
  matchNo = 0;
  lastActive = Date.now();
  chat: ChatMessage[] = [];
  private chatSeq = 0;
  private unsubscribe: (() => void) | null = null;

  constructor(
    readonly hub: Hub,
    readonly code: string,
    public def: AnyGame,
    public options: Record<string, unknown>,
    seatCount: number,
    public hostId: string,
  ) {
    this.seats = Array.from({ length: seatCount }, () => ({ kind: 'empty' }) as SeatState);
  }

  seatOf(clientId: string): number | null {
    const i = this.seats.findIndex((s) => s.kind === 'human' && s.playerId === clientId);
    return i >= 0 ? i : null;
  }

  memberIds(): string[] {
    const ids = this.seats.filter((s) => s.kind === 'human').map((s) => s.playerId!);
    return [...new Set([...ids, ...this.spectators])];
  }

  snapshot(): RoomSnapshot {
    return {
      code: this.code,
      gameId: this.def.meta.id,
      options: this.options,
      hostId: this.hostId,
      status: this.status,
      seats: this.seats.map(({ kind, name, avatar, playerId, connected, auto }) => ({
        kind,
        name,
        avatar,
        playerId,
        connected,
        auto,
      })),
      spectators: this.spectators.size,
      matchNo: this.matchNo,
    };
  }

  postChat(msg: Omit<ChatMessage, 'id' | 'at'>): void {
    const message: ChatMessage = { ...msg, id: ++this.chatSeq, at: Date.now() };
    this.chat.push(message);
    if (this.chat.length > CHAT_HISTORY) this.chat.shift();
    for (const id of this.memberIds()) {
      this.hub.clientById(id)?.send?.({ t: 'chat', code: this.code, message });
    }
  }

  system(text: string): void {
    this.postChat({ kind: 'system', text });
  }

  sendChatHistory(clientId: string): void {
    this.hub
      .clientById(clientId)
      ?.send?.({ t: 'chatHistory', code: this.code, messages: this.chat });
  }

  broadcastRoom(): void {
    const room = this.snapshot();
    const online = this.onlineHumanIds();
    for (const id of this.memberIds()) {
      const c = this.hub.clientById(id);
      if (!c?.send) continue;
      const seat = this.seatOf(id);
      // 托管离开的人已经回到首页：不再向他推房间快照，
      // 否则首页会继续渲染旧的「你在房间 XXXX 中」卡片（那张卡上的「离开」是真实 leave）
      if (seat !== null && this.seats[seat].parked) continue;
      // 「最后一位在线玩家」＝唯一的在线人类，且其他人类座位都已主动托管；
      // 若别人只是掉线未托管，离开后房间还要走 roomIdleMs 宽限，不能这样承诺。
      const othersAuto = this.seats.every(
        (s) => s.kind !== 'human' || s.playerId === id || s.auto === true,
      );
      c.send({
        t: 'room',
        room,
        you: {
          seat,
          isHost: id === this.hostId,
          lastOnline: seat !== null && online.length === 1 && online[0] === id && othersAuto,
        },
      });
    }
  }

  sendGame(clientId: string): void {
    const t = this.table;
    const c = this.hub.clientById(clientId);
    if (!t || !c?.send) return;
    const seat = this.seatOf(clientId);
    c.send({
      t: 'game',
      matchNo: this.matchNo,
      version: t.version,
      seat,
      view: t.view(seat),
      deadlines: { ...t.deadlines },
      turnTimeoutMs: this.hub.config.turnTimeoutMs,
      serverTime: Date.now(),
      over: t.isOver(),
      last: t.lastAction
        ? {
            seat: t.lastAction.seat,
            type: String((t.lastAction.action as { type?: unknown })?.type ?? ''),
          }
        : null,
    });
  }

  broadcastGame(): void {
    for (const id of this.memberIds()) this.sendGame(id);
  }

  /**
   * 在线人类：连接仍然打开，且不是「托管离开」的座位。
   * 托管离开的人虽然 WebSocket 可能还连着，但已退回首页，不算在线——
   * 否则空房永远不会被回收，别人也永远不是「最后一位在线玩家」。
   */
  onlineHumanIds(): string[] {
    return this.memberIds().filter((id) => {
      if (!this.hub.clientById(id)?.send) return false;
      const seat = this.seatOf(id);
      return seat === null || !this.seats[seat].parked;
    });
  }

  hasOnlineHumans(): boolean {
    return this.onlineHumanIds().length > 0;
  }

  start(): string | null {
    const humans = this.seats.filter((s) => s.kind === 'human').length;
    if (humans === 0) return '至少需要一名玩家';
    this.seats.forEach((st, idx) => {
      if (st.kind === 'empty') this.seats[idx] = botSeat(this.seats);
    });
    this.table?.dispose();
    this.unsubscribe?.();
    const tableSeats: TableSeat[] = this.seats.map((s) => ({
      name: s.name ?? '玩家',
      avatar: s.avatar,
      isBot: s.kind === 'bot',
      auto: !!s.auto,
      connected: s.kind === 'bot' ? true : !!(s.playerId && this.hub.clientById(s.playerId)?.send),
    }));
    this.table = new Table(this.def, tableSeats, this.options, {
      humanTimeoutMs: this.hub.config.turnTimeoutMs,
      onError: (e) => this.hub.config.log?.('[table]', this.code, e),
    });
    this.matchNo++;
    this.status = 'playing';
    this.unsubscribe = this.table.subscribe(() => {
      this.lastActive = Date.now();
      if (this.table?.isOver() && this.status === 'playing') {
        this.status = 'finished';
        this.broadcastRoom();
      }
      this.broadcastGame();
    });
    this.table.start();
    this.broadcastRoom();
    this.broadcastGame();
    return null;
  }

  dispose(): void {
    this.unsubscribe?.();
    this.table?.dispose();
    this.table = null;
  }
}

/** 管理所有客户端与房间。与传输层解耦，便于测试。 */
export class Hub {
  private clientsByToken = new Map<string, Client>();
  private clientsById = new Map<string, Client>();
  rooms = new Map<string, Room>();

  constructor(readonly config: ServerConfig = DEFAULT_CONFIG) {}

  clientById(id: string): Client | undefined {
    return this.clientsById.get(id);
  }

  stats() {
    return {
      rooms: this.rooms.size,
      clients: [...this.clientsById.values()].filter((c) => c.send).length,
    };
  }

  /** 新连接：返回该连接的消息处理器与断开回调。 */
  connect(send: (msg: ServerMessage) => void, identity?: PlayerIdentity) {
    let client: Client | null = null;
    const onMessage = (raw: unknown) => {
      let msg: ClientMessage;
      try {
        msg = (typeof raw === 'string' ? JSON.parse(raw) : raw) as ClientMessage;
      } catch {
        return send({ t: 'error', message: '消息格式错误' });
      }
      if (!msg || typeof msg !== 'object' || typeof (msg as { t?: unknown }).t !== 'string') return;
      if (msg.t === 'ping') return send({ t: 'pong', serverTime: Date.now() });
      if (msg.t === 'hello') {
        client = this.hello(msg, send, identity);
        return;
      }
      if (!client) return send({ t: 'error', message: '请先连接', code: 'no-hello' });
      client.lastSeen = Date.now();
      try {
        this.handle(client, msg);
      } catch (e) {
        this.config.log?.('[hub] error handling', msg.t, e);
        send({ t: 'error', message: '服务器内部错误' });
      }
    };
    const onClose = () => {
      if (!client || client.send !== send) return;
      client.send = null;
      client.lastSeen = Date.now();
      const room = client.roomCode ? this.rooms.get(client.roomCode) : undefined;
      if (!room) return;
      const seat = room.seatOf(client.id);
      if (seat !== null) {
        room.seats[seat].connected = false;
        room.seats[seat].disconnectedAt = Date.now();
        room.table?.setConnected(seat, false);
      } else if (room.spectators.delete(client.id)) {
        // 观战者没有座位可保：直接关页面（不发 leave）也要退出观战名单，
        // 否则 spectators 计数只增不减、memberIds 虚高、只剩 ghost 的房间永远回收不掉。
        // client.roomCode 故意保留（与有座位的玩家一致）：短暂断网重连时 hello 会按它恢复观战身份。
        if (this.dismissIfAbandoned(room)) {
          // 房间随之被回收：roomCode 指向已不存在的房间，顺手清掉
          if (client.roomCode === room.code) client.roomCode = null;
        } else {
          room.broadcastRoom();
        }
        return;
      }
      room.broadcastRoom();
    };
    return { onMessage, onClose };
  }

  private hello(
    msg: Extract<ClientMessage, { t: 'hello' }>,
    send: (m: ServerMessage) => void,
    identity?: PlayerIdentity,
  ): Client {
    if (msg.v !== PROTOCOL_VERSION) {
      send({ t: 'error', message: '客户端版本过旧，请刷新页面', code: 'version' });
    }
    // 通过鉴权的连接：身份以账号为准，忽略客户端自报的 token / name / avatar
    const token =
      identity !== undefined
        ? `${ACCOUNT_TOKEN_PREFIX}${identity.accountId}`
        : typeof msg.token === 'string' && msg.token.length >= 16
          ? msg.token.slice(0, 64)
          : randomId(18);
    const name = identity !== undefined ? cleanName(identity.displayName) : cleanName(msg.name);
    const avatar = identity !== undefined ? identity.avatar : msg.avatar;
    let client = this.clientsByToken.get(token);
    if (!client) {
      client = {
        id: randomId(),
        token,
        name,
        avatar: isAvatarId(avatar) ? avatar : undefined,
        send: null,
        roomCode: null,
        lastSeen: Date.now(),
      };
      this.clientsByToken.set(token, client);
      this.clientsById.set(client.id, client);
    } else {
      client.name = name;
      if (isAvatarId(avatar)) client.avatar = avatar;
    }
    // 同一身份在新页面登录：旧连接让位
    if (client.send && client.send !== send)
      client.send({ t: 'error', message: '已在其他页面登录', code: 'replaced' });
    client.send = send;
    client.lastSeen = Date.now();
    send({ t: 'welcome', playerId: client.id, name: client.name });

    const room = client.roomCode ? this.rooms.get(client.roomCode) : undefined;
    if (room) {
      const seat = room.seatOf(client.id);
      if (seat !== null) {
        room.seats[seat].connected = true;
        room.seats[seat].name = client.name;
        room.seats[seat].avatar = client.avatar;
        delete room.seats[seat].disconnectedAt;
        room.table?.setConnected(seat, true);
      } else {
        // 观战者断线时已从 spectators 移出（见 onClose）：重连按 roomCode 恢复观战身份，
        // 与有座位玩家的「回到房间」一致，短暂断网不必等前端再 join。
        room.spectators.add(client.id);
      }
      room.broadcastRoom();
      room.sendGame(client.id);
      room.sendChatHistory(client.id);
    } else {
      client.roomCode = null;
    }
    return client;
  }

  private error(c: Client, message: string): void {
    c.send?.({ t: 'error', message });
  }

  /**
   * 这个客户端实际占着的房间：优先 c.roomCode；托管离开会清空 roomCode，
   * 但座位仍留着，所以要按座位/观战身份兜底找一遍，避免旧房留下永久托管 ghost。
   */
  private roomOf(c: Client): Room | null {
    const byCode = c.roomCode ? this.rooms.get(c.roomCode) : undefined;
    if (byCode) return byCode;
    return (
      [...this.rooms.values()].find((r) => r.seatOf(c.id) !== null || r.spectators.has(c.id)) ??
      null
    );
  }

  private handle(c: Client, msg: ClientMessage): void {
    const room = c.roomCode ? this.rooms.get(c.roomCode) : undefined;
    switch (msg.t) {
      case 'rename': {
        c.name = cleanName(msg.name);
        if (isAvatarId(msg.avatar)) c.avatar = msg.avatar;
        // 托管离开后 c.roomCode 已清空但座位还在：按身份兜底找房间，否则改名对桌上的名字不生效
        const r = room ?? this.roomOf(c);
        if (r) {
          const seat = r.seatOf(c.id);
          if (seat !== null) {
            r.seats[seat].name = c.name;
            r.seats[seat].avatar = c.avatar;
            if (r.table) Object.assign(r.table.seats[seat], { name: c.name, avatar: c.avatar });
          }
          r.broadcastRoom();
        }
        return;
      }
      case 'create': {
        const def = getGame(String(msg.gameId));
        if (!def) return this.error(c, '未知玩法');
        // 可能是托管离开后仍在旧房占着座位（roomCode 已清空），先释放再建新房
        const prev = this.roomOf(c);
        if (prev) this.leave(c, prev);
        const seatCount = Math.max(
          def.meta.minPlayers,
          Math.min(def.meta.maxPlayers, Number(msg.seats) || def.meta.defaultPlayers),
        );
        const code = this.newCode();
        const r = new Room(this, code, def, normalizeOptions(def, msg.options), seatCount, c.id);
        r.seats[0] = humanSeat(c);
        this.rooms.set(code, r);
        c.roomCode = code;
        this.config.log?.('[room] created', code, def.meta.id, 'by', c.name);
        r.broadcastRoom();
        r.sendChatHistory(c.id);
        return;
      }
      case 'join': {
        const code = normalizeRoomCode(String(msg.code ?? ''));
        const r = this.rooms.get(code);
        if (!r) return this.error(c, `房间 ${code || ''} 不存在或已解散`);
        const prev = this.roomOf(c);
        if (prev && prev !== r) this.leave(c, prev);
        c.roomCode = code;
        const isNew = r.seatOf(c.id) === null && !r.spectators.has(c.id);
        if (isNew) {
          const empty = r.status === 'waiting' ? r.seats.findIndex((s) => s.kind === 'empty') : -1;
          if (empty >= 0) r.seats[empty] = humanSeat(c);
          else r.spectators.add(c.id);
        } else {
          // 回到房间：恢复在线状态；若座位还处于托管，保留 auto，等玩家点「接管」再取消
          const back = r.seatOf(c.id);
          if (back !== null) {
            r.seats[back].connected = true;
            delete r.seats[back].disconnectedAt;
            r.seats[back].parked = false;
            // 托管期间改过名 / 换了头像：回房时同步到座位与引擎（不重排计时器）
            r.seats[back].name = c.name;
            r.seats[back].avatar = c.avatar;
            if (r.table) Object.assign(r.table.seats[back], { name: c.name, avatar: c.avatar });
            r.table?.setConnected(back, true);
            this.config.log?.('[room] rejoined', r.code, back, c.name);
          }
        }
        r.lastActive = Date.now();
        r.broadcastRoom();
        r.sendGame(c.id);
        if (isNew) r.system(`${c.name} 加入了房间${r.seatOf(c.id) === null ? '（观战）' : ''}`);
        r.sendChatHistory(c.id);
        return;
      }
      case 'leave': {
        // 托管离开后 c.roomCode 已清空，但仍可能占着一个座位；按成员身份找到房间再释放
        const target = room ?? this.roomOf(c);
        if (target) this.leave(c, target);
        c.send?.({ t: 'left' });
        return;
      }
    }

    if (!room) return this.error(c, '你不在房间中');
    const isHost = room.hostId === c.id;
    const seat = room.seatOf(c.id);
    const waiting = room.status !== 'playing';

    switch (msg.t) {
      case 'sit': {
        if (!waiting) return this.error(c, '对局进行中不能换座');
        const target = room.seats[Number(msg.seat)];
        if (!target || target.kind !== 'empty') return this.error(c, '这个座位不可用');
        if (seat !== null) room.seats[seat] = { kind: 'empty' };
        room.spectators.delete(c.id);
        room.seats[Number(msg.seat)] = humanSeat(c);
        room.broadcastRoom();
        return;
      }
      case 'bot': {
        if (!isHost) return this.error(c, '只有房主可以操作');
        if (!waiting) return this.error(c, '对局进行中');
        const i = Number(msg.seat);
        const s = room.seats[i];
        if (!s) return;
        if (msg.add && s.kind === 'empty') {
          room.seats[i] = botSeat(room.seats);
        } else if (!msg.add && s.kind === 'bot') {
          room.seats[i] = { kind: 'empty' };
        } else if (!msg.add && s.kind === 'human' && s.playerId !== c.id) {
          // 房主移出玩家（转为观战）
          room.spectators.add(s.playerId!);
          room.seats[i] = { kind: 'empty' };
        }
        room.broadcastRoom();
        return;
      }
      case 'configure': {
        if (!isHost) return this.error(c, '只有房主可以修改设置');
        if (!waiting) return this.error(c, '对局进行中');
        if (msg.options)
          room.options = normalizeOptions(room.def, { ...room.options, ...msg.options });
        if (msg.seats !== undefined) {
          const n = Math.max(
            room.def.meta.minPlayers,
            Math.min(room.def.meta.maxPlayers, Number(msg.seats)),
          );
          while (room.seats.length < n) room.seats.push({ kind: 'empty' });
          while (room.seats.length > n) {
            const last = room.seats[room.seats.length - 1];
            if (last.kind === 'human') {
              const free = room.seats.findIndex((s) => s.kind === 'empty');
              if (free < 0 || free >= n) break;
              room.seats[free] = last;
            }
            room.seats.pop();
          }
        }
        room.broadcastRoom();
        return;
      }
      case 'start': {
        if (!isHost) return this.error(c, '只有房主可以开始');
        if (room.status === 'playing') return this.error(c, '对局已经开始');
        // 观战者在重新开局时自动入座空位
        for (const id of [...room.spectators]) {
          const empty = room.seats.findIndex((s) => s.kind === 'empty');
          const sc = this.clientById(id);
          if (empty < 0 || !sc?.send) break;
          room.seats[empty] = humanSeat(sc);
          room.spectators.delete(id);
        }
        const err = room.start();
        if (err) this.error(c, err);
        return;
      }
      case 'act': {
        if (seat === null || !room.table) return this.error(c, '你没有参与这局');
        const err = room.table.act(seat, msg.action);
        if (err) {
          this.error(c, err);
          room.sendGame(c.id);
        }
        return;
      }
      case 'auto': {
        if (seat === null) {
          // 观战者没有座位，托管无从谈起：托管离开退化为真离开，避免「假离开」
          // （客户端以为走了，服务端什么都没做，下一次 broadcastRoom 又把旧卡片推回来）
          if (msg.park) {
            this.leave(c, room);
            c.send?.({ t: 'left' });
          }
          return;
        }
        const on = !!msg.on;
        // 对局中的「托管离开」：座位保留归属、进入托管，人退回首页。
        // park 只在显式请求且对局进行中生效；等待阶段的离开仍走 leave（释放座位）。
        const park = on && msg.park === true && room.status === 'playing';
        room.seats[seat].auto = on;
        room.table?.setAuto(seat, on);
        if (park) {
          room.seats[seat].connected = false;
          room.seats[seat].disconnectedAt = Date.now();
          room.seats[seat].parked = true;
          room.table?.setConnected(seat, false);
          // 不再把这条连接算作「在房间里」：重连不会自动回房，回房走首页的 join
          if (c.roomCode === room.code) c.roomCode = null;
          this.config.log?.('[room] parked', room.code, seat, c.name);
          room.broadcastRoom();
          this.dismissIfAbandoned(room);
          return;
        }
        if (!on) {
          room.seats[seat].parked = false;
          room.seats[seat].connected = !!c.send;
          delete room.seats[seat].disconnectedAt;
          room.table?.setConnected(seat, true);
        }
        room.broadcastRoom();
        return;
      }
      case 'chat': {
        const text = cleanChatText(msg.text);
        if (!text) return;
        const now = Date.now();
        const times = (c.chatTimes ?? []).filter((t) => now - t < 8000);
        if (times.length >= 6 || (times.length && now - times[times.length - 1] < 500)) {
          c.chatTimes = times;
          return this.error(c, '发言太快了，歇一会儿吧');
        }
        times.push(now);
        c.chatTimes = times;
        room.lastActive = now;
        room.postChat({ kind: 'user', text, name: c.name, avatar: c.avatar, playerId: c.id, seat });
        return;
      }
      case 'emote': {
        if (seat === null) return;
        const emote = String(msg.emote).slice(0, 8);
        for (const id of room.memberIds()) {
          this.clientById(id)?.send?.({ t: 'emote', seat, emote, name: c.name });
        }
        return;
      }
    }
  }

  private leave(c: Client, room: Room): void {
    const seat = room.seatOf(c.id);
    room.spectators.delete(c.id);
    if (seat !== null) {
      if (room.status === 'playing') {
        // 对局中离开：座位交给电脑
        room.seats[seat] = { kind: 'bot', name: `${c.name}(电脑)`, avatar: c.avatar };
        room.table?.setSeat(seat, { isBot: true, name: `${c.name}(电脑)` });
      } else {
        room.seats[seat] = { kind: 'empty' };
      }
    }
    c.roomCode = null;
    let newHost: Client | undefined;
    if (room.hostId === c.id) {
      const next = room.memberIds()[0];
      if (next) {
        room.hostId = next;
        newHost = this.clientById(next);
      }
    }
    if (room.memberIds().length === 0) {
      this.removeRoom(room);
    } else {
      room.broadcastRoom();
      room.system(
        `${c.name} 离开了房间${seat !== null && room.status === 'playing' ? '，由电脑接替' : ''}`,
      );
      if (newHost) room.system(`${newHost.name} 成为新房主`);
    }
  }

  /**
   * 无人在线时的回收判断：全员「托管离开」或没有人类座位 → 立即解散；
   * 有掉线但未托管的人类座位 → 不在这里回收，交给 roomIdleMs 宽限。
   * 返回是否已解散房间。
   */
  private dismissIfAbandoned(room: Room): boolean {
    if (room.hasOnlineHumans()) return false;
    const humans = room.seats.filter((s) => s.kind === 'human');
    if (humans.length > 0 && !humans.every((s) => s.parked === true)) return false;
    this.config.log?.(
      '[room] dismissed',
      room.code,
      humans.length === 0 ? 'no humans' : 'all parked',
    );
    this.removeRoom(room);
    return true;
  }

  private removeRoom(room: Room): void {
    room.dispose();
    this.rooms.delete(room.code);
    for (const id of room.memberIds()) {
      const c = this.clientById(id);
      if (!c) continue;
      if (c.roomCode === room.code) c.roomCode = null;
      // 通知仍在连接上的成员（例如托管回首页的人）：房间已回收，本地「最近房间」会失效
      c.send?.({ t: 'left', roomDismissed: true });
    }
    this.config.log?.('[room] removed', room.code);
  }

  private newCode(): string {
    for (;;) {
      let code = '';
      const bytes = randomBytes(ROOM_CODE_LENGTH);
      for (let i = 0; i < ROOM_CODE_LENGTH; i++)
        code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
      if (!this.rooms.has(code)) return code;
    }
  }

  /** 定期清理：释放长时间断线的等待座位、删除空闲房间、遗忘久未出现的身份。 */
  sweep(now = Date.now()): void {
    for (const room of [...this.rooms.values()]) {
      if (room.status !== 'playing') {
        let changed = false;
        room.seats.forEach((s, i) => {
          // 托管离开的座位保留，不能被等待阶段的断线宽限清掉
          if (s.kind === 'human' && s.parked) return;
          if (
            s.kind === 'human' &&
            s.connected === false &&
            s.disconnectedAt &&
            now - s.disconnectedAt > this.config.seatGraceMs
          ) {
            const c = this.clientById(s.playerId!);
            if (c && c.roomCode === room.code) c.roomCode = null;
            room.seats[i] = { kind: 'empty' };
            changed = true;
          }
        });
        if (changed) {
          if (!room.memberIds().includes(room.hostId) && room.memberIds()[0])
            room.hostId = room.memberIds()[0];
          room.broadcastRoom();
        }
      }
      if (room.hasOnlineHumans()) {
        room.lastActive = Math.max(room.lastActive, now - 1);
        continue;
      }
      // 无在线人类：全员主动托管 → 立即回收；有人只是掉线 → 仍走 roomIdleMs 宽限
      if (this.dismissIfAbandoned(room)) continue;
      if (now - room.lastActive > this.config.roomIdleMs) this.removeRoom(room);
    }
    for (const c of [...this.clientsById.values()]) {
      if (!c.send && !c.roomCode && now - c.lastSeen > 24 * 3600_000) {
        this.clientsById.delete(c.id);
        this.clientsByToken.delete(c.token);
      }
    }
  }

  dispose(): void {
    for (const r of this.rooms.values()) r.dispose();
    this.rooms.clear();
  }
}
