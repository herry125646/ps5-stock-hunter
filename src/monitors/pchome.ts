import type { CheckResult, Env, ListingFetch, Product, RunContext, Status } from '../types';
import { checkPrice, detectBlock, fetchPage, parsePrice, verifyIdentity } from './common';

/**
 * PChome 監控模組（兩層訊號）
 *
 * 實測（2026-12-01）：
 *  - 商品頁原始 HTML 永遠寫「加入購物車／立即購買」，真實按鈕（有貨通知我）由 JavaScript 載入，
 *    因此「只讀 HTML」會一直誤判為有貨 —— 本模組絕不使用商品頁原始 HTML 判斷庫存。
 *  - 庫存 API（ecapi）被 robots.txt 禁止自動化存取，本系統不使用。
 *  - 分類頁（例如 /store/DGBJG9）上，缺貨商品旁會顯示「到貨通知我」→ 第一層快速訊號（每分鐘、一般 HTTP）。
 *  - 第二層：Cloudflare Browser Run 實際渲染商品頁（執行 JavaScript）取得真實按鈕 → 確認是否可購買。
 *    免費額度每天 10 分鐘瀏覽器時間、每 10 秒 1 次，因此只在「分類頁訊號改變」或定期抽查時使用。
 */

export function pchomeUrl(env: Env, externalId: string): string {
  const base = env.PCHOME_BASE || 'https://24h.pchome.com.tw';
  return `${base}/prod/${encodeURIComponent(externalId)}`;
}

function listingFetchUrl(env: Env, listingUrl: string): string {
  if (!env.PCHOME_BASE) return listingUrl;
  // 測試環境：把正式網域換成模擬伺服器
  return listingUrl.replace('https://24h.pchome.com.tw', env.PCHOME_BASE);
}

const NOTIFY_WORDS = ['到貨通知我', '有貨通知我', '貨到通知'];
const SOLDOUT_WORDS = ['已售完', '售完補貨中', '補貨中'];
const BUY_WORDS = ['加入購物車', '立即購買'];
const PREORDER_BUY_WORDS = ['立即預購', '我要預購'];
const PREORDER_SOON_WORDS = ['即將開賣', '尚未開賣', '即將開放預購'];

export type ListingState = 'notify' | 'soldout' | 'ambiguous' | 'absent';

/** 純函式：在分類頁 HTML 中找出某商品卡片附近的狀態文字 */
export function parseListing(html: string, externalId: string): { state: ListingState; price: number | null } {
  const needle = `prod/${externalId}`;
  let idx = html.indexOf(needle);
  if (idx < 0) return { state: 'absent', price: null };
  let notify = false;
  let soldout = false;
  let price: number | null = null;
  while (idx >= 0) {
    // 卡片範圍：從本商品連結開始，到下一個「其他商品」連結為止（最多 3000 字）
    let end = Math.min(html.length, idx + 3000);
    let search = idx + needle.length;
    while (true) {
      const next = html.indexOf('prod/', search);
      if (next < 0 || next >= end) break;
      if (!html.startsWith(needle, next)) { end = next; break; }
      search = next + needle.length;
    }
    const text = html.slice(idx, end).replace(/<[^>]+>/g, ' ');
    if (NOTIFY_WORDS.some((w) => text.includes(w))) notify = true;
    if (SOLDOUT_WORDS.some((w) => text.includes(w))) soldout = true;
    if (price == null) {
      const m = text.match(/\$\s?([\d,]{4,8})/);
      if (m) price = parsePrice(m[1]);
    }
    idx = html.indexOf(needle, end);
  }
  if (notify) return { state: 'notify', price };
  if (soldout) return { state: 'soldout', price };
  return { state: 'ambiguous', price };
}

