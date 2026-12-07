import type { dkg } from '@park/engine';
import type { GameController } from '../../lib/controller';
import './dkg.css';

type Ctl = GameController<dkg.DkgView, dkg.DkgAction>;

/**
 * 崇州断卡钩牌桌（占位）：S7 会补齐完整的桌面、手牌与四个声明窗口。
 * 当前版本引擎已可完成整局（电脑代打），界面先展示基本局面。
 */
export default function DkgBoard({ ctl }: { ctl: Ctl }) {
  const v = ctl.view;
  const me = ctl.seat;
  return (
    <div className="dkg">
      <div className="dkg__card">
        <h2 className="dkg__title">崇州断卡钩</h2>
        <p className="dkg__text">
          只打条、筒七十二张，卡、钩、幺九都能翻番。牌桌界面正在制作中，可以先让电脑代打观战。
        </p>
        {v ? (
          <ul className="dkg__stats">
            <li>
              第 <b className="num">{v.round}</b> 盘 · 牌墙 <b className="num">{v.wallCount}</b> 张
            </li>
            <li>
              你的手牌 <b className="num">{v.hand.length}</b> 张{me === null ? '（观战）' : ''}
            </li>
            <li>
              封顶{' '}
              <b className="num">{v.options.fanCap === 0 ? '不限' : `${v.options.fanCap} 番`}</b>
            </li>
          </ul>
        ) : null}
      </div>
    </div>
  );
}
