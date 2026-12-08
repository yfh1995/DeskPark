// 将服务器及其依赖（含引擎、协议、账号、ws）打包为单文件，部署时无需 node_modules。
// 管理 CLI 单独打一个产物：容器里只有运行依赖时也能建号/发邀请码。
import { build } from 'esbuild';

const shared = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  // ws 的可选原生加速依赖，不存在时会自动降级
  external: ['bufferutil', 'utf-8-validate'],
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: 'info',
};

await build({ ...shared, entryPoints: ['src/main.ts'], outfile: 'dist/main.js' });
await build({ ...shared, entryPoints: ['src/auth/cli.ts'], outfile: 'dist/auth-cli.js' });
