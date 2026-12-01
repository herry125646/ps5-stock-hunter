import type { Env } from './types';
import { runScheduled } from './engine';
import { isAuthed, login, logout } from './auth';
import {
  checkProductNow, createProduct, deleteProduct, go, health, priceHistory, runNow, sendTestEmail, state,
  updateProductApi, updateSettings,
} from './api';
import { setSetting } from './db';
import dashboardHtml from './dashboard.html';
import { ensureSchema } from './schema';
import { agentReport, agentTargets, serveAgentFile } from './agent';
import { ingestMomo, type IngestItem } from './engine';
import { getProducts } from './db';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  if (path === '/' || path === '/index.html') {
    return new Response(dashboardHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS } });
  }
  if (path === '/api/health') return health(env);
  if (path === '/api/login' && method === 'POST') return login(req, env);
  if (path === '/api/logout' && method === 'POST') return logout();

  // 家中電腦監控程式
  if (path === '/agent/install.ps1' || path === '/agent/agent.mjs') return serveAgentFile(req, env, path.slice(7));
  if (path === '/api/agent/targets') return agentTargets(req, env);
  if (path === '/api/agent/report' && method === 'POST') return agentReport(req, env);

  // Google Apps Script 回報入口（以 INGEST_TOKEN 驗證，不需登入）
  if (path === '/api/ingest' || path === '/api/ingest/targets') {
    const token = req.headers.get('X-Ingest-Token') || '';
    if (!env.INGEST_TOKEN || token.length !== env.INGEST_TOKEN.length || token !== env.INGEST_TOKEN) {
      return Response.json({ error: 'invalid token' }, { status: 401 });
    }
    if (path === '/api/ingest/targets') {
      const ids = (await getProducts(env)).filter((p) => p.store_id === 'momo' && p.enabled).map((p) => p.external_id);
      return Response.json({ ids });
    }
    if (method === 'POST') {
      const body = await req.json<{ results?: IngestItem[] }>().catch(() => ({} as { results?: IngestItem[] }));
      const r = await ingestMomo(env, Array.isArray(body.results) ? body.results.slice(0, 50) : []);
      return Response.json({ ok: true, ...r });
    }
  }

  // 連線診斷：從「處理這個請求的 Cloudflare 機房」直接讀 momo，用來判斷 momo 是否只擋海外連線
  if (path === '/api/diag/momo') {
    const t = url.searchParams.get('t') || '';
    if (!env.INGEST_TOKEN || t !== env.INGEST_TOKEN) return Response.json({ error: 'invalid token' }, { status: 401 });
    const cf = (req as Request & { cf?: { colo?: string; country?: string } }).cf;
    const r = await fetch('https://www.momoshop.com.tw/product/14882040', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Accept-Language': 'zh-TW,zh;q=0.9' },
    }).catch((e) => e as Error);
    const out: Record<string, unknown> = { colo: cf?.colo, visitorCountry: cf?.country };
    if (r instanceof Error) out.error = r.message;
    else { const h = await r.text(); out.momoStatus = r.status; out.hasAvailability = h.includes('product:availability'); }
    await setSetting(env, 'diag_colo_result', JSON.stringify({ ...out, at: Date.now() }));
    const ok = out.momoStatus === 200;
    return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:-apple-system,sans-serif;padding:24px;font-size:18px"><h2>${ok ? '✅ 這個機房可以讀到 momo' : '❌ 這個機房也被 momo 擋住'}</h2><p>機房：${out.colo ?? '?'}　HTTP：${out.momoStatus ?? out.error}</p><p>結果已回報，可以關閉此頁。</p></body>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }

  const goMatch = path.match(/^\/go\/(\d+)$/);
  if (goMatch) return go(env, Number(goMatch[1]), url.searchParams.get('to') || 'web');

  if (path.startsWith('/api/')) {
    if (!(await isAuthed(req, env))) return Response.json({ error: '請先登入' }, { status: 401 });
    // 記住正式網址，供 Email 連結使用（若部署時未設定 PUBLIC_URL）
    if (!env.PUBLIC_URL && url.protocol === 'https:') await setSetting(env, 'public_url', url.origin);

    if (path === '/api/state' && method === 'GET') return state(env);
    if (path === '/api/price-history' && method === 'GET') return priceHistory(env, url);
    if (path === '/api/products' && method === 'POST') return createProduct(env, req);
    if (path === '/api/settings' && method === 'POST') return updateSettings(env, req);
    if (path === '/api/test-email' && method === 'POST') return sendTestEmail(env);
    if (path === '/api/run' && method === 'POST') return runNow(env);
    const m = path.match(/^\/api\/products\/(\d+)(\/check)?$/);
    if (m) {
      const id = Number(m[1]);
      if (m[2] && method === 'POST') return checkProductNow(env, id);
      if (!m[2] && method === 'PUT') return updateProductApi(env, id, req);
      if (!m[2] && method === 'DELETE') return deleteProduct(env, id);
    }
  }
  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      await ensureSchema(env);
      return await route(req, await resolveEnv(env));
    } catch (e) {
      console.error(e);
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await ensureSchema(env);
    await runScheduled(await resolveEnv(env));
  },
} satisfies ExportedHandler<Env>;

/**
 * 補齊設定：Cloudflare Secrets 優先；若未設定，改讀 D1 settings 內的 cfg_* 值
 * （由管理者直接寫入資料庫，永遠不會經由 API 回傳給前端）。
 */
const CONFIG_KEYS = ['GMAIL_USER', 'GMAIL_APP_PASSWORD', 'DASHBOARD_PASSWORD', 'CF_BR_TOKEN', 'HEALTHCHECK_PING_URL', 'INGEST_TOKEN'] as const;

async function resolveEnv(env: Env): Promise<Env> {
  const merged: Env = { ...env };
  try {
    const { results } = await env.DB.prepare(`SELECT key, value FROM settings WHERE key LIKE 'cfg_%' OR key = 'public_url'`).all<{ key: string; value: string }>();
    const m = new Map(results.map((r) => [r.key, r.value]));
    for (const k of CONFIG_KEYS) if (!merged[k] && m.get(`cfg_${k}`)) merged[k] = m.get(`cfg_${k}`);
    if (!merged.PUBLIC_URL && m.get('public_url')) merged.PUBLIC_URL = m.get('public_url');
  } catch { /* ignore */ }
  return merged;
}
