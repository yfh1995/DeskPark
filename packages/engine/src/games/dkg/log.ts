import { kindName, tileName } from '../../mahjong/tiles';
import { describeScore } from './scoring';
import type { DkgEvent, DkgRoundResult, DkgWin, PayClause } from './types';

/**
 * 出牌记录与结算文案：只输出公开信息（牌河、副露、和牌、分数），
 * 绝不包含任何人的暗手。
 */

export const CLAUSE_NAME: Record<PayClause, string> = {
  'pay.zimo': '自摸',
  'pay.dianpao': '点炮',
  'pay.qing': '请胡',
  'pay.hujiao_zhuanyi': '呼叫转移',
  'kong.an': '暗杠',
  'kong.zhi': '直杠',
  'kong.ba': '补杠',
  'tax.chajiao': '查叫',
  'tax.sunshine': '晒太阳',
};

const KONG_LABEL = { an: '暗杠', zhi: '直杠', ba: '补杠' } as const;

/** 牌名后缀；旧事件缺 kind 时留空，只显示动作，绝不输出 NaN/undefined */
function kindSuffix(kind: number | undefined): string {
  return typeof kind === 'number' ? ` ${kindName(kind)}` : '';
}

/** 出牌记录的单条文案 */
export function eventText(e: DkgEvent): string {
  const who = `${e.seat + 1} 号位`;
  switch (e.type) {
    case 'discard':
      return `${who}打出${kindSuffix(e.kind)}`;
    case 'peng':
      return `${who}碰${kindSuffix(e.kind)}`;
    case 'gang':
      return `${who}${KONG_LABEL[e.kongType ?? 'an']}${kindSuffix(e.kind)}`;
    case 'hu':
      return `${who}胡牌${e.from !== null && e.from !== undefined ? `（${e.from + 1} 号位点炮）` : ''}`;
    case 'zimo':
      return `${who}自摸`;
    case 'rob':
      return `${who}抢杠胡（${(e.from ?? 0) + 1} 号位）`;
    case 'qing':
      return `${who}请胡`;
    case 'bao':
      return e.declare ? `${who}报胡` : `${who}不报胡`;
    default:
      return '';
  }
}

export function logLines(events: readonly DkgEvent[]): string[] {
  return events.map(eventText).filter((t) => t.length > 0);
}

/** 单家和牌文案：番型拆解 + 分数（接请会单列成一项） */
export function describeWin(w: DkgWin): string {
  const how = w.viaQing ? '请胡' : w.fromQing ? '接请' : w.selfDrawn ? '自摸' : '点炮';
  return `${w.seat + 1} 号位${how} ${tileName(w.tile)}：${describeScore(w.score)}`;
}

/** 一盘结束的结算文案 */
export function describeResult(r: DkgRoundResult): string[] {
  const out: string[] = [];
  out.push(r.reason === 'last' ? '血战结束：只剩一家未胡。' : '牌墙摸完，流局结算。');
  for (const w of r.wins) out.push(describeWin(w));
  if (r.ting.length > 0) {
    out.push(
      `听牌：${r.ting.map((t) => `${t.seat + 1} 号位听 ${kindName(t.kind)}（${t.fan} 番起）`).join('、')}`,
    );
  }
  if (r.notReady.length > 0) {
    out.push(`未听牌：${r.notReady.map((s) => `${s + 1} 号位`).join('、')}`);
  }
  const totals = r.deltas.map((d, s) => `${s + 1} 号位 ${d > 0 ? '+' : ''}${d}`).join(' · ');
  out.push(`本盘得失：${totals}`);
  return out;
}