/** 純函式：分析 Browser Run 渲染後的商品頁（Markdown） */
export function analyzeRendered(p: Product, md: string): CheckResult {
  const base = { source: 'render' as const };
  const block = detectBlock(200, md);
  if (block) return { ...base, status: 'BLOCKED', reason: `渲染結果：${block}`, confidence: 'high', failure: 'blocked', retryAfterSec: 1800 };

  // 標題：第一個 Markdown 標題
  const titleMatch = md.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1].trim() : null;
  const imgMatch = md.match(/https:\/\/[^\s)"']*\/items\/[^\s)"']+\.(?:jpg|png|webp)/i);
  const start = titleMatch ? md.indexOf(titleMatch[0]) : 0;
  const region = md.slice(start, start + 8000);
  const priceMatch = region.match(/\$\s?([\d,]{4,8})/);
  const price = priceMatch ? parsePrice(priceMatch[1]) : null;
  const info = { ...base, title, image: imgMatch ? imgMatch[0] : null, price };

  if (!title || md.length < 500) {
    return { ...info, status: 'UNKNOWN', reason: '渲染結果沒有商品內容（頁面可能改版或載入失敗）', confidence: 'high', failure: 'soft' };
  }
  if (md.includes('查無此商品') || md.includes('商品已下架') || md.includes('找不到此商品')) {
    return { ...info, status: 'NOT_FOUND', reason: '商品頁顯示不存在或已下架', confidence: 'high', failure: 'soft' };
  }
  const id = verifyIdentity(p, title, md);
  if (!id.ok) return { ...info, status: 'UNKNOWN', reason: id.reason!, confidence: 'high', failure: 'soft' };

  const has = (words: string[]) => words.some((w) => region.includes(w));
  if (has(NOTIFY_WORDS)) return { ...info, status: 'NOTIFY_ME', reason: '商品頁按鈕為「有貨通知我」', confidence: 'high' };
  if (has(SOLDOUT_WORDS)) return { ...info, status: 'OUT_OF_STOCK', reason: '商品頁顯示售完／補貨中', confidence: 'high' };
  if (has(PREORDER_SOON_WORDS)) return { ...info, status: 'PREORDER_UPCOMING', reason: '商品頁顯示即將開賣', confidence: 'high' };

  const priceIssue = checkPrice(p, price);
  if (has(PREORDER_BUY_WORDS)) {
    if (priceIssue || price == null) return { ...info, status: 'UNKNOWN', reason: priceIssue || '可預購但讀不到價格', confidence: 'high', failure: 'soft' };
    return { ...info, status: 'PREORDER_OPEN', reason: '商品頁出現「立即預購」按鈕', confidence: 'low' };
  }
  if (has(BUY_WORDS)) {
    if (priceIssue || price == null) return { ...info, status: 'UNKNOWN', reason: priceIssue || '有購買按鈕但讀不到價格', confidence: 'high', failure: 'soft' };
    return { ...info, status: 'IN_STOCK', reason: '渲染後商品頁出現「加入購物車／立即購買」且無到貨通知按鈕', confidence: 'low' };
  }
  return { ...info, status: 'UNKNOWN', reason: '渲染後找不到任何購買或通知按鈕', confidence: 'high', failure: 'soft' };
}

// ---------------- Browser Run（Cloudflare 瀏覽器渲染） ----------------

async function getSetting(env: Env, key: string): Promise<string | null> {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return r ? r.value : null;
}
async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value).run();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RenderOutcome { ok: boolean; markdown?: string; error?: string; quota?: boolean; notConfigured?: boolean; }

