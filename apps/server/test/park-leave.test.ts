import type { ClientMessage, ServerMessage } from '@park/protocol';
import { PROTOCOL_VERSION } from '@park/protocol';
import { describe, expect, it } from 'vitest';
import { Hub } from '../src/rooms';

/**
 * 对局中「托管离开」：座位保留归属、进入托管，人不算在线；
 * 房间回收三态（有在线人类 / 全员主动托管 / 掉线未托管）。
 */

interface FakeClient {
  sent: ServerMessage[];
  playerId: string;
  send(msg: ClientMessage): void;
  hello(): void;
  onClose(): void;
  last<T extends ServerMessage['t']>(t: T): Extract<ServerMessage, { t: T }> | undefined;
}

function client(hub: Hub, token: string, name: string): FakeClient {
  const sent: ServerMessage[] = [];
  const conn = hub.connect((m) => sent.push(m));
  const fake: FakeClient = {
    sent,
    get playerId() {
      const w = sent.find((m) => m.t === 'welcome') as Extract<ServerMessage, { t: 'welcome' }>;
      return w.playerId;
    },
    send: (msg) => conn.onMessage(JSON.stringify(msg)),
    hello: () =>
      conn.onMessage(
        JSON.stringify({
          t: 'hello',
          token,
          name,
          v: PROTOCOL_VERSION,
        } satisfies ClientMessage),
      ),
    onClose: () => conn.onClose(),
    last: <T extends ServerMessage['t']>(t: T) =>
      [...sent].reverse().find((m) => m.t === t) as Extract<ServerMessage, { t: T }> | undefined,
  };
  return fake;
}

/** A、B 两人在比大小房间里开局，返回房间号与两人客户端 */
function setupPlaying(hub: Hub) {
  const a = client(hub, 'token-park-aaaaaaaaaaaa', '甲');
  const b = client(hub, 'token-park-bbbbbbbbbbbb', '乙');
  a.hello();
  b.hello();
  a.send({ t: 'create', gameId: 'highcard', seats: 2 });
  const created = a.last('room')!;
  const code = created.room.code;
  b.send({ t: 'join', code });
  a.send({ t: 'start' });
  const room = hub.rooms.get(code)!;
  expect(room.status).toBe('playing');
  return { a, b, code, room };
}

