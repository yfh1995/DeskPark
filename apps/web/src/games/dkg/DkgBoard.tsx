import type { dkg as DKG, mj as MJ } from '@park/engine';
import { dkg, mj } from '@park/engine';
import { RotateCw } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MahjongTile } from '../../components/MahjongTile';
import { Avatar, Seat } from '../../components/Seat';
import { Button, Sheet, toast } from '../../components/ui';
import type { GameController } from '../../lib/controller';
import { signed } from '../../lib/format';
import { toggleTableFullscreen, useFullscreen } from '../../lib/fullscreen';
import { useViewport } from '../../lib/media';
import { playSound } from '../../lib/sound';
import { useTurnCue } from '../shared/trick';
import './dkg.css';
import { announceDkg } from './speech';

type Ctl = GameController<DKG.DkgView, DKG.DkgAction>;
type Tile = MJ.Tile;
type Pos = 'bottom' | 'right' | 'top' | 'left';

const WIND = ['东', '南', '西', '北'];
const EVENT_TEXT: Record<string, string> = {
  peng: '碰',
  gang: '杠',
  hu: '胡',
  zimo: '自摸',
  rob: '抢杠',
  qing: '请胡',
};
const BASE_IDS = new Set<string>(Object.keys(dkg.BASE_FAN));
const ADD_IDS = new Set<string>(Object.keys(dkg.ADD_FAN));
const KONG_LABEL: Record<DKG.KongType, string> = { an: '暗杠', zhi: '直杠', ba: '补杠' };

/**
 * 和牌来源文案：请胡（5 对 + 1 张）与接请不能被写成「自摸」。
 * 与结算明细的番型标签（:707/:733）口径保持一致。
 */
function winLabel(w: Pick<DKG.DkgWin, 'viaQing' | 'fromQing' | 'selfDrawn'>): string {
  return w.viaQing ? '请胡' : w.fromQing ? '接请' : w.selfDrawn ? '自摸' : '胡牌';
}

/**
 * 胡牌亮牌（血战中途只公开胡的那张）的小字标注：自摸用品类词，
 * 点炮附放炮者姓名，保证两种情形一眼可辨。口径与 winLabel 一致。
 */
