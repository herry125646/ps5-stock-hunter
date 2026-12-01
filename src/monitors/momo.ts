import type { CheckResult, Env, Product } from '../types';
import {
  checkPrice, fetchPage, getMeta, getTitleTag, headOf, parsePrice, transportFailure, verifyIdentity,
} from './common';

/**
 * momo 監控模組
 *
 * 實測（2026-12-01）：momo 商品頁 /product/{品號} 的伺服器端 HTML 帶有
 *   <meta property="product:availability" content="out of stock">
 *   <meta property="product:price:amount" content="18,180">
 *   <meta property="product:retailer_item_id" content="14882040">
 * 不需執行 JavaScript。注意：缺貨時頁面仍顯示「預計明天前到貨」，因此不可用頁面文字判斷庫存。
 */
export function momoUrl(env: Env, externalId: string): string {
  const base = env.MOMO_BASE || 'https://www.momoshop.com.tw';
  return `${base}/product/${encodeURIComponent(externalId)}`;
}

export async function checkMomo(p: Product, env: Env): Promise<CheckResult> {
  const r = await fetchPage(momoUrl(env, p.external_id));
  const fail = transportFailure(r);
  if (fail) return fail;
  return parseMomo(p, r.html, r.status);
}

/** 純函式：給定 HTML 判斷狀態（單元測試使用） */
export function parseMomo(p: Product, html: string, httpStatus = 200): CheckResult {
  const base = { source: 'html' as const, httpStatus };
  if (httpStatus === 404 || html.includes('查無此商品') || html.includes('商品已下架')) {
    return { ...base, status: 'NOT_FOUND', reason: '商品頁不存在或已下架', confidence: 'high', failure: 'soft' };
  }
  if (httpStatus >= 400) {
    return { ...base, status: 'SITE_ERROR', reason: `網站回應 HTTP ${httpStatus}`, confidence: 'high', failure: 'transport' };
  }

  const head = headOf(html);
  const rawTitle = getMeta(head, 'og:title') || getTitleTag(head) || '';
  const title = rawTitle.replace(/\s*-\s*momo購物網.*$/, '').trim();
  const image = getMeta(head, 'og:image');
  const availability = (getMeta(head, 'product:availability') || '').toLowerCase().trim();
  const price = parsePrice(getMeta(head, 'product:price:amount'));
  const itemId = getMeta(head, 'product:retailer_item_id');

  const info = { ...base, title: title || null, image, price };

  if (!title) {
    return { ...info, status: 'UNKNOWN', reason: '頁面沒有商品標題，可能改版或被導向其他頁面', confidence: 'high', failure: 'soft' };
  }
  if (itemId && itemId !== p.external_id) {
    return { ...info, status: 'UNKNOWN', reason: `頁面品號 ${itemId} 與設定 ${p.external_id} 不符`, confidence: 'high', failure: 'soft' };
  }
  const id = verifyIdentity(p, title, '');
  if (!id.ok) return { ...info, status: 'UNKNOWN', reason: id.reason!, confidence: 'high', failure: 'soft' };

  if (!availability) {
    return {
      ...info, status: 'UNKNOWN', confidence: 'high', failure: 'soft',
      reason: '找不到 product:availability 庫存欄位（momo 可能改版，需更新解析器）',
    };
  }

  const soldOutText = html.includes('售完補貨中');

  switch (availability) {
    case 'in stock':
    case 'instock':
    case 'limited availability': {
      if (price == null) {
        return { ...info, status: 'UNKNOWN', confidence: 'high', failure: 'soft', reason: '庫存欄位顯示有貨，但讀不到價格，暫不判定' };
      }
      const priceIssue = checkPrice(p, price);
      if (priceIssue) return { ...info, status: 'UNKNOWN', confidence: 'high', failure: 'soft', reason: priceIssue };
      if (soldOutText) {
        // 庫存欄位是 momo 官方結構化資料，以它為準；但文字矛盾時改為「需二次確認」再通知，降低誤報
        return { ...info, status: 'IN_STOCK', confidence: 'low', reason: '庫存欄位 = in stock，但頁面仍出現「售完補貨中」字樣（需二次確認）' };
      }
      return { ...info, status: 'IN_STOCK', confidence: 'high', reason: 'momo 庫存欄位 = in stock，型號與價格均吻合' };
    }
    case 'out of stock':
    case 'outofstock':
    case 'sold out':
      return soldOutText
        ? { ...info, status: 'RESTOCKING', confidence: 'high', reason: 'momo 庫存欄位 = out of stock，頁面顯示售完補貨中' }
        : { ...info, status: 'OUT_OF_STOCK', confidence: 'high', reason: 'momo 庫存欄位 = out of stock' };
    case 'preorder':
    case 'pre-order':
    case 'available for order': {
      const priceIssue = checkPrice(p, price);
      if (priceIssue || price == null) {
        return { ...info, status: 'UNKNOWN', confidence: 'high', failure: 'soft', reason: priceIssue || '預購但讀不到價格' };
      }
      return { ...info, status: 'PREORDER_OPEN', confidence: 'high', reason: `momo 庫存欄位 = ${availability}（可下單）` };
    }
    case 'discontinued':
      return { ...info, status: 'OUT_OF_STOCK', confidence: 'high', reason: 'momo 標示商品已停售' };
    default:
      return { ...info, status: 'UNKNOWN', confidence: 'high', failure: 'soft', reason: `無法辨識的庫存值「${availability}」` };
  }
}