describe('对局中托管离开', () => {
  it('座位不释放：kind=human、playerId 不变、auto=true、connected=false，且不写 deadlines', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, room } = setupPlaying(hub);
      const seatA = room.seatOf(a.playerId)!;
      const playerId = room.seats[seatA].playerId;

      a.send({ t: 'auto', on: true, park: true });

      const seat = room.seats[seatA];
      expect(seat.kind).toBe('human');
      expect(seat.playerId).toBe(playerId);
      expect(seat.auto).toBe(true);
      expect(seat.connected).toBe(false);
      // 人对局中离开但房间还在，只是自己不算在线
      expect(hub.rooms.has(room.code)).toBe(true);
      // 引擎侧同样是托管座位：不写 deadlines，由 automated 机制自动出牌
      expect(room.table!.seats[seatA].auto).toBe(true);
      expect(room.table!.seats[seatA].connected).toBe(false);
      expect(room.table!.deadlines[seatA]).toBeUndefined();
      expect(room.table!.deadlines).not.toHaveProperty(String(seatA));
    } finally {
      hub.dispose();
    }
  });

  it('回到房间：join 后座位恢复本人、connected=true，可一键接管', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, room } = setupPlaying(hub);
      const seatA = room.seatOf(a.playerId)!;
      const playerId = room.seats[seatA].playerId;
      a.send({ t: 'auto', on: true, park: true });

      // 同一身份重新连接（重开页面 / 新 WebSocket），再显式回到房间
      const back = client(hub, 'token-park-aaaaaaaaaaaa', '甲');
      back.hello();
      back.send({ t: 'join', code: room.code });

      expect(room.seats[seatA].kind).toBe('human');
      expect(room.seats[seatA].playerId).toBe(playerId);
      expect(room.seats[seatA].connected).toBe(true);
      expect(room.seats[seatA].auto).toBe(true);
      const seen = back.last('room')!;
      expect(seen.you.seat).toBe(seatA);

      // 接管：取消托管
      back.send({ t: 'auto', on: false });
      expect(room.seats[seatA].auto).toBe(false);
      expect(room.table!.seats[seatA].auto).toBe(false);
    } finally {
      hub.dispose();
    }
  });

  it('最后一位在线人类离开 → 全员主动托管，房间立即回收', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, b, code, room } = setupPlaying(hub);
      a.send({ t: 'auto', on: true, park: true });
      expect(hub.rooms.has(code)).toBe(true);

      b.send({ t: 'auto', on: true, park: true });

      // 同步回收，不等 30s sweep
      expect(hub.rooms.has(code)).toBe(false);
      expect(hub.stats().rooms).toBe(0);
      expect(room.table).toBeNull();
      // 仍在连接上的托管玩家会收到解散通知
      const left = b.last('left');
      expect(left?.roomDismissed).toBe(true);
    } finally {
      hub.dispose();
    }
  });

  it('有人掉线但未托管 → 仍有 roomIdleMs 宽限，不被立即回收', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, b, code, room } = setupPlaying(hub);
      // B 直接断线（不点返回、不托管）
      b.onClose();
      expect(room.seats[room.seatOf(b.playerId)!].connected).toBe(false);

      a.send({ t: 'auto', on: true, park: true });

      // 没有在线人类，但 B 不是主动托管 → 不能立即回收
      expect(hub.rooms.has(code)).toBe(true);
      hub.sweep(Date.now());
      expect(hub.rooms.has(code)).toBe(true);

      // 超过 roomIdleMs 才回收
      hub.sweep(room.lastActive + 60_000 + 1);
      expect(hub.rooms.has(code)).toBe(false);
    } finally {
      hub.dispose();
    }
  });

  it('还有在线人类时长时间不回收，且其 lastOnline 为 true', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, b, room } = setupPlaying(hub);
      const seatA = room.seatOf(a.playerId)!;
      b.send({ t: 'auto', on: true, park: true });

      const seen = a.last('room')!;
      expect(seen.you.seat).toBe(seatA);
      expect(seen.you.lastOnline).toBe(true);

      // 远超 roomIdleMs 也不回收（有在线人类，lastActive 被兜底刷新）
      hub.sweep(room.lastActive + 60_000 * 3);
      expect(hub.rooms.has(room.code)).toBe(true);
      expect(room.seats[room.seatOf(a.playerId)!].connected).not.toBe(false);
    } finally {
      hub.dispose();
    }
  });

  it('托管连接不再收到 room 快照：首页不会渲染旧的「你在房间」卡片', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, b, room } = setupPlaying(hub);
      const seatA = room.seatOf(a.playerId)!;
      a.send({ t: 'auto', on: true, park: true });
      const roomsBefore = a.sent.filter((m) => m.t === 'room').length;

      // 任意触发一次 broadcastRoom（改名）
      b.send({ t: 'rename', name: '乙二号' });

      expect(a.sent.filter((m) => m.t === 'room').length).toBe(roomsBefore);
      // 其他在线玩家照常收到快照，并且能看到该座位的「托管中」状态
      const seenByB = b.last('room')!;
      expect(seenByB.room.seats[seatA].auto).toBe(true);
      expect(seenByB.room.seats[seatA].kind).toBe('human');
    } finally {
      hub.dispose();
    }
  });

  it('别人掉线未托管时 lastOnline 不为 true（不夸大口径）', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, b, room } = setupPlaying(hub);
      b.onClose(); // 掉线，但没有主动托管 → 房间仍走 roomIdleMs 宽限
      a.send({ t: 'rename', name: '甲二号' });

      const seen = a.last('room')!;
      expect(seen.you.lastOnline).toBe(false);
      expect(hub.rooms.has(room.code)).toBe(true);
    } finally {
      hub.dispose();
    }
  });

  it('托管离开后新建房间：旧座位的 ghost 被释放', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, room } = setupPlaying(hub);
      const seatA = room.seatOf(a.playerId)!;
      a.send({ t: 'auto', on: true, park: true });
      expect(room.seatOf(a.playerId)).toBe(seatA);

      a.send({ t: 'create', gameId: 'highcard', seats: 2 });

      expect(room.seatOf(a.playerId)).toBe(null);
      expect(room.seats[seatA].kind).not.toBe('human');
    } finally {
      hub.dispose();
    }
  });

  it('观战者发 park 走真 leave：spectators 计数减少，并收到 left', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, b, code, room } = setupPlaying(hub);
      const c = client(hub, 'token-park-spectator-01', '丙');
      c.hello();
      c.send({ t: 'join', code });

      // 对局中进场 → 没有座位，成为观战者
      const joined = c.last('room')!;
      expect(joined.you.seat).toBe(null);
      expect(room.spectators.size).toBe(1);
      expect(joined.room.spectators).toBe(1);
      const before = room.spectators.size;

      c.send({ t: 'auto', on: true, park: true });

      // 服务端不得把观战者的 park 丢掉：必须走真 leave
      expect(room.spectators.size).toBe(before - 1);
      // 房内其他玩家看到的观战人数同步减少（观战者自己已被移出，不会再收到快照）
      expect(b.last('room')!.room.spectators).toBe(0);
      expect(c.last('left')).toBeTruthy();
      expect(hub.clientById(c.playerId)!.roomCode).toBe(null);
      // 观战者的座位仍是别人的，房间不受影响
      expect(room.seatOf(a.playerId)).not.toBe(null);
      // 有人离开不该把房间弄死
      expect(hub.rooms.has(code)).toBe(true);
    } finally {
      hub.dispose();
    }
  });

  it('观战者直接关页面（不发 leave）：spectators 计数减 1，其他人看到观战人数归零', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { b, code, room } = setupPlaying(hub);
      const c = client(hub, 'token-park-spectator-02', '丙');
      c.hello();
      c.send({ t: 'join', code });
      const spectatorId = c.playerId;
      expect(room.spectators.has(spectatorId)).toBe(true);
      expect(room.spectators.size).toBe(1);
      expect(b.last('room')!.room.spectators).toBe(1);

      // 直接关页面：只有 WebSocket close，没有 leave
      c.onClose();

      expect(room.spectators.size).toBe(0);
      expect(room.spectators.has(spectatorId)).toBe(false);
      // 房内玩家收到的快照同步减 1
      expect(b.last('room')!.room.spectators).toBe(0);
      // 牌局与座位不受影响
      expect(room.status).toBe('playing');
      expect(hub.rooms.has(code)).toBe(true);
    } finally {
      hub.dispose();
    }
  });

  it('观战者关页面后同一 token 重连再 join：仍然能观战，计数恢复', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { b, code, room } = setupPlaying(hub);
      const c = client(hub, 'token-park-spectator-03', '丁');
      c.hello();
      c.send({ t: 'join', code });
      const spectatorId = c.playerId;
      c.onClose();
      expect(room.spectators.size).toBe(0);

      // 重新打开页面：新 WebSocket，同一 token，再显式 join
      const back = client(hub, 'token-park-spectator-03', '丁');
      back.hello();
      back.send({ t: 'join', code });

      expect(back.playerId).toBe(spectatorId);
      expect(room.spectators.has(spectatorId)).toBe(true);
      expect(room.spectators.size).toBe(1);
      const seen = back.last('room')!;
      expect(seen.you.seat).toBe(null);
      expect(seen.room.spectators).toBe(1);
      // 能看到当前牌局快照，且没有报错
      const game = back.last('game')!;
      expect(game.seat).toBe(null);
      expect(game.view).toBeTruthy();
      expect(back.last('error')).toBeUndefined();
      // 其他玩家看到观战人数回到 1
      expect(b.last('room')!.room.spectators).toBe(1);
    } finally {
      hub.dispose();
    }
  });

  it('观战者短暂断网（只重连、不刷新页面）也能恢复观战身份', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { code, room } = setupPlaying(hub);
      const c = client(hub, 'token-park-spectator-04', '戊');
      c.hello();
      c.send({ t: 'join', code });
      const spectatorId = c.playerId;
      c.onClose();
      expect(room.spectators.size).toBe(0);

      // 重连只发 hello（前端不会重发已经发过的 join）：靠 roomCode 恢复观战
      const back = client(hub, 'token-park-spectator-04', '戊');
      back.hello();

      expect(room.spectators.has(spectatorId)).toBe(true);
      expect(room.spectators.size).toBe(1);
      expect(back.last('room')!.you.seat).toBe(null);
      expect(back.last('game')).toBeTruthy();
    } finally {
      hub.dispose();
    }
  });

  it('有座位的玩家断线：座位保留（kind=human、playerId 不变、connected=false）', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, b, code, room } = setupPlaying(hub);
      const seatA = room.seatOf(a.playerId)!;
      const playerId = room.seats[seatA].playerId!;
      const c = client(hub, 'token-park-spectator-05', '己');
      c.hello();
      c.send({ t: 'join', code });

      a.onClose();

      const seat = room.seats[seatA];
      expect(seat.kind).toBe('human');
      expect(seat.playerId).toBe(playerId);
      expect(seat.connected).toBe(false);
      expect(seat.disconnectedAt).toBeTypeOf('number');
      expect(room.seatOf(playerId)).toBe(seatA);
      // 观战者不受影响，房间也还活着
      expect(room.spectators.size).toBe(1);
      expect(hub.rooms.has(code)).toBe(true);
      expect(b.last('room')!.room.seats[seatA].connected).toBe(false);
    } finally {
      hub.dispose();
    }
  });

  it('只剩 ghost 的房间：最后一位观战者关页面后立即回收', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, b, code, room } = setupPlaying(hub);
      const c = client(hub, 'token-park-spectator-06', '庚');
      c.hello();
      c.send({ t: 'join', code });
      expect(room.spectators.size).toBe(1);

      // 两名有座位的玩家都托管离开：还有观战者在线，房间先留着
      a.send({ t: 'auto', on: true, park: true });
      b.send({ t: 'auto', on: true, park: true });
      expect(hub.rooms.has(code)).toBe(true);

      // 观战者直接关页面 → 房间只剩托管 ghost，立即回收
      c.onClose();

      expect(hub.rooms.has(code)).toBe(false);
      expect(hub.stats().rooms).toBe(0);
      expect(room.table).toBeNull();
    } finally {
      hub.dispose();
    }
  });

  it('托管期间改名，回房后座位是新名字（N1）', () => {
    const hub = new Hub({ turnTimeoutMs: 5000, seatGraceMs: 120_000, roomIdleMs: 60_000 });
    try {
      const { a, room } = setupPlaying(hub);
      const seatA = room.seatOf(a.playerId)!;
      a.send({ t: 'auto', on: true, park: true });
      // 托管期间（roomCode 已清空）改名
      a.send({ t: 'rename', name: '新名', avatar: 'cute-panda' });
      expect(room.seats[seatA].name).toBe('新名');
      expect(room.seats[seatA].avatar).toBe('cute-panda');

      const back = client(hub, 'token-park-aaaaaaaaaaaa', '新名');
      back.hello();
      back.send({ t: 'join', code: room.code });

      expect(room.seats[seatA].name).toBe('新名');
      expect(room.seats[seatA].avatar).toBe('cute-panda');
      expect(room.table!.seats[seatA].name).toBe('新名');
      expect(back.last('room')!.room.seats[seatA].name).toBe('新名');
    } finally {
      hub.dispose();
    }
  });
});
