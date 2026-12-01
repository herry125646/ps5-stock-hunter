import type { CheckResult, Product, RunContext, Store } from '../types';
import { checkMomo } from './momo';
import { checkPchome } from './pchome';
import { checkJsonLd } from './jsonld';

export async function runCheck(p: Product, store: Store, ctx: RunContext, opts: { forceRender?: boolean } = {}): Promise<CheckResult> {
  try {
    switch (store.module) {
      case 'momo': return await checkMomo(p, ctx.env);
      case 'pchome': return await checkPchome(p, ctx, opts);
      case 'jsonld': return await checkJsonLd(p);
      default:
        return { status: 'UNKNOWN', reason: `未知的監控模組 ${store.module}`, confidence: 'high', failure: 'soft', source: 'html' };
    }
  } catch (e) {
    // 任何未預期例外都不能被當成「缺貨」
    return {
      status: 'UNKNOWN', confidence: 'high', failure: 'soft', source: 'html',
      reason: `監控模組例外：${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** 從使用者貼上的網址或編號推斷通路與商品編號 */
export function parseProductInput(input: string): { store_id: string; external_id: string; url: string } | null {
  const s = input.trim();
  let m = s.match(/momoshop\.com\.tw\/(?:product\/|goods\/GoodsDetail\.jsp\?i_code=)(\d+)/);
  if (m) return { store_id: 'momo', external_id: m[1], url: `https://www.momoshop.com.tw/product/${m[1]}` };
  m = s.match(/pchome\.com\.tw\/prod\/([A-Z0-9]+-[A-Z0-9]+)/i);
  if (m) return { store_id: 'pchome', external_id: m[1].toUpperCase(), url: `https://24h.pchome.com.tw/prod/${m[1].toUpperCase()}` };
  if (/^\d{6,10}$/.test(s)) return { store_id: 'momo', external_id: s, url: `https://www.momoshop.com.tw/product/${s}` };
  if (/^[A-Z0-9]{6}-[A-Z0-9]{9}$/i.test(s)) return { store_id: 'pchome', external_id: s.toUpperCase(), url: `https://24h.pchome.com.tw/prod/${s.toUpperCase()}` };
  if (/^https?:\/\//.test(s)) {
    const u = new URL(s);
    return { store_id: 'jsonld', external_id: (u.hostname + u.pathname + u.search).slice(0, 200), url: s };
  }
  return null;
}