export async function renderMarkdown(ctx: RunContext, url: string): Promise<RenderOutcome> {
  const { env } = ctx;
  if (!env.CF_ACCOUNT_ID || !env.CF_BR_TOKEN) {
    return { ok: false, notConfigured: true, error: '尚未設定 Browser Run（CF_BR_TOKEN），只能依分類頁判斷' };
  }
  // 每日配額（UTC 日）
  const day = new Date(Date.now()).toISOString().slice(0, 10);
  const cap = Number(ctx.settings.render_daily_cap || '90');
  const storedDay = await getSetting(env, 'br_day');
  let count = storedDay === day ? Number((await getSetting(env, 'br_count')) || '0') : 0;
  if (count >= cap) return { ok: false, quota: true, error: `今日瀏覽器渲染次數已達上限 ${cap} 次（保護免費額度）` };
  // 免費方案限制：每 10 秒 1 次
  const last = Number((await getSetting(env, 'br_last_at')) || '0');
  const wait = last + 10_500 - Date.now();
  if (wait > 0) await sleep(Math.min(wait, 11_000));
  await setSetting(env, 'br_last_at', String(Date.now()));
  await setSetting(env, 'br_day', day);
  await setSetting(env, 'br_count', String(++count));

  const apiBase = env.BR_API_BASE || 'https://api.cloudflare.com';
  const bodies = [
    { url, gotoOptions: { waitUntil: 'networkidle2', timeout: 30000 } },
    { url },
  ];
  let lastErr = '';
  for (const path of ['browser-run', 'browser-rendering']) {
    for (const body of bodies) {
      let res: Response;
      try {
        res = await fetch(`${apiBase}/client/v4/accounts/${env.CF_ACCOUNT_ID}/${path}/markdown`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${env.CF_BR_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(45_000),
        });
      } catch (e) {
        return { ok: false, error: `Browser Run 連線失敗：${e instanceof Error ? e.message : e}` };
      }
      if (res.status === 429) return { ok: false, quota: true, error: 'Browser Run 回應 429（免費額度用完或太頻繁）' };
      if (res.status === 401 || res.status === 403) return { ok: false, error: `Browser Run 授權失敗（HTTP ${res.status}），請檢查 CF_BR_TOKEN 權限` };
      if (res.status === 404) { lastErr = `端點 ${path} 不存在`; break; } // 換舊路徑
      if (res.status === 400) { lastErr = `HTTP 400：${(await res.text()).slice(0, 200)}`; continue; } // 改用最精簡參數
      if (!res.ok) return { ok: false, error: `Browser Run HTTP ${res.status}` };
      const data = await res.json<{ success?: boolean; result?: unknown; errors?: unknown }>();
      if (!data.success || typeof data.result !== 'string') {
        return { ok: false, error: `Browser Run 回傳失敗：${JSON.stringify(data.errors ?? data).slice(0, 200)}` };
      }
      return { ok: true, markdown: data.result };
    }
  }
  return { ok: false, error: `Browser Run 呼叫失敗：${lastErr}` };
}

// ---------------- 主流程 ----------------

function getListing(ctx: RunContext, listingUrl: string): Promise<ListingFetch> {
  let pending = ctx.listingCache.get(listingUrl);
  if (!pending) {
    pending = (async (): Promise<ListingFetch> => {
      const r = await fetchPage(listingFetchUrl(ctx.env, listingUrl));
      if (!r.ok) return { ok: false, error: r.error };
      const blocked = detectBlock(r.status, r.html);
      if (blocked) return { ok: false, blocked: true, error: blocked, httpStatus: r.status };
      if (r.status >= 400) return { ok: false, error: `HTTP ${r.status}`, httpStatus: r.status };
      return { ok: true, html: r.html, httpStatus: r.status };
    })();
    ctx.listingCache.set(listingUrl, pending);
  }
  return pending;
}

