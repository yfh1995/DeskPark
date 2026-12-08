/**
 * 服务端管理 CLI（用户明确要求「服务器上手动建号 + 邀请码」）。
 *
 *   npm run auth:admin -w @park/server -- user:add <username> <displayName>
 *   npm run auth:admin -w @park/server -- user:disable <username>
 *   npm run auth:admin -w @park/server -- user:enable <username>
 *   npm run auth:admin -w @park/server -- user:list
 *   npm run auth:admin -w @park/server -- user:passwd <username>
 *   npm run auth:admin -w @park/server -- invite:new <count> [--days N]
 *   npm run auth:admin -w @park/server -- invite:list
 *
 * 密码只从 NEW_PASSWORD 环境变量或 stdin 读，**不接受命令行参数**（避免进 shell 历史），
 * 且无论成功失败都不回显密码。
 */

import {
  DAY_MS,
  createInvites,
  createFileStore,
  createUser,
  hashPassword,
  normalizeUsername,
  setDisabled,
  validatePassword,
  type Invite,
  type User,
} from '@park/auth';

import { resolveAuthDataDir } from './config';

/** 会改 auth.json 的命令：跑完提示运维「重启服务才生效」。 */
const WRITE_COMMANDS = new Set([
  'user:add',
  'user:disable',
  'user:enable',
  'user:passwd',
  'invite:new',
]);

const USAGE = `闲亭账号管理

用法：npm run auth:admin -w @park/server -- <命令> [参数]

命令：
  user:add <username> <displayName>   新建账号（密码走 NEW_PASSWORD 或 stdin）
  user:disable <username>             禁用账号（下次请求/握手即被拒）
  user:enable <username>              启用账号
  user:list                           列出全部账号
  user:passwd <username>              重设密码（吊销该账号全部会话）
  invite:new <count> [--days N]       生成邀请码，--days 指定有效天数
  invite:list                         列出邀请码

密码输入：优先读环境变量 NEW_PASSWORD，其次在终端里隐藏输入（不显示字符），
非交互环境（管道）则读 stdin 第一行。密码不会写进命令行，也不会被回显。`;

function fail(message: string, code = 1): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function readAllStdin(): Promise<string> {
  return (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin as AsyncIterable<Buffer | string>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    }
    return Buffer.concat(chunks).toString('utf8');
  })();
}

/** 终端隐藏输入：只回显 *，不显示真实字符。 */
function readMasked(prompt: string): Promise<string> {
  const stdin = process.stdin;
  return new Promise<string>((resolve, reject) => {
    process.stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          process.stdout.write('\n');
          stop();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          process.stdout.write('\n');
          stop();
          reject(new Error('已取消'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        value += ch;
        process.stdout.write('*');
      }
    };
    const stop = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
    };
    stdin.on('data', onData);
  });
}

async function readPassword(): Promise<string> {
  const fromEnv = process.env.NEW_PASSWORD;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;

  if (process.stdin.isTTY) {
    const first = await readMasked('新密码: ');
    const second = await readMasked('再输一次: ');
    if (first !== second) fail('两次输入的密码不一致');
    return first;
  }

  const text = await readAllStdin();
  const line = text.split('\n')[0] ?? '';
  return line.replace(/\r$/, '');
}

function findUser(users: User[], name: string): User {
  const wanted = normalizeUsername(name);
  const found = users.find((user) => user.username === wanted);
  if (found === undefined) fail(`找不到账号：${wanted}`);
  return found;
}

