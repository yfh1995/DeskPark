import { describe, expect, it } from 'vitest';
import { dkg as dk, dkgGame as def, mj } from '../src';

function setup(players: number, seed = 7, options = def.defaultOptions) {
  return def.setup({
    players: Array.from({ length: players }, (_, i) => ({ name: `P${i + 1}`, isBot: true })),
    options,
    seed,
  });
}

describe('dkg 牌库与发牌', () => {
  it('72 张，只有条、筒，每种恰 4 张', () => {
    const tiles = dk.createDkgTiles();
    expect(tiles).toHaveLength(72);
    expect(new Set(tiles.map((t) => t.suit))).toEqual(new Set(['tiao', 'tong']));
    const counts = mj.countKinds(tiles);
    for (let k = 0; k < mj.KINDS; k++) {
      if (k < 9) expect(counts[k]).toBe(0);
      else expect(counts[k]).toBe(4);
    }
  });

  it('4 人局：庄 11 张、其余 10 张，牌墙 31 张', () => {
    const state = setup(4);
    expect(state.players).toHaveLength(4);
    expect(state.players[state.dealer].hand).toHaveLength(11);
    state.players.forEach((p, s) => {
      if (s !== state.dealer) expect(p.hand).toHaveLength(10);
    });
    expect(state.wall).toHaveLength(31);
  });

  it('3 人局同样用 72 张：庄 11、其余 10，牌墙 41 张', () => {
    const state = setup(3);
    expect(state.players).toHaveLength(3);
    expect(state.players[state.dealer].hand).toHaveLength(11);
    expect(state.wall).toHaveLength(41);
    const all = [
      ...state.wall,
      ...state.players.flatMap((p) => p.hand),
    ];
    expect(all).toHaveLength(72);
  });
});