export async function checkPchome(p: Product, ctx: RunContext, opts: { forceRender?: boolean } = {}): Promise<CheckResult> {
  const now = ctx.now;
  let listingState: ListingState | null = null;
  let listingPrice: number | null = null;
  let listingError: string | null = null;
  let listingBlocked = false;

  if (p.listing_url) {
    const lf = await getListing(ctx, p.listing_url);
    if (lf.ok && lf.html) {
      const parsed = parseListing(lf.html, p.external_id);
      listingState = parsed.state;
      listingPrice = parsed.price;
    } else {
      listingError = lf.error || '分類頁讀取失敗';
      listingBlocked = !!lf.blocked;
    }
  }

  const patch: Record<string, unknown> = {};
  if (listingState) patch.listing_state = listingState;

  // 第一層：分類頁明確顯示不可購買 → 直接採用（不消耗瀏覽器額度）
  if (!opts.forceRender && !p.pending_confirm && (listingState === 'notify' || listingState === 'soldout')) {
    const status: Status = listingState === 'notify' ? 'NOTIFY_ME' : 'OUT_OF_STOCK';
    return {
      status, confidence: 'high', source: 'listing', price: listingPrice, productPatch: patch,
      reason: listingState === 'notify' ? '分類頁商品卡片顯示「到貨通知我」' : '分類頁商品卡片顯示售完',
    };
  }

  // 是否需要渲染商品頁
  const transition = p.listing_state === 'notify' && listingState === 'ambiguous'; // 「到貨通知我」消失 = 強烈補貨訊號
  const renderEveryMs = Number(ctx.settings.render_interval_min || '30') * 60_000;
  const renderDue = !p.last_render_at || now - p.last_render_at >= renderEveryMs;
  const needRender = opts.forceRender || transition || !!p.pending_confirm || renderDue;

  if (!needRender) {
    // 沿用上次渲染結果（分類頁無法提供結論時）
    if (p.last_render_status) {
      const mins = Math.round((now - (p.last_render_at || now)) / 60000);
      return {
        status: p.last_render_status, confidence: 'high', source: 'carry', productPatch: patch,
        price: listingPrice ?? p.current_price,
        reason: `沿用 ${mins} 分鐘前的瀏覽器檢查結果（${p.last_render_reason || ''}）${listingError ? `；分類頁讀取失敗：${listingError}` : ''}`,
      };
    }
    return {
      status: 'UNKNOWN', confidence: 'high', source: 'listing', productPatch: patch,
      reason: listingError ? `分類頁讀取失敗：${listingError}` : '分類頁無法判斷，等待瀏覽器渲染排程',
      failure: listingError ? (listingBlocked ? 'blocked' : 'transport') : undefined,
    };
  }

  const out = await renderMarkdown(ctx, pchomeUrl(ctx.env, p.external_id));
  if (!out.ok) {
    patch.last_render_at = now; // 避免失敗時每分鐘重試耗盡額度
    if (transition) {
      // 「到貨通知我」按鈕消失是很強的補貨訊號；無法渲染確認時寧可先通知（信中會註明未經商品頁確認）
      return {
        status: 'IN_STOCK', confidence: 'high', source: 'listing', productPatch: patch, price: listingPrice,
        reason: `分類頁「到貨通知我」按鈕消失，疑似補貨（未經商品頁確認：${out.error}），請立即打開商品頁查看`,
      };
    }
    if (out.notConfigured && !listingError) {
      return {
        status: 'UNKNOWN', confidence: 'high', source: 'listing', productPatch: patch, price: listingPrice,
        reason: listingState === 'absent' ? '分類頁找不到此商品，且未設定瀏覽器確認' : '分類頁沒有顯示到貨通知按鈕，但未設定瀏覽器確認，無法判斷',
      };
    }
    if (listingError) {
      return {
        status: listingBlocked ? 'BLOCKED' : 'SITE_ERROR', confidence: 'high', source: 'listing', productPatch: patch,
        reason: `分類頁讀取失敗（${listingError}），且無法渲染商品頁（${out.error}）`,
        failure: listingBlocked ? 'blocked' : 'transport',
      };
    }
    return {
      status: 'UNKNOWN', confidence: 'high', source: 'render', productPatch: patch, failure: 'renderer',
      reason: transition ? `分類頁「到貨通知我」已消失，疑似補貨，但無法渲染確認：${out.error}` : out.error!,
      retryAfterSec: out.quota ? 3600 : undefined,
    };
  }

  const res = analyzeRendered(p, out.markdown!);
  patch.last_render_at = now;
  if (!res.failure) {
    patch.last_render_status = res.status;
    patch.last_render_reason = res.reason;
  }
  // 兩個獨立訊號（分類頁通知按鈕消失 + 渲染頁有購買按鈕）同時成立 → 高可信度
  if ((res.status === 'IN_STOCK' || res.status === 'PREORDER_OPEN') && transition) {
    res.confidence = 'high';
    res.reason += '；分類頁「到貨通知我」同時消失';
  }
  if (res.price == null && listingPrice != null) res.price = listingPrice;
  res.productPatch = patch;
  return res;
}
