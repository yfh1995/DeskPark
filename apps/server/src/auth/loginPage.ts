/**
 * 服务端渲染的极简登录页。
 *
 * 约束（用户明确要求）：
 * - 单个 HTML、内联样式，不发任何外部请求（无 CDN、无字体、无脚本）；
 * - 渐进增强：表单是普通的 method=post，没有 JS 也能登录；
 * - 暗/亮色跟随系统 prefers-color-scheme；
 * - 注册入口折叠在 details 里，不喧宾夺主。
 */

import type { RegistrationMode } from '@park/auth';

export interface LoginPageOptions {
  mode: RegistrationMode;
  /** 服务端渲染的错误文案（已在此处转义），为空表示首次访问。 */
  error?: string;
}

/** HTML 文本转义：登录页所有插值都必须走这里。 */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f2ea;--card:#fffdf8;--fg:#1f1b16;--muted:#6b6257;--line:#e0d8c8;--accent:#2f6b4f;--accent-fg:#fff;--err:#b3261e;--err-bg:#fdecea}
@media (prefers-color-scheme:dark){:root{--bg:#14140f;--card:#1d1d17;--fg:#f0ece2;--muted:#a49a8a;--line:#33322a;--accent:#63c08d;--accent-fg:#10251a;--err:#ffb4ab;--err-bg:#3a1a17}}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;display:flex;align-items:center;justify-content:center;padding:24px}
main{width:100%;max-width:22rem;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px}
h1{margin:0;font-size:1.35rem;letter-spacing:.08em}
.sub{margin:4px 0 18px;color:var(--muted);font-size:.86rem}
.err{margin:0 0 14px;padding:9px 11px;border-radius:9px;background:var(--err-bg);color:var(--err);font-size:.86rem}
label{display:block;margin-bottom:12px;font-size:.84rem;color:var(--muted)}
input[type=text],input[type=password]{display:block;width:100%;margin-top:6px;padding:10px 11px;border:1px solid var(--line);border-radius:9px;background:transparent;color:var(--fg);font-size:1rem}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
.row{display:flex;align-items:center;gap:8px;color:var(--fg);font-size:.86rem;margin:2px 0 16px}
.row input{margin:0}
button{width:100%;padding:11px;border:0;border-radius:9px;background:var(--accent);color:var(--accent-fg);font-size:.95rem;font-weight:600;cursor:pointer}
button:hover{filter:brightness(1.06)}
details{margin-top:18px;border-top:1px solid var(--line);padding-top:12px}
summary{cursor:pointer;color:var(--muted);font-size:.86rem}
details form{margin-top:14px}
.hint{margin:12px 0 0;color:var(--muted);font-size:.78rem}
footer{margin-top:16px;color:var(--muted);font-size:.74rem;text-align:center}
`.trim();

function errorBlock(error?: string): string {
  if (typeof error !== 'string' || error.length === 0) return '';
  return `<p class="err" role="alert">${escapeHtml(error)}</p>`;
}

function registerBlock(mode: RegistrationMode): string {
  if (mode === 'closed') return '';

  const invite =
    mode === 'invite'
      ? `<label>邀请码<input type="text" name="inviteCode" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="24" required></label>`
      : '';

  const hint =
    mode === 'invite'
      ? '邀请码由管理员在服务器上发放，一次性使用。'
      : '当前开放注册，注册后即可直接登录。';

  return `<details>
<summary>有邀请码？在此注册</summary>
<form method="post" action="/api/auth/register">
<label>用户名<input type="text" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="20" required></label>
<label>密码<input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="128" required></label>
<label>牌桌昵称（可选）<input type="text" name="displayName" autocomplete="nickname" maxlength="20"></label>
${invite}
<button type="submit">注册并登录</button>
<p class="hint">${hint}</p>
</form>
</details>`;
}

export function renderLoginPage(opts: LoginPageOptions): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="dark light">
<title>闲亭 · 登录</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>闲亭</h1>
<p class="sub">登录后开始对局</p>
${errorBlock(opts.error)}
<form method="post" action="/api/auth/login">
<label>用户名<input type="text" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="20" required autofocus></label>
<label>密码<input type="password" name="password" autocomplete="current-password" minlength="8" maxlength="128" required></label>
<label class="row"><input type="checkbox" name="remember" value="1" checked>记住我（7 天内免登录，最长 30 天）</label>
<button type="submit">登录</button>
</form>
${registerBlock(opts.mode)}
<footer>闲亭 DeskPark · 账号由管理员在服务器上创建</footer>
</main>
</body>
</html>
`;
}
