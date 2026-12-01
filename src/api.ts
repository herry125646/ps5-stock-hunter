import type { Env, Product } from './types';
import { getProduct, getProducts, getSettings, getStores, setSetting, updateProduct } from './db';
import { STATUS_LABEL, statusColor, BUYABLE, NOT_BUYABLE } from './status';
import { appDeepLink, enqueue, sendPending, testEmail } from './notify';
import { checkNow, runScheduled } from './engine';
import { parseProductInput } from './monitors';

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

function taipeiMidnight(now: number): number {
  const day = Math.floor((now + 8 * 3600_000) / 86_400_000);
  return day * 86_400_000 - 8 * 3600_000;
}

export async function health(env: Env): Promise<Response> {
  const s = await getSettings(env);
  const now = Date.now();
  const lastRun = Number(s.last_run_ok_at || s.last_run_at || 0);
  const age = lastRun ? Math.round((now - lastRun) / 1000) : null;
  const healthy = age != null && age < 180;
  return json({ ok: healthy, last_run_age_sec: age, paused: s.paused === '1', time: now }, healthy ? 200 : 503);
}

export async function state(env: Env): Promise<Response> {
  const now = Date.now();
  const since24 = now - 86_400_000;
  const [settings, stores, products] = await Promise.all([getSettings(env), getStores(env), getProducts(env)]);

  const [today, perStore, restocks, errors, notifs, priceAgg, lastRestock] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM monitor_logs WHERE at >= ?').bind(taipeiMidnight(now)).first<{ n: number }>(),
    env.DB.prepare('SELECT store_id, COUNT(*) AS total, SUM(ok) AS ok, MAX(CASE WHEN ok = 1 THEN at END) AS last_ok FROM monitor_logs WHERE at >= ? GROUP BY store_id').bind(since24).all<{ store_id: string; total: number; ok: number; last_ok: number | null }>(),
    env.DB.prepare('SELECT r.*, p.name, p.store_id FROM restock_events r JOIN products p ON p.id = r.product_id ORDER BY r.started_at DESC LIMIT 100').all(),
    env.DB.prepare('SELECT l.at, l.status, l.reason, l.failure_kind, l.http_status, l.store_id, p.name FROM monitor_logs l LEFT JOIN products p ON p.id = l.product_id WHERE l.ok = 0 ORDER BY l.at DESC LIMIT 20').all(),
    env.DB.prepare('SELECT id, kind, subject, status, attempts, last_error, created_at, sent_at FROM notifications ORDER BY created_at DESC LIMIT 20').all(),
    env.DB.prepare('SELECT product_id, MIN(price) AS min_price, MAX(price) AS max_price, COUNT(*) AS changes FROM price_history GROUP BY product_id').all<{ product_id: number; min_price: number; max_price: number; changes: number }>(),
    env.DB.prepare('SELECT product_id, MAX(started_at) AS at FROM restock_events GROUP BY product_id').all<{ product_id: number; at: number }>(),
  ]);

  const priceMap = new Map(priceAgg.results.map((r) => [r.product_id, r]));
  const storeStats = new Map(perStore.results.map((r) => [r.store_id, r]));
  const hunt = settings.hunt_mode === '1';

  const list = products.map((p) => {
    const st = stores.get(p.store_id)!;
    const pa = priceMap.get(p.id);
    const ref = p.reference_price;
    let priceAlert: string | null = null;
    if (p.current_price != null && ref) {
      const diff = (p.current_price - ref) / ref;
      if (diff >= 0.15) priceAlert = `比參考價高 ${Math.round(diff * 100)}%`;
      else if (diff <= -0.15) priceAlert = `比參考價低 ${Math.round(-diff * 100)}%（請確認是否為主機）`;
    }
    return {
      ...p,
      store_name: st?.name ?? p.store_id,
      status_label: STATUS_LABEL[p.status] ?? p.status,
      color: statusColor(p.status),
      buyable: BUYABLE.has(p.status),
      over_budget: BUYABLE.has(p.status) && p.current_price != null && p.current_price > Number(settings.budget_max || 25000),
      app_link: appDeepLink(p),
      min_price: pa?.min_price ?? p.current_price,
      max_price: pa?.max_price ?? p.current_price,
      price_changes: pa?.changes ?? 0,
      price_alert: priceAlert,
      effective_interval: hunt && p.hunt_target ? st.hunt_interval_sec : p.interval_sec || st.default_interval_sec,
    };
  });

  const enabled = list.filter((p) => p.enabled);
  const lastRunOk = Number(settings.last_run_ok_at || 0);
  const engine = settings.paused === '1' ? 'paused' : lastRunOk && now - lastRunOk < 180_000 ? 'running' : lastRunOk ? 'stalled' : 'not_started';

  return json({
    now,
    engine,
    settings: {
      paused: settings.paused === '1',
      hunt_mode: hunt,
      price_drop_pct: Number(settings.price_drop_pct || 5),
      alert_after_failures: Number(settings.alert_after_failures || 5),
      render_interval_min: Number(settings.render_interval_min || 30),
      render_daily_cap: Number(settings.render_daily_cap || 90),
      budget_max: Number(settings.budget_max || 25000),
    },
    server: {
      last_run_at: Number(settings.last_run_at || 0) || null,
      last_run_ok_at: lastRunOk || null,
      last_run_error: settings.last_run_error || null,
      last_run_error_at: Number(settings.last_run_error_at || 0) || null,
      summary: settings.last_run_summary ? JSON.parse(settings.last_run_summary) : null,
      browser_run: {
        configured: !!(env.CF_ACCOUNT_ID && env.CF_BR_TOKEN),
        today: settings.br_day === new Date(now).toISOString().slice(0, 10) ? Number(settings.br_count || 0) : 0,
        cap: Number(settings.render_daily_cap || 90),
      },
      heartbeat_configured: !!env.HEALTHCHECK_PING_URL,
      agent: (() => {
        const info = settings.agent_info ? JSON.parse(settings.agent_info) : null;
        const last = Number(settings.agent_last_seen || 0) || null;
        return { last_seen: last, online: !!last && now - last < 180_000, version: info?.version ?? null, host: info?.host ?? null, cycle_ms: info?.cycle_ms ?? null };
      })(),
      email: {
        configured: (env.EMAIL_MODE || 'smtp') === 'log' || !!(env.GMAIL_USER && env.GMAIL_APP_PASSWORD),
        mode: env.EMAIL_MODE || 'smtp',
        to: env.NOTIFY_TO || 's11013086@gmail.com',
        last_ok_at: Number(settings.email_last_ok_at || 0) || null,
        last_error: settings.email_last_error || null,
        last_error_at: Number(settings.email_last_error_at || 0) || null,
      },
    },
    stats: {
      total: enabled.length,
      in_stock: enabled.filter((p) => p.buyable && !p.over_budget).length,
      out_of_stock: enabled.filter((p) => NOT_BUYABLE.has(p.status)).length,
      uncertain: enabled.filter((p) => !BUYABLE.has(p.status) && !NOT_BUYABLE.has(p.status)).length,
      checks_today: today?.n ?? 0,
      last_success_at: Math.max(0, ...enabled.map((p) => p.last_success_at || 0)) || null,
      next_check_at: enabled.length ? Math.min(...enabled.map((p) => p.next_check_at)) : null,
    },
    stores: [...stores.values()].map((s) => {
      const ss = storeStats.get(s.id);
      return {
        ...s,
        checks_24h: ss?.total ?? 0,
        success_rate_24h: ss && ss.total ? Math.round((ss.ok / ss.total) * 1000) / 10 : null,
        last_ok_24h: ss?.last_ok ?? null,
        products: products.filter((p) => p.store_id === s.id).length,
      };
    }),
    products: list,
    last_restock: Object.fromEntries(lastRestock.results.map((r) => [r.product_id, r.at])),
    restocks: restocks.results,
    errors: errors.results,
    notifications: notifs.results,
  });
}

