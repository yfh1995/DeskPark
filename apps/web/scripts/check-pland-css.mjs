#!/usr/bin/env node
/**
 * 门禁：在生产构建产物里守住伪横屏的两条规则。
 *
 * 背景（#45 复审驳回的真实缺陷）：源文件里 `.table.is-pland` 同时写了
 * `translate: -50% -50%` 与 `transform: rotate(90deg)`，vite 8 的 CSS 压缩走
 * lightningcss，会为了把 translate 折进 inset 而把 translate 整条丢掉，
 * 产物里只剩 transform —— 元素跑到屏幕外，iPhone 上点「横屏」是整屏空白。
 * dev server 不压缩，这条缺陷在开发环境完全看不见，所以必须在 dist 上验。
 *
 * 用法：node scripts/check-pland-css.mjs [cssFile]
 * 退出码：0 = 两条规则都完整存活；1 = 缺 translate / 缺 rotate（或被改回 transform）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const file =
  process.argv[2] ??
  (() => {
    const dir = join(here, '..', 'dist', 'assets');
    const hit = readdirSync(dir).find((n) => /^index-.*\.css$/.test(n));
    if (!hit) throw new Error(`dist 里没有 index-*.css，先跑 npm run build -w @park/web`);
    return join(dir, hit);
  })();

const css = readFileSync(file, 'utf8');
/** 取「选择器 → 规则体」的所有匹配（压缩后同一选择器可能分多条） */
const bodies = (re) => [...css.matchAll(re)].map((m) => m[1]);

const checks = [
  { name: '.table.is-pland', re: /\.table\.is-pland\{([^}]*)\}/g, need: ['translate:-50%'] },
  {
    name: ":root[data-rot='pl'] .toasts",
    re: /data-rot=['"]?pl['"]?\]\s*\.toasts\{([^}]*)\}/g,
    need: ['translate:-50%'],
  },
];

let bad = 0;
console.log(`检查 ${file}`);
for (const c of checks) {
  const found = bodies(c.re).filter((b) => c.need.every((n) => b.includes(n)));
  const withRotate = found.filter((b) => /(^|;|\s)rotate:90deg/.test(b));
  const ok = withRotate.length > 0;
  if (!ok) bad++;
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${c.name} 命中 ${found.length} 条 → rotate:90deg 与 ${c.need.join(' / ')} ${ok ? '都在' : '缺失'}`,
  );
  for (const b of found) console.log(`     .${b}`);
  if (!found.length) console.log('     未匹配到任何带 translate 的规则（很可能被压缩器吞掉了）');
}
if (bad) {
  console.error(
    `\n失败：${bad} 条伪横屏规则在产物里不完整 —— 不要把 transform 和 translate 写在同一条规则里。`,
  );
  process.exit(1);
}
console.log('\nOK：伪横屏两条规则在压缩后的产物里完整存活');