function formatTime(ms: number): string {
  if (ms <= 0) return '-';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

function printUsers(users: User[]): void {
  if (users.length === 0) {
    process.stdout.write('（还没有账号）\n');
    return;
  }
  process.stdout.write('用户名            显示名            角色    状态  最后登录\n');
  for (const user of [...users].sort((a, b) => a.username.localeCompare(b.username))) {
    const name = user.username.padEnd(16, ' ');
    // 中文字符按码点补齐，避免列错位
    const pad = 18 - Array.from(user.displayName).length;
    const display = user.displayName + ' '.repeat(Math.max(0, pad));
    const role = user.role.padEnd(6, ' ');
    const state = user.disabled ? '已禁用' : '正常';
    process.stdout.write(`${name} ${display} ${role} ${state}  ${formatTime(user.lastLoginAt)}\n`);
  }
}

function printInvites(invites: Invite[]): void {
  if (invites.length === 0) {
    process.stdout.write('（还没有邀请码）\n');
    return;
  }
  process.stdout.write('邀请码    状态    过期时间\n');
  for (const invite of invites) {
    const state = invite.usedBy !== undefined ? '已使用' : '未使用';
    process.stdout.write(`${invite.code}  ${state}  ${formatTime(invite.expiresAt ?? 0)}\n`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const dataDir = resolveAuthDataDir();
  const store = createFileStore(dataDir);
  await store.load();
  process.stdout.write(`数据文件：${store.file}\n`);
  // 运行中的服务在启动时把 auth.json 读进内存，改动要重启服务才生效——提前说清楚，
  // 免得运维以为「建了号却登不上」是 bug。
  if (WRITE_COMMANDS.has(command)) {
    process.stdout.write(
      '提示：若服务正在运行，改动需重启服务后生效（服务启动时加载一次快照）。\n',
    );
  }

  const now = Date.now();

  switch (command) {
    case 'user:add': {
      const username = args[1];
      const displayName = args[2];
      if (username === undefined || displayName === undefined) {
        fail('用法：user:add <username> <displayName>', 2);
      }
      const password = await readPassword();
      const created = await createUser({ username, displayName, password, role: 'member' }, now);
      if (!created.ok) fail(`创建失败：${created.reason}`);
      const user = created.value;
      // 查重与落库放在同一个事务里：并发建号只有一个能成
      try {
        await store.withLock((tx) => {
          if (tx.getUserByName(user.username) !== undefined) {
            throw new Error(`用户名已被占用：${user.username}`);
          }
          tx.upsertUser(user);
        });
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
      process.stdout.write(`已创建账号 ${user.username}（显示名 ${user.displayName}）\n`);
      return;
    }

    case 'user:disable':
    case 'user:enable': {
      const username = args[1];
      if (username === undefined) fail(`用法：${command} <username>`, 2);
      const user = findUser(store.listUsers(), username);
      const disabled = command === 'user:disable';
      if (user.disabled === disabled) {
        process.stdout.write(`账号 ${user.username} 已经是${disabled ? '禁用' : '正常'}状态\n`);
        return;
      }
      await setDisabled(store, user, disabled);
      process.stdout.write(`已${disabled ? '禁用' : '启用'}账号 ${user.username}\n`);
      return;
    }

    case 'user:list': {
      printUsers(store.listUsers());
      return;
    }

    case 'user:passwd': {
      const username = args[1];
      if (username === undefined) fail('用法：user:passwd <username>', 2);
      const user = findUser(store.listUsers(), username);
      const password = await readPassword();
      const check = validatePassword(password, user.username);
      if (!check.ok) fail(`密码不合法：${check.reason}`);
      const next: User = { ...user, pw: await hashPassword(check.value) };
      // 改密 + 吊销全部会话在同一个事务里落盘
      await store.withLock((tx) => {
        tx.upsertUser(next);
        tx.deleteSessionsOf(user.id);
      });
      process.stdout.write(`已重设 ${user.username} 的密码，该账号原有会话全部失效\n`);
      return;
    }

    case 'invite:new': {
      const count = Number(args[1]);
      if (!Number.isInteger(count) || count <= 0) fail('用法：invite:new <count> [--days N]', 2);
      const daysIndex = args.indexOf('--days');
      let expiresAt: number | undefined;
      if (daysIndex >= 0) {
        const days = Number(args[daysIndex + 1]);
        if (!Number.isFinite(days) || days <= 0) fail('--days 需要一个正数', 2);
        expiresAt = now + days * DAY_MS;
      }
      const invites = createInvites(count, now, expiresAt === undefined ? {} : { expiresAt });
      await store.withLock((tx) => {
        for (const invite of invites) tx.upsertInvite(invite);
      });
      process.stdout.write(`已生成 ${invites.length} 个邀请码：\n`);
      for (const invite of invites) process.stdout.write(`  ${invite.code}\n`);
      return;
    }

    case 'invite:list': {
      printInvites(store.listInvites());
      return;
    }

    default:
      fail(`未知命令：${command}\n\n${USAGE}`, 2);
  }
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});