export async function priceHistory(env: Env, url: URL): Promise<Response> {
  const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days') || 30)));
  const since = Date.now() - days * 86_400_000;
  const { results } = await env.DB.prepare('SELECT product_id, price, at FROM price_history WHERE at >= ? ORDER BY at ASC').bind(since).all<{ product_id: number; price: number; at: number }>();
  // 區間開始前的最後一筆價格，讓折線從區間起點開始
  const { results: before } = await env.DB.prepare(
    'SELECT ph.product_id, ph.price FROM price_history ph JOIN (SELECT product_id, MAX(at) AS at FROM price_history WHERE at < ? GROUP BY product_id) x ON x.product_id = ph.product_id AND x.at = ph.at',
  ).bind(since).all<{ product_id: number; price: number }>();
  return json({ since, points: results, start: before });
}

function toInt(v: unknown): number | null {
  if (v === '' || v == null) return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : null;
}
function toTerms(v: unknown): string {
  if (Array.isArray(v)) return JSON.stringify(v.map(String).map((s) => s.trim()).filter(Boolean));
  if (typeof v === 'string') return JSON.stringify(v.split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean));
  return '[]';
}

function editableFields(b: Record<string, unknown>): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  if (b.name !== undefined) f.name = String(b.name).slice(0, 120);
  if (b.model !== undefined) f.model = String(b.model || '').slice(0, 60) || null;
  if (b.match_terms !== undefined) f.match_terms = toTerms(b.match_terms);
  if (b.exclude_terms !== undefined) f.exclude_terms = toTerms(b.exclude_terms);
  for (const k of ['price_min', 'price_max', 'reference_price', 'priority']) if (b[k] !== undefined) f[k] = toInt(b[k]);
  if (b.interval_sec !== undefined) {
    const v = toInt(b.interval_sec);
    f.interval_sec = v == null ? null : Math.max(30, v);
  }
  if (b.category !== undefined) f.category = ['console', 'bundle', 'other'].includes(String(b.category)) ? String(b.category) : 'console';
  if (b.bundle_note !== undefined) f.bundle_note = String(b.bundle_note || '').slice(0, 300) || null;
  if (b.listing_url !== undefined) f.listing_url = String(b.listing_url || '').trim() || null;
  if (b.hunt_target !== undefined) f.hunt_target = b.hunt_target ? 1 : 0;
  if (b.enabled !== undefined) f.enabled = b.enabled ? 1 : 0;
  if (b.priority === null) f.priority = 0;
  return f;
}

