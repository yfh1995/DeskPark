import type { Tile } from '../../mahjong/tiles';
import { createTiles } from '../../mahjong/tiles';

/**
 * 断卡钩牌库：只用条、筒两门，各 1–9 每种 4 张，共 72 张。
 *
 * 复用仓库的牌 id 规范（条 36–71、筒 72–107，kind 9–26），因此 `countKinds`、
 * `standardDecomps` 等公共原语可以直接使用，万子段（kind 0–8）恒为空。
 */

export const DKG_TILE_COUNT = 72;
export const DKG_KIND_FROM = 9;
export const DKG_KIND_TO = 26;

export function createDkgTiles(): Tile[] {
  return createTiles().filter((t) => t.suit !== 'wan');
}

export function isDkgTileKind(kind: number): boolean {
  return kind >= DKG_KIND_FROM && kind <= DKG_KIND_TO;
}
