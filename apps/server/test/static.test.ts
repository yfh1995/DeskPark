import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startServer } from '../src/server';

type Srv = ReturnType<typeof startServer>;

let server: Srv;
let base = '';
let staticDir = '';

/** 假的静态产物：验证的是扩展名 → content-type 的映射，与文件真实内容无关。 */
const FIXTURES: { path: string; body: string }[] = [
  { path: 'index.html', body: '<!doctype html><div id="root"></div>' },
  { path: 'assets/app.js', body: 'console.log("spa")' },
  { path: 'assets/app.css', body: '.a{color:red}' },
  { path: 'icon.svg', body: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' },
  // 语音播报包（#39）引入的真实资源类型
  { path: 'audio/tiao1.mp3', body: 'ID3\u0004fake-mp3-payload' },
  { path: 'audio/x.mp3', body: 'ID3 fake x-mp3 payload' },
  { path: 'audio/voice.ogg', body: 'OggS fake' },
  { path: 'audio/voice.wav', body: 'RIFF fake' },
  { path: 'audio/voice.m4a', body: 'fake-m4a' },
  // 未命中 MIME 表的扩展名，必须保持原有回落行为
  { path: 'audio/raw.dat', body: 'unknown-ext' },
];

beforeAll(async () => {
  staticDir = await mkdtemp(join(tmpdir(), 'park-static-mime-'));
  await mkdir(join(staticDir, 'assets'), { recursive: true });
  await mkdir(join(staticDir, 'audio'), { recursive: true });
  for (const f of FIXTURES) {
    await writeFile(join(staticDir, f.path), f.body, 'utf8');
  }
  server = startServer({ port: 0, host: '127.0.0.1', staticDir, auth: { mode: 'off' } });
  base = `http://127.0.0.1:${await server.ready}`;
});

afterAll(async () => {
  await server?.close();
});

async function get(path: string): Promise<Response> {
  return fetch(`${base}${path}`);
}

describe('静态资源 MIME 映射', () => {
  it('音频按扩展名回真实 audio/* 类型（.mp3 → audio/mpeg）', async () => {
    const cases: [string, string][] = [
      ['/audio/x.mp3', 'audio/mpeg'],
      ['/audio/tiao1.mp3', 'audio/mpeg'],
      ['/audio/voice.ogg', 'audio/ogg'],
      ['/audio/voice.wav', 'audio/wav'],
      ['/audio/voice.m4a', 'audio/mp4'],
    ];
    for (const [path, type] of cases) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toBe(type);
      // 内容确实原样送出，说明只是类型补全，没有改动读取逻辑
      expect(await res.text(), path).toContain('fake');
    }
  });

  it('mp3 响应体与 fixture 字节一致', async () => {
    const res = await get('/audio/tiao1.mp3');
    const expected = FIXTURES.find((f) => f.path === 'audio/tiao1.mp3')?.body;
    expect(await res.text()).toBe(expected);
  });

  it('未命中 MIME 表的未知扩展仍回落 application/octet-stream', async () => {
    const res = await get('/audio/raw.dat');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(await res.text()).toBe('unknown-ext');
  });

  it('已有静态资源类型不受影响（html/js/css/svg）', async () => {
    const cases: [string, string][] = [
      ['/', 'text/html; charset=utf-8'],
      ['/assets/app.js', 'text/javascript; charset=utf-8'],
      ['/assets/app.css', 'text/css; charset=utf-8'],
      ['/icon.svg', 'image/svg+xml'],
    ];
    for (const [path, type] of cases) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toBe(type);
    }
  });

  it('音频不属于 assets/，缓存策略保持 no-cache（与既有非指纹资源一致）', async () => {
    const res = await get('/audio/tiao1.mp3');
    expect(res.headers.get('cache-control')).toBe('no-cache');
  });
});
