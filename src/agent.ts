import type { CheckResult, Env, Product, RunContext, Status, Store } from './types';
import { getProducts, getSettings, getStores, setSetting } from './db';
import { checkPrice, detectBlock, parsePrice, verifyIdentity } from './monitors/common';
import { parseMomo } from './monitors/momo';
import { processResult, evaluateStoreAlertsPublic, agentRecovered } from './engine';
import { sendPending } from './notify';
import agentSource from '../agent/agent.mjs.txt';
import installSource from '../agent/install.ps1.txt';

/**
 * 家中電腦監控程式（agent）
 *
 * momo 等網站會擋雲端機房（實測 Cloudflare 美國/香港、Google 皆 403），
 * 因此由使用者家中的 Windows 電腦以一般網路、真實瀏覽器讀取商品頁，回報「證據」給雲端。
 * 判斷規則全部在雲端（這個檔案），之後要修正只需更新雲端，不必動使用者的電腦。
 */

export const AGENT_VERSION = (agentSource.match(/const VERSION = '([^']+)'/) || [])[1] || 'unknown';
const AGENT_ONLINE_MS = 3 * 60_000;

/** 只能由家中電腦監控的通路（雲端會被擋） */
export function agentRequired(store: Store | undefined, env: Env): boolean {
  if (!store) return false;
  if (store.module === 'agent') return true;
  // momo 擋雲端機房；測試環境可用 MOMO_CLOUD=1 讓雲端直接讀取模擬商店
  return store.module === 'momo' && env.MOMO_CLOUD !== '1';
}

export function agentOnline(settings: Record<string, string>, now = Date.now()): boolean {
  return now - Number(settings.agent_last_seen || 0) < AGENT_ONLINE_MS;
}

/** 這個商品這一輪是否交給家中電腦（雲端略過） */
export function agentOwns(store: Store | undefined, settings: Record<string, string>, env: Env): boolean {
  if (agentRequired(store, env)) return true;
  return store?.module === 'pchome' && agentOnline(settings);
}

function tokenOk(req: Request, env: Env): boolean {
  const t = req.headers.get('X-Ingest-Token') || new URL(req.url).searchParams.get('t') || '';
  return !!env.INGEST_TOKEN && t.length === env.INGEST_TOKEN.length && t === env.INGEST_TOKEN;
}