export async function createProduct(env: Env, req: Request): Promise<Response> {
  const b = await req.json<Record<string, unknown>>();
  const parsed = parseProductInput(String(b.input || ''));
  if (!parsed) return json({ error: '無法辨識網址或商品編號。支援：momo 商品頁網址/品號、PChome 商品頁網址/編號，或其他電商商品頁網址。' }, 400);
  const fields = editableFields(b);
  if (!fields.name) return json({ error: '請輸入商品名稱' }, 400);
  const now = Date.now();
  try {
    const r = await env.DB.prepare(
      `INSERT INTO products (store_id, external_id, url, name, created_at, next_check_at) VALUES (?, ?, ?, ?, ?, 0)`,
    ).bind(parsed.store_id, parsed.external_id, parsed.url, fields.name, now).run();
    const id = Number(r.meta?.last_row_id);
    await updateProduct(env, id, fields);
    return json({ ok: true, id, store_id: parsed.store_id });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('UNIQUE')) return json({ error: '這個商品已經在監控清單中' }, 409);
    throw e;
  }
}

export async function updateProductApi(env: Env, id: number, req: Request): Promise<Response> {
  if (!(await getProduct(env, id))) return json({ error: '找不到商品' }, 404);
  const b = await req.json<Record<string, unknown>>();
  const fields = editableFields(b);
  if (b.enabled !== undefined || b.interval_sec !== undefined) fields.next_check_at = 0; // 立即套用
  await updateProduct(env, id, fields);
  return json({ ok: true });
}

