import type { CheckResult, Env, Product, RunContext, Status, Store } from './types';
import { getProducts, getSettings, getStores, productUpdateStmt, setSetting } from './db';
import { BUYABLE, STATUS_LABEL, isIndeterminate } from './status';
import { runCheck } from './monitors';
import { parseMomo } from './monitors/momo';
import { detectBlock } from './monitors/common';
import { runDiagnostics } from './diag';
import { agentOwns, agentRequired } from './agent';
import { agentOfflineEmail, enqueue, priceDropEmail, recoveredEmail, restockEmail, sendPending, systemAlertEmail } from './notify';

const LOCK_TTL_MS = 100_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 以 D1 取得執行鎖，避免前一次排程尚未結束時重複執行 */
async function acquireLock(env: Env, now: number): Promise<boolean> {
  const r = await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES ('run_lock', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(settings.value AS INTEGER) < ?`,
  ).bind(String(now + LOCK_TTL_MS), now).run();
  return (r.meta?.changes ?? 0) > 0;
}
async function releaseLock(env: Env): Promise<void> {
  await env.DB.prepare(`UPDATE settings SET value = '0' WHERE key = 'run_lock'`).run();
}

interface StoreTally { ok: number; fail: number; lastError?: string }

export interface RunSummary {
  skipped?: string;
  checked: number;
  restocks: number;
  emails: { sent: number; failed: number };
  durationMs: number;
}

function intervalFor(p: Product, store: Store, hunt: boolean): number {
  if (hunt && p.hunt_target) return Math.min(store.hunt_interval_sec, p.interval_sec || store.hunt_interval_sec);
  return p.interval_sec || store.default_interval_sec;
}

/** 處理單一檢查結果：寫紀錄、判斷補貨、排入通知、排定下次檢查 */
export async function processResult(ctx: RunContext, p: Product, store: Store, r: CheckResult, durationMs: number, tally?: Map<string, StoreTally>): Promise<{ restock: boolean }> {
  const { env, settings } = ctx;
  const now = Date.now();
  const hunt = settings.hunt_mode === '1';
  const stmts: D1PreparedStatement[] = [];

  let status: Status = r.status;
  let reason = r.reason;
  const updates: Record<string, unknown> = { last_checked_at: now, ...(r.productPatch || {}) };
  if (r.title) updates.page_title = r.title;
  if (r.image && r.image !== p.image_url) updates.image_url = r.image;

  // 低可信度的「有貨」→ 先不通知，1 分鐘內再確認一次
  let nextAt: number | null = null;
  if (BUYABLE.has(status) && r.confidence === 'low' && !p.pending_confirm) {
    updates.pending_confirm = 1;
    status = 'UNKNOWN';
    reason = `疑似可購買，正在二次確認：${reason}`;
    nextAt = now + 50_000;
  } else {
    updates.pending_confirm = 0;
  }

  // 成功 / 失敗計數與退避
  const t = tally?.get(store.id) ?? { ok: 0, fail: 0 };
  const interval = intervalFor(p, store, hunt);
  if (r.failure) {
    const fails = p.consecutive_failures + 1;
    updates.consecutive_failures = fails;
    t.fail++; t.lastError = reason;
    if (nextAt == null) {
      if (r.retryAfterSec) nextAt = now + r.retryAfterSec * 1000;
      else if (r.failure === 'transport' || r.failure === 'blocked') {
        const backoff = Math.min(interval * 2 ** Math.min(fails - 1, 5), 1800);
        nextAt = now + backoff * 1000 - 5000;
      }
    }
    stmts.push(env.DB.prepare('UPDATE stores SET last_error = ?, last_error_at = ? WHERE id = ?').bind(`${p.name}：${reason}`, now, store.id));
  } else {
    updates.consecutive_failures = 0;
    updates.last_success_at = now;
    t.ok++;
  }
  tally?.set(store.id, t);
  updates.next_check_at = nextAt ?? now + interval * 1000 - 5000;
  updates.status = status;
  updates.status_reason = reason;

  stmts.push(env.DB.prepare(
    `INSERT INTO monitor_logs (product_id, store_id, at, status, reason, price, ok, failure_kind, http_status, duration_ms, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(p.id, store.id, now, status, reason, r.price ?? null, r.failure ? 0 : 1, r.failure ?? null, r.httpStatus ?? null, durationMs, r.source));

  if (r.price != null && r.price !== p.current_price) {
    updates.current_price = r.price;
    stmts.push(env.DB.prepare('INSERT INTO price_history (product_id, price, at) VALUES (?, ?, ?)').bind(p.id, r.price, now));
  }
  if (status !== p.status) {
    stmts.push(env.DB.prepare('INSERT INTO stock_history (product_id, from_status, to_status, reason, price, at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(p.id, p.status, status, reason, r.price ?? p.current_price ?? null, now));
  }

  // 補貨判斷只看「確定」狀態；讀取失敗/待確認不會打斷或觸發補貨
  let restock = false;
  const price = r.price ?? p.current_price;
  if (!isIndeterminate(status)) {
    const prev = p.definitive_status;
    const nowBuyable = BUYABLE.has(status);
    const wasBuyable = prev != null && BUYABLE.has(prev);
    // 預算上限：有貨但價格超出預算 → 只標記「超出預算」不寄信；降到預算內時再寄
    const budget = Number(settings.budget_max || '25000');
    const inBudget = price != null && (!budget || price <= budget);
    if (nowBuyable && !wasBuyable) {
      restock = true;
      updates.last_restock_at = now;
      const ins = await env.DB.prepare('INSERT INTO restock_events (product_id, started_at, price, status) VALUES (?, ?, ?, ?)')
        .bind(p.id, now, price ?? null, status).run();
      const eventId = ins.meta?.last_row_id ?? now;
      if (inBudget) {
        updates.last_notified_price = price ?? null;
        const kind = prev == null ? 'new_channel' : 'restock';
        const mail = restockEmail(env, { ...p, ...updates } as Product, store, price ?? null, now, {
          kind, hunt, reason, status: STATUS_LABEL[status],
        });
        await enqueue(env, kind, p.id, `restock:${p.id}:${eventId}`, mail, now);
      } else {
        updates.last_notified_price = null; // 超出預算：先不通知，降到預算內時再寄
      }
    } else if (nowBuyable && wasBuyable && inBudget && p.last_notified_price == null) {
      // 有貨期間價格降到預算內 → 寄補貨信（每次補貨期間最多一封）
      restock = true;
      updates.last_notified_price = price;
      const ev = await env.DB.prepare('SELECT id FROM restock_events WHERE product_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1').bind(p.id).first<{ id: number }>();
      const mail = restockEmail(env, { ...p, ...updates } as Product, store, price ?? null, now, {
        kind: 'restock', hunt, reason: `價格已降到預算 NT$${budget.toLocaleString()} 以內；${reason}`, status: STATUS_LABEL[status],
      });
      mail.subject = mail.subject + '（已降到預算內）';
      await enqueue(env, 'restock', p.id, `restock:${p.id}:${ev?.id ?? now}`, mail, now);
    } else if (nowBuyable && wasBuyable && price != null && p.last_notified_price) {
      const pct = Number(settings.price_drop_pct || '5');
      if (price <= p.last_notified_price * (1 - pct / 100)) {
        updates.last_notified_price = price;
        await enqueue(env, 'price_drop', p.id, `drop:${p.id}:${price}:${now}`, priceDropEmail(p, store, p.last_notified_price, price, now), now);
      }
    } else if (!nowBuyable && wasBuyable) {
      stmts.push(env.DB.prepare('UPDATE restock_events SET ended_at = ? WHERE product_id = ? AND ended_at IS NULL').bind(now, p.id));
    }
    updates.definitive_status = status;
  }

  // 單一商品長時間無法確認（例如型號不符、頁面改版）→ 寄一次異常通知
  const threshold = Number(settings.alert_after_failures || '5') * 2;
  if (r.failure && (updates.consecutive_failures as number) === threshold) {
    await enqueue(env, 'system_alert', p.id, `prod:${p.id}:${p.last_success_at ?? 0}`,
      systemAlertEmail({ ...store, name: `${store.name}／${p.name}` }, threshold, reason, now), now);
  }

  const up = productUpdateStmt(env, p.id, updates);
  if (up) stmts.push(up);
  await env.DB.batch(stmts);
  return { restock };
}

async function checkOne(ctx: RunContext, p: Product, store: Store, tally: Map<string, StoreTally>, forceRender = false): Promise<boolean> {
  const started = Date.now();
  const r = await runCheck(p, store, ctx, { forceRender });
  const { restock } = await processResult(ctx, p, store, r, Date.now() - started, tally);
  return restock;
}

/** 每分鐘排程的主流程 */
export async function runScheduled(env: Env, opts: { force?: boolean } = {}): Promise<RunSummary> {
  const started = Date.now();
  if (!(await acquireLock(env, started))) {
    return { skipped: '上一輪監控尚未結束，本輪略過（避免重複執行）', checked: 0, restocks: 0, emails: { sent: 0, failed: 0 }, durationMs: 0 };
  }
  let checked = 0, restocks = 0;
  let emails = { sent: 0, failed: 0 };
  try {
    await setSetting(env, 'last_run_at', String(started));
    const settings = await getSettings(env);
    const ctx: RunContext = { env, now: started, settings, listingCache: new Map() };
    const stores = await getStores(env);
    const hunt = settings.hunt_mode === '1';
    const tally = new Map<string, StoreTally>();

    if (settings.paused !== '1') {
      const all = await getProducts(env);
      const viaAgent = (p: Product) => agentOwns(stores.get(p.store_id), settings, env);
      // 只能由家中電腦監控的通路：雲端不抓取，只做「家中電腦超過 5 分鐘沒回報」的看門狗
      await agentWatchdog(ctx, all.filter((p) => p.enabled && agentRequired(stores.get(p.store_id), env)), stores, tally);
      const products = all.filter((p) => {
        const s = stores.get(p.store_id);
        return p.enabled && s?.enabled && !viaAgent(p) && (opts.force || p.next_check_at <= started + 5000);
      });
      products.sort((a, b) => (hunt ? b.hunt_target - a.hunt_target : 0) || b.priority - a.priority);

      const pchome = products.filter((p) => p.store_id === 'pchome');
      const others = products.filter((p) => p.store_id !== 'pchome');
      const results = await Promise.all([
        Promise.all(others.map((p) => checkOne(ctx, p, stores.get(p.store_id)!, tally))),
        (async () => { const out: boolean[] = []; for (const p of pchome) out.push(await checkOne(ctx, p, stores.get(p.store_id)!, tally)); return out; })(),
      ]);
      const flat = results.flat();
      checked += flat.length;
      restocks += flat.filter(Boolean).length;

      // 補貨通知最優先：先寄出，再做其他事
      const e1 = await sendPending(env);
      emails = { sent: e1.sent, failed: e1.failed };

      // 搶購模式：同一分鐘內第 30 秒再檢查一次 momo 等快速通路
      if (hunt) {
        const wait = started + 30_000 - Date.now();
        if (wait > 0 && wait < 30_000) await sleep(wait);
        const fresh = (await getProducts(env)).filter((p) => {
          const s = stores.get(p.store_id)!;
          return p.enabled && p.hunt_target && p.store_id !== 'pchome' && !agentOwns(s, settings, env) && s.enabled && s.hunt_interval_sec <= 30;
        });
        const ctx2: RunContext = { ...ctx, now: Date.now(), listingCache: new Map() };
        const r2 = await Promise.all(fresh.map((p) => checkOne(ctx2, p, stores.get(p.store_id)!, tally)));
        checked += r2.length;
        restocks += r2.filter(Boolean).length;
        const e2 = await sendPending(env);
        emails.sent += e2.sent; emails.failed += e2.failed;
      }

      // 通路層級健康狀態：本輪有任一成功 → 歸零；全部失敗 → 累加
      for (const [storeId, t] of tally) {
        if (t.ok > 0) {
          await env.DB.prepare('UPDATE stores SET consecutive_failures = 0, last_success_at = ? WHERE id = ?').bind(Date.now(), storeId).run();
        } else if (t.fail > 0) {
          await env.DB.prepare('UPDATE stores SET consecutive_failures = consecutive_failures + 1 WHERE id = ?').bind(storeId).run();
        }
      }
      await evaluateStoreAlerts(env, settings);
    }

    const e3 = await sendPending(env); // 重試先前失敗的通知、寄出異常通知
    emails.sent += e3.sent; emails.failed += e3.failed;
    await dailyMaintenance(env, settings, started);
    await runDiagnostics(env, settings);
    await setSetting(env, 'last_run_ok_at', String(Date.now()));
    await setSetting(env, 'last_run_summary', JSON.stringify({ checked, restocks, emails, at: started }));
    await ping(env, false);
  } catch (e) {
    const msg = e instanceof Error ? `${e.message}` : String(e);
    console.error('runScheduled failed', msg);
    try {
      await setSetting(env, 'last_run_error', msg);
      await setSetting(env, 'last_run_error_at', String(Date.now()));
    } catch { /* 資料庫也失敗時，至少讓外部心跳知道 */ }
    await ping(env, true);
  } finally {
    try { await releaseLock(env); } catch { /* 鎖會在 TTL 後自動失效 */ }
  }
  return { checked, restocks, emails, durationMs: Date.now() - started };
}

/** 儀表板「立即檢查」 */
export async function checkNow(env: Env, productId: number): Promise<CheckResult & { restock: boolean }> {
  const settings = await getSettings(env);
  const stores = await getStores(env);
  const p = (await getProducts(env)).find((x) => x.id === productId);
  if (!p) throw new Error('找不到商品');
  const store = stores.get(p.store_id)!;
  if (agentOwns(store, settings, env)) {
    return {
      status: p.status, confidence: 'high', source: 'html', price: p.current_price, restock: false,
      reason: `此商品由家中電腦每分鐘檢查（最近一次：${p.last_checked_at ? Math.round((Date.now() - p.last_checked_at) / 1000) + ' 秒前' : '尚無'}）`,
    };
  }
  const ctx: RunContext = { env, now: Date.now(), settings, listingCache: new Map() };
  const started = Date.now();
  const r = await runCheck(p, store, ctx, { forceRender: true });
  const { restock } = await processResult(ctx, p, store, r, Date.now() - started);
  await sendPending(env);
  return { ...r, restock };
}

export const evaluateStoreAlertsPublic = (env: Env, settings: Record<string, string>) => evaluateStoreAlerts(env, settings);

async function evaluateStoreAlerts(env: Env, settings: Record<string, string>): Promise<void> {
  const threshold = Number(settings.alert_after_failures || '5');
  const stores = await getStores(env);
  const now = Date.now();
  for (const s of stores.values()) {
    if (!s.enabled) continue;
    if (s.consecutive_failures >= threshold && !s.alert_open) {
      await enqueue(env, 'system_alert', null, `sys:${s.id}:${s.last_success_at ?? 0}`,
        systemAlertEmail(s, s.consecutive_failures, s.last_error || '未知錯誤', now), now);
      await env.DB.prepare('UPDATE stores SET alert_open = 1 WHERE id = ?').bind(s.id).run();
    } else if (s.alert_open && s.consecutive_failures === 0) {
      await enqueue(env, 'system_recovered', null, `rec:${s.id}:${now}`, recoveredEmail(s, now), now);
      await env.DB.prepare('UPDATE stores SET alert_open = 0 WHERE id = ?').bind(s.id).run();
    }
  }
}

async function dailyMaintenance(env: Env, settings: Record<string, string>, now: number): Promise<void> {
  const day = new Date(now).toISOString().slice(0, 10);
  if (settings.last_maint_day === day) return;
  const keepDays = Number(settings.log_retention_days || '30');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM monitor_logs WHERE at < ?').bind(now - keepDays * 86_400_000),
    env.DB.prepare(`DELETE FROM notifications WHERE status = 'sent' AND created_at < ?`).bind(now - 180 * 86_400_000),
  ]);
  await setSetting(env, 'last_maint_day', day);
}

/** 外部心跳（healthchecks.io）：監控程式本身停止時，由外部服務寄信通知 */
async function ping(env: Env, failed: boolean): Promise<void> {
  if (!env.HEALTHCHECK_PING_URL) return;
  try {
    await fetch(env.HEALTHCHECK_PING_URL.replace(/\/$/, '') + (failed ? '/fail' : ''), { signal: AbortSignal.timeout(8000) });
  } catch { /* 心跳失敗不影響監控 */ }
}

// ---------------- 外部回報（momo 經由 Google Apps Script） ----------------

const AGENT_STALE_MS = 5 * 60_000;

/**
 * 家中電腦超過 5 分鐘沒回報：只能靠它監控的商品標記為「無法讀取」（不會當成缺貨），
 * 並只寄一封「家中電腦離線」通知（恢復時再寄一封），避免每個通路、每個商品各寄一封。
 */
async function agentWatchdog(ctx: RunContext, products: Product[], _stores: Map<string, Store>, _tally: Map<string, StoreTally>): Promise<void> {
  const { env, settings } = ctx;
  const now = Date.now();
  const lastSeen = Number(settings.agent_last_seen || 0);
  if (lastSeen && now - lastSeen < AGENT_STALE_MS) return;
  const reason = lastSeen
    ? `家中電腦監控程式已 ${Math.round((now - lastSeen) / 60000)} 分鐘沒有回報（電腦可能關機、睡眠或斷網）`
    : '家中電腦監控程式尚未安裝';
  const stmts: D1PreparedStatement[] = [];
  for (const p of products) {
    if (p.status !== 'SITE_ERROR') {
      stmts.push(env.DB.prepare('INSERT INTO stock_history (product_id, from_status, to_status, reason, price, at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(p.id, p.status, 'SITE_ERROR', reason, p.current_price, now));
    }
    stmts.push(env.DB.prepare('UPDATE products SET status = ?, status_reason = ?, last_checked_at = ? WHERE id = ?').bind('SITE_ERROR', reason, now, p.id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  if (lastSeen && settings.agent_alert_open !== '1') {
    await enqueue(env, 'system_alert', null, `agent:${lastSeen}`, agentOfflineEmail(Math.round((now - lastSeen) / 60000), now), now);
    await setSetting(env, 'agent_alert_open', '1');
  }
}

/** 家中電腦重新回報時呼叫：寄「已恢復」 */
export async function agentRecovered(env: Env, settings: Record<string, string>): Promise<void> {
  if (settings.agent_alert_open !== '1') return;
  const now = Date.now();
  await enqueue(env, 'system_recovered', null, `agent-rec:${now}`, recoveredEmail({ name: '家中電腦監控程式', id: 'agent' } as Store, now), now);
  await setSetting(env, 'agent_alert_open', '0');
}

export interface IngestItem { id: string; status?: number; head?: string; soldOut?: boolean; error?: string }

/** 處理 Apps Script 回報的 momo 頁面資料：與 Worker 自行抓取時用完全相同的判斷邏輯 */
export async function ingestMomo(env: Env, items: IngestItem[]): Promise<{ processed: number; restocks: number }> {
  const settings = await getSettings(env);
  const stores = await getStores(env);
  const store = stores.get('momo')!;
  const products = (await getProducts(env)).filter((p) => p.store_id === 'momo' && p.enabled);
  const ctx: RunContext = { env, now: Date.now(), settings, listingCache: new Map() };
  const tally = new Map<string, StoreTally>();
  let processed = 0, restocks = 0;
  for (const it of items) {
    const p = products.find((x) => x.external_id === String(it.id));
    if (!p) continue;
    let r: CheckResult;
    if (it.error || !it.status) {
      r = { status: 'SITE_ERROR', reason: `Apps Script 讀取失敗：${it.error || '無回應'}`, confidence: 'high', failure: 'transport', source: 'html' };
    } else {
      const html = String(it.head || '').slice(0, 400_000) + (it.soldOut ? '<!-- 售完補貨中 -->' : '');
      r = (it.status >= 500)
        ? { status: 'SITE_ERROR', reason: `momo 回應 HTTP ${it.status}`, confidence: 'high', failure: 'transport', source: 'html', httpStatus: it.status }
        : transportBlock(it.status, html) ?? parseMomo(p, html, it.status);
    }
    r.reason = `${r.reason}（經 Apps Script）`;
    const out = await processResult(ctx, p, store, r, 0, tally);
    processed++;
    if (out.restock) restocks++;
  }
  for (const [storeId, t] of tally) {
    if (t.ok > 0) await env.DB.prepare('UPDATE stores SET consecutive_failures = 0, last_success_at = ? WHERE id = ?').bind(Date.now(), storeId).run();
    else if (t.fail > 0) await env.DB.prepare('UPDATE stores SET consecutive_failures = consecutive_failures + 1 WHERE id = ?').bind(storeId).run();
  }
  await setSetting(env, 'ingest_last_at', String(Date.now()));
  await sendPending(env);
  await evaluateStoreAlerts(env, settings);
  await sendPending(env);
  return { processed, restocks };
}

function transportBlock(status: number, html: string): CheckResult | null {
  const why = detectBlock(status, html);
  return why ? { status: 'BLOCKED', reason: why, confidence: 'high', failure: 'blocked', source: 'html', httpStatus: status } : null;
}
