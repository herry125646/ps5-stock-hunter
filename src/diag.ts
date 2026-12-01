import type { Env } from './types';
import { setSetting } from './db';

/**
 * 連線診斷：當 settings.diag_request = '1' 時，於下一輪排程測試多種讀取方式，
 * 結果寫入 settings.diag_result（只記錄狀態碼與頁面開頭，不做任何繞過）。
 */
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

export async function runDiagnostics(env: Env, settings: Record<string, string>): Promise<void> {
  if (settings.diag_request !== '1') return;
  await setSetting(env, 'diag_request', '0');
  const tests: [string, string, Record<string, string>][] = [
    ['product+botUA', 'https://www.momoshop.com.tw/product/14882040', { 'User-Agent': CHROME_UA + ' PS5StockHunter/1.0' }],
    ['product+chromeUA', 'https://www.momoshop.com.tw/product/14882040', { 'User-Agent': CHROME_UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-TW,zh;q=0.9' }],
    ['goodsdetail+chromeUA', 'https://www.momoshop.com.tw/goods/GoodsDetail.jsp?i_code=14882040', { 'User-Agent': CHROME_UA, 'Accept-Language': 'zh-TW,zh;q=0.9' }],
    ['mobile+mobileUA', 'https://m.momoshop.com.tw/goods.momo?i_code=14882040', { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-TW,zh;q=0.9' }],
    ['home+chromeUA', 'https://www.momoshop.com.tw/', { 'User-Agent': CHROME_UA }],
    ['trace', 'https://www.cloudflare.com/cdn-cgi/trace', {}],
  ];
  const out: Record<string, unknown> = { at: Date.now() };
  for (const [name, url, headers] of tests) {
    try {
      const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      const t = await r.text();
      out[name] = {
        status: r.status, len: t.length, final: r.url,
        hasAvail: t.includes('product:availability'),
        head: t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, name === 'trace' ? 300 : 160),
      };
    } catch (e) {
      out[name] = { error: e instanceof Error ? e.message : String(e) };
    }
  }
  await setSetting(env, 'diag_result', JSON.stringify(out));
}
