import type { CheckResult, Product, Status } from '../types';
import { checkPrice, fetchPage, getMeta, getTitleTag, headOf, parsePrice, textOf, transportFailure, verifyIdentity } from './common';

/**
 * 通用結構化資料模組：讀取 schema.org Product/Offer（JSON-LD）或 product:availability meta。
 * 適用於多數把庫存寫在伺服器端 HTML 的電商（例如部分 Yahoo 購物中心、品牌官網商品頁）。
 * 頁面若完全靠 JavaScript 載入庫存，此模組會回報「無法確認」而不是缺貨。
 */
export async function checkJsonLd(p: Product): Promise<CheckResult> {
  const r = await fetchPage(p.url);
  const fail = transportFailure(r);
  if (fail) return fail;
  if (r.status === 404) return { status: 'NOT_FOUND', reason: '商品頁 404', confidence: 'high', failure: 'soft', source: 'html', httpStatus: 404 };
  if (r.status >= 400) return { status: 'SITE_ERROR', reason: `HTTP ${r.status}`, confidence: 'high', failure: 'transport', source: 'html', httpStatus: r.status };
  return parseJsonLd(p, r.html);
}

function mapAvailability(v: string): Status | null {
  const s = v.toLowerCase().replace(/^https?:\/\/schema\.org\//, '').replace(/[\s_-]/g, '');
  if (['instock', 'limitedavailability', 'onlineonly', 'instoreonly'].includes(s)) return 'IN_STOCK';
  if (['outofstock', 'soldout', 'discontinued'].includes(s)) return 'OUT_OF_STOCK';
  if (['preorder', 'presale', 'availablefororder'].includes(s)) return 'PREORDER_OPEN';
  if (s === 'backorder') return 'RESTOCKING';
  return null;
}

interface Offer { availability?: string; price?: string | number; lowPrice?: string | number }

function collectOffers(node: unknown, out: { name?: string; image?: string; offers: Offer[] }): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => collectOffers(n, out)); return; }
  const o = node as Record<string, unknown>;
  const type = String(o['@type'] ?? '');
  if (type.includes('Product')) {
    if (!out.name && typeof o.name === 'string') out.name = o.name;
    if (!out.image) out.image = Array.isArray(o.image) ? String(o.image[0]) : typeof o.image === 'string' ? o.image : undefined;
    const offers = o.offers;
    if (offers) (Array.isArray(offers) ? offers : [offers]).forEach((of) => {
      if (of && typeof of === 'object') {
        const x = of as Record<string, unknown>;
        if (Array.isArray(x.offers)) x.offers.forEach((y) => out.offers.push(y as Offer));
        else out.offers.push(x as Offer);
      }
    });
  }
  if (o['@graph']) collectOffers(o['@graph'], out);
}

export function parseJsonLd(p: Product, html: string): CheckResult {
  const head = headOf(html);
  const data: { name?: string; image?: string; offers: Offer[] } = { offers: [] };
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try { collectOffers(JSON.parse(m[1].trim()), data); } catch { /* 忽略壞掉的 JSON-LD */ }
  }
  const title = data.name || getMeta(head, 'og:title') || getTitleTag(head) || '';
  const image = data.image || getMeta(head, 'og:image');
  let status: Status | null = null;
  let price: number | null = null;
  for (const of of data.offers) {
    const s = of.availability ? mapAvailability(String(of.availability)) : null;
    const pr = parsePrice(String(of.price ?? of.lowPrice ?? ''));
    if (s === 'IN_STOCK' || s === 'PREORDER_OPEN') { status = s; price = pr; break; }
    if (s && !status) { status = s; price = pr; }
  }
  if (!status) {
    const meta = getMeta(head, 'product:availability') || getMeta(head, 'og:availability');
    if (meta) status = mapAvailability(meta);
    price = price ?? parsePrice(getMeta(head, 'product:price:amount'));
  }
  const info = { source: 'html' as const, title: title || null, image, price };
  if (!title) return { ...info, status: 'UNKNOWN', reason: '找不到商品標題', confidence: 'high', failure: 'soft' };
  const id = verifyIdentity(p, title, textOf(html).slice(0, 200_000));
  if (!id.ok) return { ...info, status: 'UNKNOWN', reason: id.reason!, confidence: 'high', failure: 'soft' };
  if (!status) return { ...info, status: 'UNKNOWN', reason: '頁面沒有結構化庫存資料（此通路可能需要專屬模組）', confidence: 'high', failure: 'soft' };
  if (status === 'IN_STOCK' || status === 'PREORDER_OPEN') {
    const issue = checkPrice(p, price);
    if (issue || price == null) return { ...info, status: 'UNKNOWN', reason: issue || '有貨但讀不到價格', confidence: 'high', failure: 'soft' };
    // 通用模組未經個別網站驗證 → 需二次確認
    return { ...info, status, reason: `結構化資料顯示 ${status === 'IN_STOCK' ? '有貨' : '可預購'}`, confidence: 'low' };
  }
  return { ...info, status, reason: '結構化資料顯示不可購買', confidence: 'high' };
}