export async function deleteProduct(env: Env, id: number): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM price_history WHERE product_id = ?').bind(id),
    env.DB.prepare('DELETE FROM stock_history WHERE product_id = ?').bind(id),
    env.DB.prepare('DELETE FROM restock_events WHERE product_id = ?').bind(id),
  ]);
  return json({ ok: true });
}

export async function checkProductNow(env: Env, id: number): Promise<Response> {
  try {
    const r = await checkNow(env, id);
    return json({ ok: true, status: r.status, label: STATUS_LABEL[r.status], reason: r.reason, price: r.price ?? null, restock: r.restock });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
}

export async function updateSettings(env: Env, req: Request): Promise<Response> {
  const b = await req.json<Record<string, unknown>>();
  const bool = (k: string) => { if (b[k] !== undefined) return setSetting(env, k, b[k] ? '1' : '0'); };
  const num = (k: string, min: number, max: number) => {
    if (b[k] === undefined) return;
    const n = Math.min(max, Math.max(min, Math.round(Number(b[k]))));
    if (Number.isFinite(n)) return setSetting(env, k, String(n));
  };
  await bool('paused');
  await bool('hunt_mode');
  await num('price_drop_pct', 1, 50);
  await num('alert_after_failures', 2, 60);
  await num('render_interval_min', 10, 720);
  await num('render_daily_cap', 10, 110);
  await num('budget_max', 1000, 200000);
  if (b.hunt_mode !== undefined || b.paused !== undefined) {
    await env.DB.prepare('UPDATE products SET next_check_at = 0').run(); // 立即依新模式檢查
  }
  if (Array.isArray(b.stores)) {
    for (const s of b.stores as Array<Record<string, unknown>>) {
      const id = String(s.id);
      const def = Math.max(30, Math.round(Number(s.default_interval_sec)) || 60);
      const hunt = Math.max(30, Math.round(Number(s.hunt_interval_sec)) || 30);
      await env.DB.prepare('UPDATE stores SET default_interval_sec = ?, hunt_interval_sec = ?, enabled = ? WHERE id = ?')
        .bind(def, hunt, s.enabled === false ? 0 : 1, id).run();
    }
  }
  return json({ ok: true });
}

export async function sendTestEmail(env: Env): Promise<Response> {
  const now = Date.now();
  await enqueue(env, 'test', null, `test:${now}`, testEmail(now), now);
  const r = await sendPending(env);
  const s = await getSettings(env);
  const row = await env.DB.prepare(`SELECT status, last_error FROM notifications WHERE dedupe_key = ?`).bind(`test:${now}`).first<{ status: string; last_error: string | null }>();
  const ok = row?.status === 'sent';
  return json({ ok, result: r, error: ok ? null : row?.last_error || s.email_last_error || '寄送失敗' }, ok ? 200 : 502);
}

export async function runNow(env: Env): Promise<Response> {
  const r = await runScheduled(env, { force: true });
  return json(r);
}

/** 一鍵開啟購買頁：/go/:id?to=app|web（不需登入，只會轉址到商品頁） */
export async function go(env: Env, id: number, to: string): Promise<Response> {
  const p: Product | null = await getProduct(env, id);
  if (!p) return new Response('Not found', { status: 404 });
  const app = appDeepLink(p);
  if (to !== 'app' || !app) return Response.redirect(p.url, 302);
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>開啟 ${esc(p.name)}</title><style>body{font-family:-apple-system,'PingFang TC',sans-serif;background:#f5f5f7;margin:0;padding:32px 20px;text-align:center;color:#1d1d1f}
a{display:block;max-width:360px;margin:14px auto;padding:16px;border-radius:14px;font-weight:700;font-size:17px;text-decoration:none}
.p{background:#0071e3;color:#fff}.s{background:#e8e8ed;color:#1d1d1f}</style></head><body>
<h2>${esc(p.name)}</h2><p>正在開啟 App…若沒有自動跳轉，請點下方按鈕。</p>
<a class="p" href="${esc(app)}">用 App 開啟</a><a class="s" href="${esc(p.url)}">改用網頁開啟</a>
<script>location.href=${JSON.stringify(app)};</script></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

export { getStores };