export async function serveAgentFile(req: Request, env: Env, name: string): Promise<Response> {
  if (!tokenOk(req, env)) return new Response('invalid token', { status: 401 });
  const base = (env.PUBLIC_URL || new URL(req.url).origin).replace(/\/$/, '');
  if (name === 'install.ps1') {
    const body = installSource.replaceAll('__WORKER_URL__', base).replaceAll('__TOKEN__', env.INGEST_TOKEN!);
    return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  if (name === 'agent.mjs') {
    return new Response(agentSource, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  return new Response('not found', { status: 404 });
}

// ---------------- 監控清單 ----------------

/** 測試環境：把真實網址換成本機模擬商店 */
function testUrl(env: Env, url: string): string {
  if (env.TEST_MODE !== '1') return url;
  if (env.MOMO_BASE && url.startsWith('https://www.momoshop.com.tw')) return url.replace('https://www.momoshop.com.tw', env.MOMO_BASE);
  if (env.PCHOME_BASE && url.startsWith('https://24h.pchome.com.tw')) return url.replace('https://24h.pchome.com.tw', env.PCHOME_BASE);
  return `http://127.0.0.1:9911/generic?u=${encodeURIComponent(url)}`;
}

export async function agentTargets(req: Request, env: Env): Promise<Response> {
  if (!tokenOk(req, env)) return Response.json({ error: 'invalid token' }, { status: 401 });
  const [settings, stores, products] = await Promise.all([getSettings(env), getStores(env), getProducts(env)]);
  const paused = settings.paused === '1';
  const hunt = settings.hunt_mode === '1';
  const targets = paused ? [] : products
    .filter((p) => p.enabled && stores.get(p.store_id)?.enabled && (agentRequired(stores.get(p.store_id), env) || stores.get(p.store_id)?.module === 'pchome' || stores.get(p.store_id)?.module === 'momo'))
    .sort((a, b) => (hunt ? b.hunt_target - a.hunt_target : 0) || b.priority - a.priority)
    .map((p) => ({ id: p.id, store: p.store_id, url: testUrl(env, p.url), mode: p.store_id === 'momo' ? 'html' : 'render' }));
  await setSetting(env, 'agent_last_poll', String(Date.now()));
  return Response.json({ version: AGENT_VERSION, interval_sec: hunt ? 30 : 60, targets });
}

// ---------------- 回報與判斷 ----------------

export interface Evidence {
  id: number;
  url?: string;
  finalUrl?: string;
  mode?: 'html' | 'render';
  status?: number;
  error?: string;
  ms?: number;
  head?: string;        // html 模式：<head> 內容
  soldOut?: boolean;    // html 模式：整頁是否出現「售完補貨中」
  title?: string;
  h1?: string | null;
  text?: string;        // render 模式：頁面可見文字（截斷）
  buttons?: { t: string; d: boolean; y: number }[];
  jsonld?: string[];
  meta?: { availability?: string | null; price?: string | null; ogTitle?: string | null; ogImage?: string | null };
}

const NOTIFY_WORDS = ['到貨通知', '有貨通知', '貨到通知', '補貨通知', '到貨時通知'];
const SOLDOUT_WORDS = ['已售完', '售完', '完售', '缺貨', '補貨中', '暫無庫存', '無庫存', '銷售一空', '暫停銷售', '停止販售', 'SOLD OUT', 'Sold Out', '已搶完'];
const SOON_WORDS = ['即將開賣', '尚未開賣', '即將開放'];
const BUY_WORDS = ['加入購物車', '立即購買', '直接購買', '立即結帳', '馬上購買', '我要購買', '放入購物車', '立即搶購'];
const PREORDER_WORDS = ['立即預購', '我要預購', '預購'];

function availabilityStatus(v: string | null | undefined): Status | null {
  if (!v) return null;
  const s = v.toLowerCase().replace(/^https?:\/\/schema\.org\//, '').replace(/[\s_-]/g, '');
  if (['instock', 'limitedavailability', 'onlineonly'].includes(s)) return 'IN_STOCK';
  if (['outofstock', 'soldout', 'discontinued'].includes(s)) return 'OUT_OF_STOCK';
  if (['preorder', 'presale', 'availablefororder'].includes(s)) return 'PREORDER_OPEN';
  if (s === 'backorder') return 'RESTOCKING';
  return null;
}

function fromJsonLd(blocks: string[] = []): { status: Status | null; price: number | null; name?: string; image?: string } {
  const out: { status: Status | null; price: number | null; name?: string; image?: string } = { status: null, price: null };
  const visit = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    const o = n as Record<string, unknown>;
    if (String(o['@type'] ?? '').includes('Product')) {
      if (!out.name && typeof o.name === 'string') out.name = o.name;
      if (!out.image) out.image = Array.isArray(o.image) ? String(o.image[0]) : typeof o.image === 'string' ? o.image : undefined;
      const offers = Array.isArray(o.offers) ? o.offers : o.offers ? [o.offers] : [];
      for (const of of offers as Record<string, unknown>[]) {
        const st = availabilityStatus(String(of?.availability ?? ''));
        const pr = parsePrice(String(of?.price ?? of?.lowPrice ?? ''));
        if (st && (!out.status || st === 'IN_STOCK')) { out.status = st; out.price = pr ?? out.price; }
      }
    }
    if (o['@graph']) visit(o['@graph']);
  };
  for (const b of blocks) { try { visit(JSON.parse(b)); } catch { /* 忽略壞掉的 JSON-LD */ } }
  return out;
}

/** 通用頁面判斷：結構化資料 → 主要按鈕 → 頁面文字。無法確定就回報「待確認」。 */
export function analyzeRenderedEvidence(p: Product, ev: Evidence): CheckResult {
  const base = { source: 'render' as const, httpStatus: ev.status };
  const title = (ev.h1 || ev.meta?.ogTitle || ev.title || '').trim();
  const text = ev.text || '';
  if (ev.status === 404 || /查無此商品|商品已下架|找不到此商品|頁面不存在|商品不存在/.test(text.slice(0, 3000))) {
    return { ...base, status: 'NOT_FOUND', reason: '商品頁不存在或已下架', confidence: 'high', failure: 'soft' };
  }
  if (/login|signin|member\/login/i.test(ev.finalUrl || '') || /會員登入|請先登入/.test(ev.title || '')) {
    // 網站要求登入才能看商品頁（例如會員限定販售）：記錄狀態，不嘗試登入或繞過
    return { ...base, status: 'BLOCKED', reason: '商品頁被導向會員登入頁（可能是會員限定販售，需登入才能查看庫存）', confidence: 'high' };
  }
  const block = detectBlock(ev.status ?? 200, `${ev.title ?? ''} ${text.slice(0, 5000)}`);
  if (block) return { ...base, status: 'BLOCKED', reason: block, confidence: 'high', failure: 'blocked' };
  if ((ev.status ?? 200) >= 500) return { ...base, status: 'SITE_ERROR', reason: `網站回應 HTTP ${ev.status}`, confidence: 'high', failure: 'transport' };
  if (!title || text.length < 200) {
    return { ...base, status: 'UNKNOWN', reason: '頁面沒有載入商品內容', confidence: 'high', failure: 'soft' };
  }

  const ld = fromJsonLd(ev.jsonld);
  const metaStatus = availabilityStatus(ev.meta?.availability);
  // 價格：結構化資料優先，其次頁面標題附近的金額
  let price = ld.price ?? parsePrice(ev.meta?.price);
  if (price == null) {
    const at = Math.max(0, text.indexOf(title.slice(0, 10)));
    const m = text.slice(at, at + 3000).match(/(?:NT\$|\$)\s?([\d,]{4,8})/);
    if (m) price = parsePrice(m[1]);
  }
  const info = { ...base, title: title || null, image: ev.meta?.ogImage || ld.image || null, price };

  const id = verifyIdentity(p, title, text);
  if (!id.ok) return { ...info, status: 'UNKNOWN', reason: id.reason!, confidence: 'high', failure: 'soft' };

  // 主要按鈕：頁面上方（2200px 內）、文字短的可見按鈕；排除「售完為止」這類促銷字
  const top = (ev.buttons || []).filter((b) => b.y >= 0 && b.y < 2200 && b.t.length <= 12);
  const has = (words: string[], onlyEnabled = false) =>
    top.some((b) => (!onlyEnabled || !b.d) && !b.t.includes('售完為止') && words.some((w) => b.t.includes(w)));
  const notifyBtn = has(NOTIFY_WORDS);
  const soldBtn = has(SOLDOUT_WORDS);
  const soonBtn = has(SOON_WORDS);
  const buyBtn = has(BUY_WORDS, true);
  const preBtn = has(PREORDER_WORDS, true);
  const structured = ld.status ?? metaStatus;

  if (notifyBtn) return { ...info, status: 'NOTIFY_ME', reason: '商品頁按鈕為「到貨／有貨通知」', confidence: 'high' };
  if (soldBtn) return { ...info, status: 'OUT_OF_STOCK', reason: '商品頁按鈕顯示售完／缺貨', confidence: 'high' };
  if (soonBtn) return { ...info, status: 'PREORDER_UPCOMING', reason: '商品頁顯示即將開賣', confidence: 'high' };
  if (structured && structured !== 'IN_STOCK' && structured !== 'PREORDER_OPEN' && !buyBtn) {
    return { ...info, status: structured, reason: '結構化資料顯示不可購買', confidence: 'high' };
  }

  const buyable = buyBtn || preBtn;
  if (buyable) {
    const status: Status = buyBtn ? 'IN_STOCK' : 'PREORDER_OPEN';
    if (price == null) return { ...info, status: 'UNKNOWN', reason: '有購買按鈕但讀不到價格', confidence: 'high', failure: 'soft' };
    const issue = checkPrice(p, price);
    if (issue) return { ...info, status: 'UNKNOWN', reason: issue, confidence: 'high', failure: 'soft' };
    const agree = structured === 'IN_STOCK' || structured === 'PREORDER_OPEN';
    return {
      ...info, status,
      confidence: agree ? 'high' : 'low',
      reason: `商品頁出現可點擊的「${buyBtn ? '購買' : '預購'}」按鈕${agree ? '，結構化資料也顯示有貨' : '（需二次確認）'}`,
    };
  }
  if (structured === 'IN_STOCK' || structured === 'PREORDER_OPEN') {
    return { ...info, status: 'UNKNOWN', reason: '結構化資料顯示有貨，但頁面找不到可點擊的購買按鈕', confidence: 'high', failure: 'soft' };
  }
  // 沒有按鈕時，看商品標題附近的文字（部分網站把「售完」做成標籤而不是按鈕）
  const at = Math.max(0, text.indexOf(title.slice(0, 10)));
  const region = text.slice(at, at + 2500).replaceAll('售完為止', '');
  if (NOTIFY_WORDS.some((w) => region.includes(w))) return { ...info, status: 'NOTIFY_ME', reason: '商品資訊區顯示到貨通知', confidence: 'high' };
  if (SOLDOUT_WORDS.some((w) => region.includes(w))) return { ...info, status: 'OUT_OF_STOCK', reason: '商品資訊區顯示售完／缺貨', confidence: 'high' };
  return { ...info, status: 'UNKNOWN', reason: '頁面找不到購買或通知按鈕（可能需要專屬判斷規則）', confidence: 'high', failure: 'soft' };
}

function evidenceToResult(p: Product, ev: Evidence): CheckResult {
  if (ev.error || !ev.status) {
    return { status: 'SITE_ERROR', reason: `家中電腦讀取失敗：${ev.error || '無回應'}`, confidence: 'high', failure: 'transport', source: 'html' };
  }
  if (ev.mode === 'html') {
    const html = String(ev.head || '').slice(0, 400_000) + (ev.soldOut ? '<!-- 售完補貨中 -->' : '');
    const block = detectBlock(ev.status, html);
    if (block) return { status: 'BLOCKED', reason: block, confidence: 'high', failure: 'blocked', source: 'html', httpStatus: ev.status };
    if (ev.status >= 500) return { status: 'SITE_ERROR', reason: `網站回應 HTTP ${ev.status}`, confidence: 'high', failure: 'transport', source: 'html', httpStatus: ev.status };
    return parseMomo(p, html, ev.status);
  }
  return analyzeRenderedEvidence(p, ev);
}

export async function agentReport(req: Request, env: Env): Promise<Response> {
  if (!tokenOk(req, env)) return Response.json({ error: 'invalid token' }, { status: 401 });
  const body = await req.json<{ agent?: { version?: string; host?: string; cycle_ms?: number }; results?: Evidence[] }>()
    .catch(() => ({} as { agent?: { version?: string; host?: string; cycle_ms?: number }; results?: Evidence[] }));
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('agent_last_seen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(String(now)),
    env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('agent_info', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .bind(JSON.stringify({ version: body.agent?.version ?? null, host: body.agent?.host ?? null, cycle_ms: body.agent?.cycle_ms ?? null, at: now })),
  ]);

  const settings = await getSettings(env);
  await agentRecovered(env, settings);
  const stores = await getStores(env);
  const products = await getProducts(env);
  const ctx: RunContext = { env, now, settings, listingCache: new Map() };
  const tally = new Map<string, { ok: number; fail: number; lastError?: string }>();
  let processed = 0, restocks = 0;
  for (const ev of (body.results || []).slice(0, 60)) {
    const p = products.find((x) => x.id === Number(ev.id));
    if (!p || !p.enabled) continue;
    const store = stores.get(p.store_id);
    if (!store) continue;
    const r = evidenceToResult(p, ev);
    r.reason = `${r.reason}（家中電腦）`;
    const out = await processResult(ctx, p, store, r, ev.ms ?? 0, tally);
    processed++;
    if (out.restock) restocks++;
    // 保存最近一次證據摘要，供除錯與調整判斷規則
    const snap = JSON.stringify({
      at: now, status: ev.status, mode: ev.mode, finalUrl: ev.finalUrl, title: ev.title, h1: ev.h1, meta: ev.meta,
      buttons: (ev.buttons || []).filter((b) => b.y < 2200).slice(0, 60),
      jsonld: (ev.jsonld || []).map((s) => s.slice(0, 1500)).slice(0, 3),
      text: (ev.text || ev.head || '').slice(0, 3000), result: { status: r.status, reason: r.reason, price: r.price ?? null },
    });
    await env.DB.prepare('INSERT INTO evidence (product_id, at, data) VALUES (?, ?, ?) ON CONFLICT(product_id) DO UPDATE SET at = excluded.at, data = excluded.data')
      .bind(p.id, now, snap).run();
  }
  for (const [storeId, t] of tally) {
    if (t.ok > 0) await env.DB.prepare('UPDATE stores SET consecutive_failures = 0, last_success_at = ? WHERE id = ?').bind(now, storeId).run();
    else if (t.fail > 0) await env.DB.prepare('UPDATE stores SET consecutive_failures = consecutive_failures + 1 WHERE id = ?').bind(storeId).run();
  }
  await sendPending(env);
  await evaluateStoreAlertsPublic(env, settings);
  await sendPending(env);
  return Response.json({ ok: true, processed, restocks, version: AGENT_VERSION });
}
