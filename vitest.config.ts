import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/server/test/**/*.test.ts'],
    // 整局模拟（川麻、掼蛋等）单跑约 20s；默认并行时多个 worker 在 4 核小内存机上互相挤压，
    // 耗时可能抖动 2~3 倍，30s 会造成与代码无关的假超时，故放宽到 120s 留足余量。
    testTimeout: 120_000,
  },
});
