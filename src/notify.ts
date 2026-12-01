import { WorkerMailer } from 'worker-mailer';
import type { Env, Product, Store } from './types';
import { fmtTaipei, setSetting } from './db';
import { STATUS_LABEL } from './status';

// ---------------- 購買連結 ----------------

export function appDeepLink(p: Product): string | null {
  if (p.store_id === 'momo') return `momo.app://momoshop?status=0&goodsUrl=${encodeURIComponent(p.url + '?')}`;
  if (p.store_id === 'pchome') return `pchome24h://msg/url/?${p.url}`;
  return null;
}

export function goLink(env: Env, p: Product, to: 'app' | 'web'): string {
  const base = (env.PUBLIC_URL || '').replace(/\/$/, '');
  return base ? `${base}/go/${p.id}?to=${to}` : p.url;
}

function esc(s: string | null | undefined): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function money(n: number | null | undefined): string {
  return n == null ? '—' : `NT$${n.toLocaleString('en-US')}`;
}

function layout(title: string, accent: string, inner: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'PingFang TC','Noto Sans TC','Microsoft JhengHei',sans-serif;color:#1d1d1f">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
<div style="font-size:12px;letter-spacing:.12em;color:#86868b;font-weight:600">PS5 STOCK HUNTER</div>
<div style="background:#fff;border-radius:18px;padding:24px;margin-top:10px;border-top:6px solid ${accent}">
<div style="font-size:22px;font-weight:700;line-height:1.3">${esc(title)}</div>
${inner}
</div>
<div style="font-size:12px;color:#86868b;margin-top:14px;line-height:1.6">此信由你的 PS5 STOCK HUNTER 自動寄出。加入購物車不代表保留庫存；最終付款與送出訂單請自行確認。</div>
</div></body></html>`;
}

function row(k: string, v: string): string {
  return `<tr><td style="padding:6px 0;color:#86868b;width:96px;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;font-weight:600">${v}</td></tr>`;
}

function button(href: string, label: string, primary: boolean): string {
  const st = primary
    ? 'background:#0071e3;color:#fff'
    : 'background:#e8e8ed;color:#1d1d1f';
  return `<a href="${esc(href)}" style="display:block;text-align:center;${st};text-decoration:none;font-weight:700;font-size:17px;padding:14px 16px;border-radius:12px;margin-top:10px">${esc(label)}</a>`;
}

export interface Email { subject: string; html: string; text: string }

export function restockEmail(env: Env, p: Product, store: Store, price: number | null, at: number, opts: { kind: 'restock' | 'new_channel'; hunt: boolean; reason: string; status: string }): Email {
  const prefix = opts.hunt ? '【搶購模式】' : '';
  const subject = `${prefix}【PS5 補貨警報】${store.name} ${p.name} ${money(price)}`;
  const app = appDeepLink(p);
  const inner = `
<div style="margin-top:6px;color:#1a7f37;font-weight:700">${opts.kind === 'new_channel' ? '發現新的可購買通路' : '缺貨 → 可購買'}</div>
${p.image_url ? `<img src="${esc(p.image_url)}" alt="" style="width:100%;max-height:240px;object-fit:contain;margin-top:14px;border-radius:12px;background:#f5f5f7">` : ''}
${button(p.url, '立即前往購買頁面', true)}
${app ? button(goLink(env, p, 'app'), '用 App 開啟（已登入，結帳最快）', false) : ''}
<table style="width:100%;margin-top:18px;font-size:15px;border-collapse:collapse">
${row('商品', esc(p.page_title || p.name))}
${row('型號', esc(p.model || '—'))}
${row('購物網站', esc(store.name))}
${row('目前價格', money(price))}
${row('庫存狀態', esc(opts.status))}
${row('偵測時間', esc(fmtTaipei(at)) + '（台北）')}
${row('判斷依據', esc(opts.reason))}
${p.category === 'bundle' ? row('組合內容', esc(p.bundle_note || '請見商品頁')) : ''}
${row('商品網址', `<a href="${esc(p.url)}" style="color:#0071e3;word-break:break-all">${esc(p.url)}</a>`)}
</table>`;
  const text = [
    subject, '',
    `商品：${p.page_title || p.name}`, `型號：${p.model || '—'}`, `購物網站：${store.name}`,
    `目前價格：${money(price)}`, `庫存狀態：${opts.status}`, `偵測時間：${fmtTaipei(at)}（台北）`,
    `判斷依據：${opts.reason}`, `購買頁面：${p.url}`, app ? `App 開啟：${goLink(env, p, 'app')}` : '',
  ].join('\n');
  return { subject, html: layout(`${p.name} 可以買了`, '#34c759', inner), text };
}

export function priceDropEmail(p: Product, store: Store, oldPrice: number, newPrice: number, at: number): Email {
  const pct = Math.round(((oldPrice - newPrice) / oldPrice) * 100);
  const subject = `【PS5 降價】${store.name} ${p.name} ${money(newPrice)}（-${pct}%）`;
  const inner = `${button(p.url, '前往商品頁', true)}
<table style="width:100%;margin-top:18px;font-size:15px">
${row('原價格', money(oldPrice))}${row('新價格', money(newPrice))}${row('降幅', `${pct}%`)}${row('偵測時間', esc(fmtTaipei(at)))}
</table>`;
  return { subject, html: layout(`${p.name} 降價 ${pct}%`, '#0071e3', inner), text: `${subject}\n${p.url}` };
}

export function systemAlertEmail(store: Store, failures: number, lastError: string, at: number): Email {
  const subject = `【PS5 監控異常】${store.name} 連續 ${failures} 次無法確認庫存`;
  const inner = `<p style="font-size:15px;line-height:1.7">系統<b>沒有</b>把這個通路判定為缺貨，而是標記為「監控異常」，並持續自動重試。這段期間若該通路補貨，可能無法即時通知你，建議暫時改用官方 App 的到貨通知。</p>
<table style="width:100%;font-size:15px">${row('通路', esc(store.name))}${row('連續失敗', String(failures))}${row('最近錯誤', esc(lastError))}${row('時間', esc(fmtTaipei(at)))}</table>`;
  return { subject, html: layout('監控異常', '#ff9500', inner), text: `${subject}\n最近錯誤：${lastError}` };
}

export function agentOfflineEmail(minutes: number, at: number): Email {
  const subject = `【PS5 監控異常】家中電腦監控程式已離線 ${minutes} 分鐘`;
  const inner = `<p style="font-size:15px;line-height:1.7">家中電腦已經 ${minutes} 分鐘沒有回報。可能是電腦關機、進入睡眠、Windows 更新後重新開機，或家裡網路中斷。</p>
<p style="font-size:15px;line-height:1.7">這段期間 momo、燦坤、Yahoo、Acer <b>暫停監控</b>（不會當成缺貨）；PChome 改由雲端用分類頁繼續監控。電腦恢復後會自動接手，並寄出「已恢復」通知。</p>
<table style="width:100%;font-size:15px">${row('偵測時間', esc(fmtTaipei(at)))}</table>`;
  return { subject, html: layout('家中電腦監控程式離線', '#ff9500', inner), text: subject };
}

export function recoveredEmail(store: Store, at: number): Email {
  const subject = `【PS5 監控恢復】${store.name} 已恢復正常`;
  return { subject, html: layout('監控已恢復', '#34c759', `<p style="font-size:15px">${esc(store.name)} 已於 ${esc(fmtTaipei(at))} 恢復正常監控。</p>`), text: subject };
}

export function testEmail(at: number): Email {
  const subject = '【PS5 STOCK HUNTER】通知測試';
  const inner = `<p style="font-size:15px;line-height:1.7">如果你在手機上收到這封信的推播，代表補貨通知可以正常送達。<br>測試時間：${esc(fmtTaipei(at))}（台北）</p>
<p style="font-size:14px;color:#86868b">沒有跳推播？請到 Gmail App → 設定 → 通知，確認「所有新郵件」或此寄件者的通知已開啟。</p>`;
  return { subject, html: layout('通知測試成功', '#0071e3', inner), text: `${subject}\n${fmtTaipei(at)}` };
}

// ---------------- 佇列與寄送 ----------------

export async function enqueue(env: Env, kind: string, productId: number | null, dedupeKey: string, email: Email, now: number): Promise<boolean> {
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO notifications (kind, product_id, dedupe_key, subject, body_html, body_text, status, attempts, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
  ).bind(kind, productId, dedupeKey, email.subject, email.html, email.text, now).run();
  return (r.meta?.changes ?? 0) > 0;
}

interface PendingRow { id: number; subject: string; body_html: string; body_text: string; attempts: number }

const MAX_ATTEMPTS = 6;

/** 寄出所有待寄/失敗的通知。失敗會保留在佇列，下一分鐘自動重試（最多 6 次）。 */
export async function sendPending(env: Env): Promise<{ sent: number; failed: number }> {
  const { results } = await env.DB.prepare(
    `SELECT id, subject, body_html, body_text, attempts FROM notifications
     WHERE status IN ('pending','failed') AND attempts < ? ORDER BY created_at ASC LIMIT 10`,
  ).bind(MAX_ATTEMPTS).all<PendingRow>();
  if (results.length === 0) return { sent: 0, failed: 0 };

  const to = env.NOTIFY_TO || 's11013086@gmail.com';
  let sent = 0, failed = 0;

  if ((env.EMAIL_MODE || 'smtp') === 'log') {
    for (const n of results) {
      console.log(`[EMAIL:log] to=${to} subject=${n.subject}`);
      await env.DB.prepare(`UPDATE notifications SET status='sent', attempts=attempts+1, sent_at=?, last_error='log mode' WHERE id=?`).bind(Date.now(), n.id).run();
      sent++;
    }
    await setSetting(env, 'email_last_ok_at', String(Date.now()));
    return { sent, failed };
  }

  if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) {
    const msg = '尚未設定 GMAIL_USER / GMAIL_APP_PASSWORD';
    for (const n of results) {
      await env.DB.prepare(`UPDATE notifications SET status='failed', attempts=attempts+1, last_error=? WHERE id=?`).bind(msg, n.id).run();
    }
    await setSetting(env, 'email_last_error', msg);
    await setSetting(env, 'email_last_error_at', String(Date.now()));
    return { sent: 0, failed: results.length };
  }

  let mailer: WorkerMailer | null = null;
  try {
    mailer = await WorkerMailer.connect({
      host: env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(env.SMTP_PORT || 465),
      secure: (env.SMTP_SECURE ?? 'true') === 'true',
      startTls: (env.SMTP_SECURE ?? 'true') === 'true',
      authType: 'plain',
      credentials: { username: env.GMAIL_USER, password: env.GMAIL_APP_PASSWORD.replace(/\s+/g, '') },
      socketTimeoutMs: 20_000,
      responseTimeoutMs: 20_000,
    });
  } catch (e) {
    const msg = `SMTP 連線/登入失敗：${e instanceof Error ? e.message : String(e)}`;
    for (const n of results) {
      await env.DB.prepare(`UPDATE notifications SET status='failed', attempts=attempts+1, last_error=? WHERE id=?`).bind(msg, n.id).run();
    }
    await setSetting(env, 'email_last_error', msg);
    await setSetting(env, 'email_last_error_at', String(Date.now()));
    return { sent: 0, failed: results.length };
  }

  for (const n of results) {
    try {
      await mailer.send({
        from: { name: 'PS5 Stock Hunter', email: env.GMAIL_USER },
        to: { email: to },
        subject: n.subject,
        text: n.body_text,
        html: n.body_html,
      });
      await env.DB.prepare(`UPDATE notifications SET status='sent', attempts=attempts+1, sent_at=?, last_error=NULL WHERE id=?`).bind(Date.now(), n.id).run();
      sent++;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await env.DB.prepare(`UPDATE notifications SET status='failed', attempts=attempts+1, last_error=? WHERE id=?`).bind(msg, n.id).run();
      await setSetting(env, 'email_last_error', msg);
      await setSetting(env, 'email_last_error_at', String(Date.now()));
      failed++;
    }
  }
  try { await mailer.close(); } catch { /* ignore */ }
  if (sent > 0) await setSetting(env, 'email_last_ok_at', String(Date.now()));
  return { sent, failed };
}

export { STATUS_LABEL };