function winTileTag(
  w: Pick<DKG.DkgWin, 'viaQing' | 'fromQing' | 'selfDrawn'>,
  fromName: string | null,
): string {
  if (w.selfDrawn) return w.viaQing ? '请胡' : '自摸';
  const base = w.viaQing ? '请胡' : w.fromQing ? '接请' : '胡';
  return fromName ? `${base}·${fromName}` : base;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    setW(el.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/**
 * 牌桌倒计时心跳（250ms，与 `Seat` 内部同频）：只在有人进入时限时启动。
 * 本人剩余时间显示在出牌按钮里、对手显示在其席位朝中心的一侧，
 * 因此不依赖（也不修改）共用的 `Seat` 组件。
 */
function useTicking(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** 剩余秒数：向上取整，0 = 已到时限（等服务端裁决） */
function secLeft(deadline: number, now: number) {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

/**
 * 他人余时：与「出牌」按钮同款（.btn / .btn--felt-primary）的大号计时件，
 * 位置由 .dkg-seat.is-* 决定，始终贴在出牌者朝牌桌中心的一侧；≤5 秒红黄闪烁。
 * `anchor` 用于观众视角的 0 号座位（该座位不在 seatBlock 里渲染）。
 */
function SeatClock({ sec, anchor }: { sec: number; anchor?: boolean }) {
  return (
    <span
      className={`btn btn--felt-primary dkg-clock ${anchor ? 'is-anchor' : ''} ${sec <= 5 ? 'is-urgent' : ''}`}
      role="timer"
      aria-live="off"
      aria-label={`剩余 ${sec} 秒`}
    >
      {sec}s
    </span>
  );
}

function MeldRow({ melds, w }: { melds: DKG.DkgMeld[]; w: string }) {
  if (!melds.length) return null;
  return (
    <div className="dkg-melds">
      {melds.map((m, i) => (
        <div key={i} className={`dkg-meld ${m.kongType === 'an' ? 'is-an' : ''}`}>
          {m.tiles.map((t) => (
            <MahjongTile key={t.id} tile={t} w={w} />
          ))}
          {m.kongType && <span className="dkg-meld__tag">{KONG_LABEL[m.kongType]}</span>}
        </div>
      ))}
    </div>
  );
}

function River({ tiles, pos, lastId }: { tiles: Tile[]; pos: Pos; lastId: number | null }) {
  if (!tiles.length) return <div className={`dkg-river is-${pos}`} />;
  return (
    <div className={`dkg-river is-${pos}`}>
      {tiles.map((t) => (
        <MahjongTile key={t.id} tile={t} w="var(--rw)" highlight={t.id === lastId} />
      ))}
    </div>
  );
}

/** 单张番型：名称 + 番数（钩 / 硬卡按倍数显示） */
function FanChip({ item }: { item: DKG.FanItem }) {
  const multi = item.id === 'gou' || item.id === 'yingka';
  return (
    <span className={`dkg-fan ${item.fan === 0 ? 'is-zero' : ''}`}>
      {dkg.FAN_NAME[item.id]}
      {multi ? `×${item.fan}` : ''}
      <b>{item.fan > 0 ? `+${item.fan}` : '0'}</b>
    </span>
  );
}

/**
 * 崇州断卡钩牌桌（S7）：
 * 只打条、筒；四个声明窗口（报胡 / 请胡 / 抢杠 / 碰杠响应）都只对
 * `view.legal` 非空的座位显示按钮——引擎的 legalActions 只在
 * 「该座位 required 且尚未表态」时返回非空，因此按钮与倒计时天然只出现在需要表态的人身上。
 */
export default function DkgBoard({ ctl }: { ctl: Ctl }) {
  const v = ctl.view!;
  const spectator = ctl.seat === null;
  const me = ctl.seat ?? 0;
  const n = v.players.length;
  const mine = v.players[me];
  // v.window 只在本人被 required 时才有值；L 进一步排除了「已表态」的情况
  const L = spectator ? null : v.legal;
  const [sel, setSel] = useState<number[]>([]);
  const [rootRef, width] = useWidth<HTMLDivElement>();
  // 竖屏提示是可点的全屏入口：文案跟随真实全屏状态
  const fullscreen = useFullscreen();
  // 有任何人进入时限（出牌或表态）才起心跳，其余时间保持静止
  const now = useTicking(Object.keys(ctl.deadlines).length > 0);

  const phaseKey = `${v.round}-${v.phase}-${mine.handCount}-${v.drawn ?? 'x'}-${v.window?.kind ?? ''}`;
  useEffect(() => setSel([]), [phaseKey]);

  const canAct =
    !!L &&
    (v.phase === 'play' || v.phase === 'bao') &&
    (L.bao || L.hu || L.qing || L.peng || L.pass || L.gang.length > 0);
  // 轮到本人行动（含「只能出牌」的回合）时也要渲染倒计时：canAct 不含 L.discard
  const myActive = canAct || (!spectator && me in ctl.deadlines);
  useTurnCue(canAct);

  // 本人剩余秒数：搬到出牌按钮里（`出牌 · 12s`），≤5 秒按钮红黄闪烁
  const mySec = !spectator && me in ctl.deadlines ? secLeft(ctl.deadlines[me], now) : null;
  // 观众视角没有自己的座位块（seatBlock 只渲染他人），0 号座位的余时单独补一个计时件
  const anchorSec = spectator && me in ctl.deadlines ? secLeft(ctl.deadlines[me], now) : null;
  // 出牌按钮在场时由它显示秒数，本人头像不重复画计时环；
  // 表态窗口（胡/碰/过/报胡）没有出牌按钮，改用同一套大号计时件，不再回头像环。
  const myTimerOnButton = !!L && !v.window && v.phase === 'play' && L.discard.length > 0;
  // 本人处于表态窗口等无出牌按钮的情形：大号计时件挂在 .dkg-me 内，与头像环互斥
  const mySeatSec = !spectator && !myTimerOnButton && me in ctl.deadlines ? mySec : null;

  const drawnTile = v.drawn !== null ? (v.hand.find((t) => t.id === v.drawn) ?? null) : null;
  const handMain = drawnTile ? v.hand.filter((t) => t.id !== drawnTile.id) : v.hand;

  // 请胡：清一色五对 + 单张，亮哪张由自己选（引擎给出所有可亮牌种）
  const qingKinds = useMemo(
    () => (L?.qing ? dkg.qingChoices(mj.countKinds(v.hand)) : []),
    [L?.qing, v.hand],
  );
  const qingSel = sel.length === 1 ? (v.hand.find((t) => t.id === sel[0]) ?? null) : null;
  const qingReady = !!qingSel && qingKinds.includes(mj.kindOf(qingSel));

  // 手牌宽度：按可用宽度与张数收敛。高度取视口快照（旋转 / 地址栏收放会变），
  // 这样「宽度不变、高度变小」时牌宽会跟着重算，不会把牌桌撑出手牌行。
  const { h: viewportH } = useViewport();
  const meldTiles = mine.melds.reduce((a, m) => a + m.tiles.length, 0);
  const units =
    v.hand.length + (drawnTile ? 0.6 : 0) + meldTiles * 0.78 + mine.melds.length * 0.3 + 0.8;
  const maxByHeight = Math.min(64, viewportH * 0.1);
  const twFloor = viewportH <= 380 ? 20 : 22;
  const tw = Math.max(twFloor, Math.min(maxByHeight, (width - 24) / Math.max(units, 8)));

  // 大字提示：碰 / 杠 / 胡 / 抢杠 / 请胡
  const seen = useRef(v.events.at(-1)?.seq ?? 0);
  const [shouts, setShouts] = useState<{ id: number; seat: number; text: string }[]>([]);
  useEffect(() => {
    // 新一盘会清空 events 并把 seq 归零（engine `flow.ts` 的 resetRound），
    // 不复位 seen 则整盘之后的碰杠胡大字与语音都不会再触发
    const tail = v.events.at(-1)?.seq ?? 0;
    if (tail < seen.current) seen.current = 0;
    const fresh = v.events.filter((e) => e.seq > seen.current);
    if (!fresh.length) return;
    seen.current = fresh[fresh.length - 1].seq;
    for (const e of fresh) {
      // 语音必须先于大字过滤：discard / bao 不在 EVENT_TEXT 里，仍可能要播报
      announceDkg(v, e);
      const text = EVENT_TEXT[e.type];
      if (!text) continue;
      const id = e.seq;
      setShouts((list) => [...list, { id, seat: e.seat, text }]);
      window.setTimeout(() => setShouts((list) => list.filter((x) => x.id !== id)), 1000);
      if (e.type === 'hu' || e.type === 'zimo' || e.type === 'rob' || e.type === 'qing') {
        playSound(e.seat === me ? 'win' : 'chip');
      } else {
        playSound(e.type === 'gang' ? 'bomb' : 'select');
      }
    }
  }, [v, me]);

  const seatPos = (s: number): Pos => {
    const d = (s - me + n) % n;
    if (n <= 3) return (['bottom', 'right', 'left'] as const)[d];
    return (['bottom', 'right', 'top', 'left'] as const)[d];
  };

  const act = (a: DKG.DkgAction) => {
    const err = ctl.act(a);
    if (err) toast(err, 'error');
    else setSel([]);
  };

  const onTile = (t: Tile) => {
    if (!L) return;
    // 请胡选牌优先：点击可亮的牌即选中，再按「请胡」
    if (L.qing && qingKinds.includes(mj.kindOf(t))) {
      setSel((cur) => (cur[0] === t.id ? [] : [t.id]));
      playSound('select');
      return;
    }
    if (L.discard.includes(t.id)) {
      // 再次点击已选中的牌 = 取消选中；出牌只能由「出牌」按钮触发
      setSel((cur) => (cur[0] === t.id ? [] : [t.id]));
      playSound('select');
      return;
    }
    if (mine.declared) toast('报胡后只能打出摸到的那张');
    else toast('现在不能打这张牌');
  };

  const renderHandTile = (t: Tile) => {
    const locked = !!L && L.discard.length > 0 && !L.discard.includes(t.id);
    const qingable = !!L?.qing && qingKinds.includes(mj.kindOf(t));
    return (
      <div
        key={t.id}
        className={`dkg-handtile ${locked ? 'is-locked' : ''} ${qingable ? 'is-qingable' : ''}`}
        onClick={() => onTile(t)}
      >
        <MahjongTile tile={t} selected={sel.includes(t.id)} />
      </div>
    );
  };

  const lastDiscard = v.window?.tile?.id ?? v.lastDiscard?.id ?? null;
  const turnSeat = v.turn ?? v.window?.source ?? null;
  const turnPos = turnSeat !== null ? seatPos(turnSeat) : null;

  const seatBlock = (s: number) => {
    const p = v.players[s];
    const where = seatPos(s);
    const score = v.scores[s];
    const active = v.turn === s && !v.window && v.phase === 'play' && !p.won;
    // 血战中途已胡：引擎只给 winTile（整手牌 hand 为 null），只亮这一张并标注来源；
    // roundOver / matchOver 时 hand 已整手放开，交给上面的整手渲染，避免一牌两现。
    const winTag =
      p.won && v.phase !== 'roundOver' && v.phase !== 'matchOver'
        ? winTileTag(p.won, p.won.from !== null ? ctl.players[p.won.from].name : null)
        : null;
    // 对手余时（观众视角下所有座位都算「他人」）：大号计时件贴在朝牌桌中心的一侧
    const cd =
      (spectator || s !== me) && ctl.deadlines[s] !== undefined
        ? secLeft(ctl.deadlines[s], now)
        : null;
    return (
      <div className={`dkg-seat is-${where} ${p.won ? 'is-won' : ''}`}>
        <Seat
          player={ctl.players[s]}
          active={active || s in ctl.deadlines}
          // 秒数由朝中心一侧的 .dkg-clock 显示：不传 deadline，Seat 内部就不画环/秒数
          total={ctl.turnTimeout}
          size={50}
          layout={where === 'top' ? 'row' : 'column'}
          tag={s === v.dealer ? '庄' : undefined}
          sub={<span className="num">{score}</span>}
        >
          {p.declared && <span className="dkg-badge is-bao">报</span>}
        </Seat>
        {cd !== null && <SeatClock sec={cd} />}
        {p.won && (
          <span className="dkg-wonbadge">
            {winLabel(p.won)} · 第 {p.won.group} 胡 · {p.won.score.fanRaw} 番
          </span>
        )}
        <div className="dkg-oppo">
          <MeldRow melds={p.melds} w="var(--rw)" />
          <div className="dkg-backs">
            {p.hand
              ? p.hand.map((t) => <MahjongTile key={t.id} tile={t} w="var(--rw)" />)
              : Array.from({ length: p.handCount }, (_, i) => (
                  <MahjongTile key={i} faceDown w="calc(var(--rw) * 0.86)" />
                ))}
          </div>
          {p.qingTile && (
            <span className="dkg-qing" title="请胡亮牌">
              <MahjongTile tile={p.qingTile} w="calc(var(--rw) * 0.95)" />
              <small>请</small>
            </span>
          )}
          {winTag && p.winTile && (
            <span className="dkg-wintile" title="胡牌亮牌">
              <MahjongTile tile={p.winTile} w="calc(var(--rw) * 0.95)" />
              <small>{winTag}</small>
            </span>
          )}
        </div>
        {shouts
          .filter((x) => x.seat === s)
          .map((x) => (
            <span key={x.id} className="dkg-shout">
              {x.text}
            </span>
          ))}
      </div>
    );
  };

  const windowBar = () => {
    if (!L || !v.window) return null;
    const w = v.window;
    const srcName = w.source !== null ? ctl.players[w.source].name : '';
    if (w.kind === 'bao') {
      return (
        <div className="action-bar">
          <span className="action-hint">
            起手听牌 · 报胡 <b>+2 番</b>（之后不能碰，只能打摸到的牌）
          </span>
          <Button variant="felt" onClick={() => act({ type: 'bao', declare: false })}>
            不报
          </Button>
          <Button variant="felt-primary" onClick={() => act({ type: 'bao', declare: true })}>
            报胡
          </Button>
        </div>
      );
    }
    return (
      <div className="action-bar">
        <span className="action-hint">
          {w.kind === 'qing'
            ? `${srcName} 请胡亮出`
            : w.kind === 'rob'
              ? `${srcName} 补杠`
              : `${srcName} 打出`}
          {w.tile && <MahjongTile tile={w.tile} w="calc(var(--rw) * 1.1)" />}
          {w.kind === 'rob' && <b>抢杠 +1 番</b>}
          {w.kind === 'qing' && <b>接请 +1 番，能接必须接</b>}
        </span>
        {L.hu && (
          <Button variant="felt-primary" onClick={() => act({ type: 'hu' })}>
            {w.kind === 'rob' ? '抢杠胡' : w.kind === 'qing' ? '接胡' : '胡'}
          </Button>
        )}
        {L.gang.map((g) => (
          <Button key={g.tile} variant="felt" onClick={() => act({ type: 'gang', tile: g.tile })}>
            {KONG_LABEL[g.type]} {mj.tileName(mj.tileOf(g.tile))}
          </Button>
        ))}
        {L.peng && (
          <Button variant="felt" onClick={() => act({ type: 'peng' })}>
            碰
          </Button>
        )}
        {L.pass && (
          <Button variant="felt" onClick={() => act({ type: 'pass' })}>
            过
          </Button>
        )}
      </div>
    );
  };

  const playBar = () => {
    if (!L || v.window || v.phase !== 'play') return null;
    return (
      <div className="action-bar">
        {L.hu && (
          <Button variant="felt-primary" onClick={() => act({ type: 'hu' })}>
            {v.drawn === null ? '天胡' : '自摸'}
          </Button>
        )}
        {L.qing && (
          <>
            <span className="action-hint">
              五对单张 · 选一张亮出（<b>请胡 +2 番</b>）
            </span>
            <Button
              variant="felt-primary"
              disabled={!qingReady}
              onClick={() => qingSel && act({ type: 'qing', tile: qingSel.id })}
            >
              请胡
            </Button>
          </>
        )}
        {L.gang.map((g) => (
          <Button key={g.tile} variant="felt" onClick={() => act({ type: 'gang', tile: g.tile })}>
            {KONG_LABEL[g.type]} {mj.tileName(mj.tileOf(g.tile))}
          </Button>
        ))}
        {L.discard.length > 0 && (
          <>
            {mine.declared && <span className="action-hint">已报胡：只能打摸到的这张</span>}
            <Button
              variant="felt-primary"
              className={`dkg-discard ${mySec !== null && mySec <= 5 ? 'is-urgent' : ''}`}
              disabled={!(sel.length === 1 && L.discard.includes(sel[0]))}
              onClick={() => act({ type: 'discard', tile: sel[0] })}
            >
              出牌{mySec !== null ? ` · ${mySec}s` : ''}
            </Button>
          </>
        )}
      </div>
    );
  };

  const waitText = mine.won
    ? `你已${winLabel(mine.won)}（${mine.won.score.fanRaw} 番），观看其他玩家继续`
    : v.phase === 'bao'
      ? '等待其他玩家报胡…'
      : v.window
        ? '等待其他玩家表态…'
        : v.turn !== null
          ? `等待 ${ctl.players[v.turn]?.name ?? ''} 出牌`
          : '等待中…';

  const myScore = v.scores[me];

  return (
    <div className="dkg-board" ref={rootRef} style={{ '--tw': `${tw}px` } as CSSProperties}>
      <button
        type="button"
        className="rotate-tip"
        onClick={() => void toggleTableFullscreen()}
        aria-label={fullscreen ? '退出全屏' : '全屏横屏'}
      >
        <RotateCw size={12} /> {fullscreen ? '退出全屏' : '点击全屏横屏'}
      </button>
      <div className="dkg-info info-chips top-info">
        <span className="chip">
          第 <b className="num">{v.round}</b>
          {v.options.rounds ? ` / ${v.options.rounds}` : ''} 盘
        </span>
        <span className="chip">
          封顶 <b>{v.options.fanCap === 0 ? '不限番' : `${v.options.fanCap} 番`}</b>
        </span>
        <span className="chip">
          底分 <b className="num">1</b>
        </span>
        {v.options.zimoFan && <span className="chip is-gold">自摸加番</span>}
        {v.options.sunshine && <span className="chip">晒太阳</span>}
      </div>

      {v.log.length > 0 && (
        <div className="dkg-log" aria-label="出牌记录">
          {v.log.slice(-6).map((line, i) => (
            <span key={`${i}-${line}`}>{line}</span>
          ))}
        </div>
      )}

      {n === 4 && <div className="dkg-area is-top">{seatBlock((me + 2) % n)}</div>}
      <div className="dkg-area is-left">{seatBlock((me + n - 1) % n)}</div>
      <div className="dkg-area is-right">{seatBlock((me + 1) % n)}</div>

      <div className="dkg-center">
        <div className="dkg-table">
          <River
            tiles={n === 4 ? v.players[(me + 2) % 4].river : []}
            pos="top"
            lastId={lastDiscard}
          />
          <River tiles={v.players[(me + n - 1) % n].river} pos="left" lastId={lastDiscard} />
          <div className="dkg-compass">
            {Array.from({ length: n }, (_, i) => {
              const s = (me + i) % n;
              const p = seatPos(s);
              return (
                <span
                  key={p}
                  className={`dkg-wind is-${p} ${turnPos === p && (v.phase === 'play' || v.phase === 'bao') ? 'is-on' : ''} ${s === v.dealer ? 'is-dealer' : ''}`}
                >
                  {WIND[s]}
                </span>
              );
            })}
            <div className="dkg-wall">
              <small>余牌</small>
              <b className="num">{v.wallCount}</b>
            </div>
          </div>
          <River tiles={v.players[(me + 1) % n].river} pos="right" lastId={lastDiscard} />
          <River tiles={mine.river} pos="bottom" lastId={lastDiscard} />
        </div>
        {shouts
          .filter((x) => x.seat === me)
          .map((x) => (
            <span key={x.id} className="dkg-shout is-me">
              {x.text}
            </span>
          ))}
      </div>

      <div className="dkg-act">
        <div className="dkg-me">
          <Seat
            player={ctl.players[me]}
            active={myActive}
            deadline={myTimerOnButton || mySeatSec !== null ? undefined : ctl.deadlines[me]}
            total={ctl.turnTimeout}
            size={48}
            layout="row"
            tag={me === v.dealer ? '庄' : undefined}
            sub={<span className="num">{myScore}</span>}
          >
            {mine.declared && <span className="dkg-badge is-bao">报</span>}
          </Seat>
          {mySeatSec !== null && <SeatClock sec={mySeatSec} anchor />}
          {anchorSec !== null && <SeatClock sec={anchorSec} anchor />}
        </div>
        <div className="dkg-actions">
          {windowBar()}
          {playBar()}
          {!L && !spectator && v.phase !== 'roundOver' && v.phase !== 'matchOver' && (
            <div className="action-hint">{waitText}</div>
          )}
          {spectator && v.phase === 'play' && <div className="action-hint">观战中</div>}
        </div>
      </div>

      <div className="dkg-hand">
        {!spectator && (
          <>
            <MeldRow melds={mine.melds} w="calc(var(--tw) * 0.78)" />
            <div className="dkg-hand__tiles">{handMain.map(renderHandTile)}</div>
            {drawnTile && <div className="dkg-hand__drawn">{renderHandTile(drawnTile)}</div>}
          </>
        )}
        {spectator && <div className="action-hint">观战中</div>}
      </div>

      {(v.phase === 'roundOver' || v.phase === 'matchOver') && v.result && (
        <RoundResult ctl={ctl} v={v} me={me} n={n} spectator={spectator} />
      )}
    </div>
  );
}

function RoundResult({
  ctl,
  v,
  me,
  n,
  spectator,
}: {
  ctl: Ctl;
  v: DKG.DkgView;
  me: number;
  n: number;
  spectator: boolean;
}) {
  const r = v.result!;
  const matchOver = v.phase === 'matchOver';
  const seats = Array.from({ length: n }, (_, s) => s);
  const myWin = r.wins.find((w) => w.seat === me);
  const order = matchOver ? [...seats].sort((a, b) => v.scores[b] - v.scores[a]) : seats;
  const readyCount = v.ready.filter(Boolean).length;
  const title = matchOver
    ? order[0] === me && !spectator
      ? '本场第一'
      : '本场结束'
    : myWin
      ? winLabel(myWin)
      : r.wins.length === 0
        ? '流局'
        : '本盘结束';

  return (
    <Sheet
      open
      dismissible={false}
      wide
      footer={
        matchOver ? (
          <>
            <Button onClick={() => ctl.leave()}>返回大厅</Button>
            {ctl.canRestart && (
              <Button variant="primary" onClick={() => ctl.restart()}>
                再来一场
              </Button>
            )}
          </>
        ) : spectator ? undefined : (
          <Button
            variant="primary"
            disabled={v.ready[me]}
            onClick={() => ctl.act({ type: 'ready' })}
          >
            {v.ready[me] ? `等待其他玩家 ${readyCount}/${n}` : '继续下一盘'}
          </Button>
        )
      }
    >
      <div className="result">
        <div
          className={`result__title ${myWin || (matchOver && order[0] === me) ? 'is-win' : 'is-lose'}`}
        >
          {title}
        </div>
        <div className="result__sub">
          第 {r.round} 盘 · {r.reason === 'last' ? '只剩一家未胡' : '牌墙摸完'}
          {matchOver ? '' : ` · 下一盘 ${ctl.players[r.nextDealer].name} 坐庄`}
        </div>
        <table className="result__table">
          <thead>
            <tr>
              <th>玩家</th>
              <th>本盘</th>
              <th className="num">得分</th>
              <th className="num">总分</th>
            </tr>
          </thead>
          <tbody>
            {order.map((s) => (
              <tr key={s} className={s === me && !spectator ? 'is-me' : ''}>
                <td>
                  <span className="result__who">
                    <Avatar name={ctl.players[s].name} avatar={ctl.players[s].avatar} size={26} />
                    {ctl.players[s].name}
                  </span>
                </td>
                <td className="dkg-res-status">{statusOf(r, s)}</td>
                <td className={`num ${r.deltas[s] >= 0 ? 'delta-pos' : 'delta-neg'}`}>
                  {signed(r.deltas[s])}
                </td>
                <td className="num">{v.scores[s]}</td>
              </tr>
            ))}
          </tbody>
        </table>

        {r.wins.length > 0 && (
          <div className="dkg-wins">
            {r.wins.map((w) => (
              <WinDetail
                key={`${w.seat}-${w.group}`}
                win={w}
                ctl={ctl}
                sameGroup={r.wins.filter((x) => x.group === w.group).length}
              />
            ))}
          </div>
        )}

        <Chajiao r={r} ctl={ctl} />

        {r.ledger.length > 0 && <Ledger r={r} ctl={ctl} />}

        <div className="dkg-res-hands">
          {seats.map((s) => (
            <div key={s} className="dkg-res-hand">
              <span>{ctl.players[s].name}</span>
              <ResultHand melds={v.players[s].melds} hand={r.hands[s]} />
            </div>
          ))}
        </div>
      </div>
    </Sheet>
  );
}

/** 结算牌面：副露先杠后碰（组内 sortTiles），最后手牌按引擎排好的原序渲染 */
function ResultHand({ melds, hand }: { melds: DKG.DkgMeld[]; hand: Tile[] }) {
  const groups = (['kong', 'pung'] as const)
    .map((type) => ({ type, melds: melds.filter((m) => m.type === type) }))
    .filter((g) => g.melds.length > 0);
  return (
    <div className="dkg-res-hand__tiles">
      {groups.map((g) => (
        <div key={g.type} className="dkg-res-hand__group">
          <span className="dkg-res-hand__tag">{g.type === 'kong' ? '杠' : '碰'}</span>
          {g.melds.map((m, i) => (
            <div key={i} className="dkg-res-hand__meld">
              {mj.sortTiles(m.tiles).map((t) => (
                <MahjongTile key={t.id} tile={t} w="var(--rw)" />
              ))}
            </div>
          ))}
        </div>
      ))}
      {hand.length > 0 && (
        <div className="dkg-res-hand__group">
          {groups.length > 0 && <span className="dkg-res-hand__tag">手</span>}
          {hand.map((t) => (
            <MahjongTile key={t.id} tile={t} w="var(--rw)" />
          ))}
        </div>
      )}
    </div>
  );
}

/** 账目：默认展开，按「输家 → 赢家」聚合合计，副行列各条款来源金额 */
function Ledger({ r, ctl }: { r: DKG.DkgRoundResult; ctl: Ctl }) {
  const groups = useMemo(() => {
    const m = new Map<
      string,
      {
        from: number;
        to: number;
        total: number;
        parts: { clause: DKG.PayClause; amount: number }[];
      }
    >();
    for (const e of r.ledger) {
      const key = `${e.from}-${e.to}`;
      let g = m.get(key);
      if (!g) {
        g = { from: e.from, to: e.to, total: 0, parts: [] };
        m.set(key, g);
      }
      g.total += e.amount;
      const part = g.parts.find((x) => x.clause === e.clause);
      if (part) part.amount += e.amount;
      else g.parts.push({ clause: e.clause, amount: e.amount });
    }
    return [...m.values()].sort((a, b) => b.total - a.total);
  }, [r.ledger]);
  return (
    <details className="dkg-ledger" open>
      <summary>
        账目明细（{groups.length} 项 · {r.ledger.length} 条）
      </summary>
      <ul>
        {groups.map((g) => (
          <li key={`${g.from}-${g.to}`}>
            <div className="dkg-ledger__flow">
              <span className="dkg-ledger__role is-lose">输</span>
              {ctl.players[g.from].name}
              <i className="dkg-ledger__arrow">→</i>
              <span className="dkg-ledger__role is-win">赢</span>
              {ctl.players[g.to].name}
            </div>
            <div className="dkg-ledger__parts">
              {g.parts.map((p) => (
                <span key={p.clause} className="dkg-ledger__part">
                  {dkg.CLAUSE_NAME[p.clause]}
                  {/* 单一来源时不再重复金额，避免与右侧合计读成两个数 */}
                  {g.parts.length > 1 && <b className="num">{p.amount}</b>}
                </span>
              ))}
            </div>
            <b className="num dkg-ledger__total">{g.total}</b>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** 单家分数：自摸按付家人数展开成总进分（`points × payers`），点炮恒为单家分 */
function ScoreAmount({ score }: { score: DKG.WinScore }) {
  if (score.payers > 1) {
    return (
      <>
        <b className="num">{score.points}</b> 分 × {score.payers} 家 ={' '}
        <b className="num">{score.points * score.payers}</b> 分
      </>
    );
  }
  return (
    <>
      <b className="num">{score.points}</b> 分
    </>
  );
}

function statusOf(r: DKG.DkgRoundResult, s: number) {
  const w = r.wins.find((x) => x.seat === s);
  if (w) {
    const how = w.viaQing ? '请胡' : w.fromQing ? '接请' : w.selfDrawn ? '自摸' : '点炮';
    return (
      <>
        <WinOrder win={w} sameGroup={r.wins.filter((x) => x.group === w.group).length} />{' '}
        <span className="mini-tag">{how}</span> {w.score.fanRaw} 番 ·{' '}
        <ScoreAmount score={w.score} />
      </>
    );
  }
  const t = r.ting.find((x) => x.seat === s);
  if (t) {
    return (
      <span className="mini-tag is-plain">
        听 {mj.kindName(t.kind)} · {t.fan} 番起
      </span>
    );
  }
  if (r.notReady.includes(s)) return <span className="mini-tag is-plain">未听</span>;
  return null;
}

/**
 * 胡牌顺序标记。
 * 引擎已按 group 升序排好（flow.ts:712），`group` 从 1 起（`++state.groups`），
 * 同一 group 即一炮多响：并列同号并注明「一炮多响」，不按数组下标排成「第 1 胡 / 第 2 胡」。
 */
function WinOrder({ win, sameGroup }: { win: DKG.DkgWin; sameGroup: number }) {
  return (
    <span className="mini-tag is-order" title={`第 ${win.group} 组和牌`}>
      第 {win.group} 胡{sameGroup > 1 ? ' · 一炮多响' : ''}
    </span>
  );
}

/** 单家和牌的番型拆解：基础牌型 / 加番项 / 接请单列 / 封顶与分数 */
function WinDetail({ win, ctl, sameGroup }: { win: DKG.DkgWin; ctl: Ctl; sameGroup: number }) {
  const s = win.score;
  const base = s.items.filter((it) => BASE_IDS.has(it.id));
  const add = s.items.filter((it) => ADD_IDS.has(it.id) && it.id !== 'jieqing');
  const jie = s.items.find((it) => it.id === 'jieqing');
  const how = win.viaQing ? '请胡' : win.fromQing ? '接请' : win.selfDrawn ? '自摸' : '点炮';
  const sum = (items: DKG.FanItem[]) => items.reduce((a, b) => a + b.fan, 0);
  return (
    <div className={`dkg-detail ${win.seat === ctl.seat ? 'is-me' : ''}`}>
      <div className="dkg-detail__head">
        <Avatar name={ctl.players[win.seat].name} avatar={ctl.players[win.seat].avatar} size={24} />
        <b>{ctl.players[win.seat].name}</b>
        <WinOrder win={win} sameGroup={sameGroup} />
        <span className="mini-tag">{how}</span>
        <MahjongTile tile={win.tile} w="var(--rw)" />
        {win.from !== null && <small>{ctl.players[win.from].name} 放炮</small>}
      </div>
      <div className="dkg-detail__row">
        <span>基础牌型</span>
        <div className="dkg-detail__chips">
          {base.map((it, i) => (
            <FanChip key={i} item={it} />
          ))}
        </div>
        <b className="num">+{sum(base)}</b>
      </div>
      {add.length > 0 && (
        <div className="dkg-detail__row">
          <span>加番项</span>
          <div className="dkg-detail__chips">
            {add.map((it, i) => (
              <FanChip key={i} item={it} />
            ))}
          </div>
          <b className="num">+{sum(add)}</b>
        </div>
      )}
      {jie && (
        <div className="dkg-detail__row is-jie">
          <span>接请</span>
          <div className="dkg-detail__chips">
            <FanChip item={jie} />
          </div>
          <b className="num">+{jie.fan}</b>
        </div>
      )}
      <div className="dkg-detail__total">
        <span>
          合计 <b className="num">{s.fanRaw}</b> 番
        </span>
        {s.fanCharged !== s.fanRaw && (
          <span>
            封顶 <b className="num">{s.fanCharged}</b> 番
          </span>
        )}
        <span>
          2<sup>{s.fanCharged}</sup> = <ScoreAmount score={s} />
        </span>
      </div>
    </div>
  );
}

/** 查叫：听牌 / 未听 + 查叫与晒太阳赔付明细 */
function Chajiao({ r, ctl }: { r: DKG.DkgRoundResult; ctl: Ctl }) {
  const tax = r.ledger.filter((e) => e.clause === 'tax.chajiao');
  const sun = r.ledger.filter((e) => e.clause === 'tax.sunshine');
  if (!r.ting.length && !r.notReady.length) return null;
  return (
    <div className="dkg-chajiao">
      <h4>查叫</h4>
      <div className="dkg-chajiao__row is-ting">
        <span>听牌</span>
        {r.ting.length ? (
          <ul className="dkg-chajiao__ting">
            {r.ting.map((t) => {
              // 旧快照可能缺 items：兜底成空数组，只显示番数与「—」
              const items = t.items ?? [];
              return (
                <li key={t.seat}>
                  <b className="dkg-chajiao__who">{ctl.players[t.seat].name}</b>
                  <small>
                    听 {mj.kindName(t.kind)} · {t.fan} 番起
                  </small>
                  <span className="dkg-chajiao__min">最小番型</span>
                  <span className="dkg-chajiao__fans">
                    {items.length ? items.map((it, i) => <FanChip key={i} item={it} />) : '—'}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          '无'
        )}
      </div>
      <div className="dkg-chajiao__row">
        <span>未听</span>
        {r.notReady.length ? r.notReady.map((s) => ctl.players[s].name).join('、') : '无'}
      </div>
      {(tax.length > 0 || sun.length > 0) && (
        <ul className="dkg-chajiao__list">
          {[...tax, ...sun].map((e, i) => (
            <li key={i}>
              <span>{dkg.CLAUSE_NAME[e.clause]}</span>
              <i className="dkg-ledger__role is-lose">输</i>
              {ctl.players[e.from].name}
              <i className="dkg-ledger__arrow">→</i>
              <i className="dkg-ledger__role is-win">赢</i>
              {ctl.players[e.to].name}
              <b className="num">{e.amount}</b>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
