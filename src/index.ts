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
