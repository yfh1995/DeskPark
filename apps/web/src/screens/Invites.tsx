import { ArrowLeft, Copy, Plus, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, IconButton, toast } from '../components/ui';
import {
  AccountApiError,
  generateInvites,
  listInvites,
  type AdminInvite,
  type InviteState,
} from '../lib/account';
import { navigate } from '../lib/router';
import './invites.css';

const STATE_LABEL: Record<InviteState, string> = {
  unused: '未使用',
  used: '已使用',
  expired: '已过期',
};

const MAX_BATCH = 50;

function formatTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '-';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function describeError(error: unknown): string {
  if (error instanceof AccountApiError) {
    if (error.code === 'forbidden') return '只有 owner 可以管理邀请码';
    if (error.code === 'unauthenticated') return '登录已失效，请重新登录';
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** 复制到剪贴板：明文 HTTP 下 Clipboard API 不可用，退回到 textarea + execCommand。 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续走兜底方案
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

async function copyAndToast(text: string, message: string): Promise<void> {
  const ok = await copyText(text);
  toast(ok ? message : '复制失败，请手动选择文本复制', ok ? 'info' : 'error');
}

export function Invites() {
  const [invites, setInvites] = useState<AdminInvite[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState('1');
  const [days, setDays] = useState('');

  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setInvites(await listInvites());
      setDenied(false);
    } catch (err) {
      setInvites([]);
      setError(describeError(err));
      setDenied(err instanceof AccountApiError && err.code === 'forbidden');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const unused = useMemo(
    () => (invites ?? []).filter((invite) => invite.state === 'unused'),
    [invites],
  );

  const generate = async () => {
    const parsedCount = Number(count);
    if (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > MAX_BATCH) {
      toast(`数量需在 1–${MAX_BATCH} 之间`, 'error');
      return;
    }
    let parsedDays: number | undefined;
    if (days.trim() !== '') {
      const value = Number(days);
      if (!Number.isFinite(value) || value <= 0) {
        toast('有效天数需为正数', 'error');
        return;
      }
      parsedDays = value;
    }

    setBusy(true);
    setError(null);
    try {
      const created = await generateInvites(parsedCount, parsedDays);
      toast(`已生成 ${created.length} 个邀请码`);
      await load(); // 生成后自动刷新列表（以服务端为准）
    } catch (err) {
      setError(describeError(err));
      toast(describeError(err), 'error');
      setBusy(false);
    }
  };

  const copyAllUnused = () => {
    if (unused.length === 0) return;
    void copyAndToast(
      unused.map((invite) => invite.code).join('\n'),
      `已复制 ${unused.length} 个未使用邀请码`,
    );
  };

  return (
    <div className="invites">
      <header className="invites__top">
        <IconButton label="返回首页" onClick={() => navigate('/')}>
          <ArrowLeft size={19} />
        </IconButton>
        <div className="invites__heading">
          <h1>邀请管理</h1>
          <p>生成邀请码，发给要加入闲亭的朋友。</p>
        </div>
        <IconButton label="刷新" onClick={() => void load()}>
          <RefreshCw size={18} />
        </IconButton>
      </header>

      {!denied && (
        <section className="invites__card">
          <div className="invites__form">
            <label className="invites__field">
              <span>数量</span>
              <input
                type="number"
                min={1}
                max={MAX_BATCH}
                inputMode="numeric"
                value={count}
                onChange={(e) => setCount(e.target.value)}
              />
            </label>
            <label className="invites__field">
              <span>有效天数</span>
              <input
                type="number"
                min={1}
                inputMode="numeric"
                placeholder="留空永久"
                value={days}
                onChange={(e) => setDays(e.target.value)}
              />
            </label>
            <Button variant="primary" onClick={() => void generate()} disabled={busy}>
              <Plus size={15} /> 生成
            </Button>
          </div>
          <div className="invites__actions">
            <span className="invites__count">
              未使用 {unused.length} / 共 {invites?.length ?? 0}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={copyAllUnused}
              disabled={unused.length === 0}
            >
              <Copy size={14} /> 复制全部未使用
            </Button>
          </div>
        </section>
      )}

      {error !== null && <p className="invites__error">{error}</p>}

      {invites === null && <p className="invites__hint">正在加载…</p>}

      {invites !== null && invites.length === 0 && error === null && (
        <p className="invites__hint">还没有邀请码，点「生成」创建第一批。</p>
      )}

      {invites !== null && invites.length > 0 && (
        <ul className="invites__list">
          {invites.map((invite) => (
            <li key={invite.code} className={`invites__item is-${invite.state}`}>
              <div className="invites__row">
                <code className="invites__code">{invite.code}</code>
                <span className={`invites__badge is-${invite.state}`}>
                  {STATE_LABEL[invite.state]}
                </span>
              </div>
              <div className="invites__meta">
                <span>创建 {formatTime(invite.createdAt)}</span>
                <span>
                  {invite.expiresAt === undefined
                    ? '永久有效'
                    : `至 ${formatTime(invite.expiresAt)}`}
                </span>
                {invite.usedBy !== undefined && <span>使用人 {invite.usedBy}</span>}
              </div>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`复制邀请码 ${invite.code}`}
                onClick={() => void copyAndToast(invite.code, '邀请码已复制')}
              >
                <Copy size={14} /> 复制
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
