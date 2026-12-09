import { useSyncExternalStore } from 'react';
import { AVATARS } from '@park/protocol';
import { randomToken, storage } from './platform';

/** 极简的可订阅存储（无需额外状态库），带本地持久化。 */
export function createStore<T extends object>(key: string, initial: T) {
  let value: T = { ...initial, ...storage.get<Partial<T>>(key, {}) };
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(patch: Partial<T>) {
      value = { ...value, ...patch };
      storage.set(key, value);
      listeners.forEach((l) => l());
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    use(): T {
      return useSyncExternalStore(this.subscribe, this.get, this.get);
    },
  };
}

export type FeltTheme = 'jade' | 'indigo' | 'wine' | 'graphite';
export type ColorTheme = 'system' | 'light' | 'dark';
/** 语音播报档位：off 关闭 / key 只播碰杠胡类 / all 连出牌也播 */
export type SpeechMode = 'off' | 'key' | 'all';
/** 语速三档（1.0 为原速，语音听感上 1.15 才接近自然语速） */
export type SpeechRate = 0.9 | 1.15 | 1.4;
/** 音量三档：轻 / 中 / 响 */
export type SpeechVolume = 'low' | 'mid' | 'high';

export interface Settings {
  felt: FeltTheme;
  fourColor: boolean;
  sound: boolean;
  theme: ColorTheme;
  cardCounter: boolean;
  /** 虚拟形象模式：牌桌上所有人（包括电脑）以全身像素立绘显示 */
  figures: boolean;
  /** 语音播报（牌桌上的「碰 / 杠 / 胡」念牌名） */
  speech: SpeechMode;
  speechRate: SpeechRate;
  speechVolume: SpeechVolume;
}

export const settings = createStore<Settings>('park.settings', {
  felt: 'jade',
  fourColor: false,
  sound: true,
  theme: 'system',
  cardCounter: true,
  figures: false,
  speech: 'all',
  speechRate: 1.15,
  speechVolume: 'mid',
});

const NAMES = [
  '清风',
  '明月',
  '青竹',
  '远山',
  '听雨',
  '南风',
  '初雪',
  '星河',
  '晚舟',
  '白露',
  '松间',
  '小满',
];

export interface Profile {
  name: string;
  token: string;
  /** 形象 id：像素形象 id（虚拟形象模式下显示为对应的全身像），或额外虚拟角色的 vc:<id> */
  avatar: string;
  /** 旧版字段，仅用于迁移 */
  avatarMode?: 'pixel' | 'character';
}

export const profile = createStore<Profile>('park.profile', {
  name: NAMES[Math.floor(Math.random() * NAMES.length)],
  token: randomToken(),
  avatar: AVATARS[Math.floor(Math.random() * AVATARS.length)].id,
});
// 首次访问时把随机生成的身份写入本地
profile.set({});

/** 上次使用的各玩法设置 */
export const lastSetup = createStore<
  Record<string, { players: number; options: Record<string, unknown> }>
>('park.lastSetup', {});

/** 最近进入过的联机房间（用于首页「回到房间」；房间解散后清除） */
export interface LastRoom {
  code: string;
  gameId: string;
  /** 进入时间（毫秒） */
  at: number;
}

export const lastRoom = createStore<{ value: LastRoom | null }>('park.lastRoom', { value: null });

// 旧版本把「虚拟角色」当作头像模式存在 profile 里，迁移为显示设置
if (profile.get().avatarMode === 'character') {
  settings.set({ figures: true });
}
if (profile.get().avatarMode) profile.set({ avatarMode: undefined });
