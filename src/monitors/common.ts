import type { CheckResult, Product } from '../types';

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 PS5StockHunter/1.0';

export interface PageResponse {
  ok: boolean;              // 有拿到 HTTP 回應
  status: number;
  html: string;
  finalUrl: string;
  durationMs: number;
  error?: string;           // 連線錯誤、逾時
}

export async function fetchPage(url: string, timeoutMs = 15000): Promise<PageResponse> {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort('timeout'), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.6',
        'Cache-Control': 'no-cache',
      },
    });
    const html = await res.text();
    return { ok: true, status: res.status, html, finalUrl: res.url || url, durationMs: Date.now() - started };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, status: 0, html: '', finalUrl: url, durationMs: Date.now() - started, error: msg || 'fetch failed' };
  } finally {
    clearTimeout(timer);
  }
}

/** 取 <head> 範圍（meta 都在裡面），避免對整頁做昂貴的搜尋 */
export function headOf(html: string): string {
  const i = html.indexOf('</head>');
  return i > 0 ? html.slice(0, i) : html.slice(0, 200_000);
}

const META_RE_CACHE = new Map<string, RegExp[]>();

export function getMeta(head: string, key: string): string | null {
  let res = META_RE_CACHE.get(key);
  if (!res) {
    const k = key.replace(/[.*+?^${}()|[\]\\:]/g, '\\$&');
    res = [
      new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${k}["'][^>]*content=["']([^"']*)["']`, 'i'),
      new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name|itemprop)=["']${k}["']`, 'i'),
    ];
    META_RE_CACHE.set(key, res);
  }
  for (const re of res) {
    const m = head.match(re);
    if (m) return decodeEntities(m[1]).trim();
  }
  return null;
}

export function getTitleTag(head: string): string | null {
  const m = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).trim() : null;
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

export function parsePrice(s: string | null | undefined): number | null {
  if (!s) return null;
  const digits = s.replace(/[^\d.]/g, '');
  if (!digits) return null;
  const n = Math.round(Number(digits));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** CAPTCHA / 反爬蟲 / 存取被拒頁面偵測。只記錄，不嘗試繞過。 */
export function detectBlock(status: number, html: string): string | null {
  if (status === 403) return 'HTTP 403：網站拒絕存取';
  if (status === 429) return 'HTTP 429：請求過於頻繁，已被限流';
  const sample = html.length > 60_000 ? html.slice(0, 60_000) : html;
  const lower = sample.toLowerCase();
  const markers: [string, string][] = [
    ['g-recaptcha', '頁面要求 reCAPTCHA 驗證'],
    ['h-captcha', '頁面要求 hCaptcha 驗證'],
    ['cf-challenge', '頁面出現 Cloudflare 驗證'],
    ['challenge-platform', '頁面出現安全驗證'],
    ['access denied', '頁面顯示 Access Denied'],
    ['request unsuccessful', '頁面顯示請求遭拒（反爬蟲）'],
    ['are you a robot', '頁面詢問是否為機器人'],
  ];
  for (const [m, why] of markers) if (lower.includes(m)) return why;
  if (sample.includes('請輸入驗證碼') || sample.includes('機器人驗證')) return '頁面要求輸入驗證碼';
  return null;
}

export function parseTerms(json: string): string[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function norm(s: string): string {
  return s.toUpperCase().replace(/[\s\-_－–—()（）]/g, '');
}

/** 商品身分驗證：型號/關鍵字至少吻合其一，標題不可含排除字 */
export function verifyIdentity(p: Product, title: string, pageText: string): { ok: boolean; reason?: string } {
  const exclude = parseTerms(p.exclude_terms);
  for (const t of exclude) {
    if (title.includes(t)) return { ok: false, reason: `標題含排除字「${t}」，可能不是目標商品` };
  }
  const match = parseTerms(p.match_terms);
  if (match.length === 0) return { ok: true };
  const hay = norm(title + ' ' + pageText);
  for (const t of match) if (hay.includes(norm(t))) return { ok: true };
  return { ok: false, reason: `頁面找不到型號/關鍵字（${match.join('、')}），可能商品已更換` };
}

export function checkPrice(p: Product, price: number | null | undefined): string | null {
  if (price == null) return null;
  if (p.price_min != null && price < p.price_min) return `價格 NT$${price.toLocaleString()} 低於合理下限 NT$${p.price_min.toLocaleString()}（疑似非主機或錯價）`;
  if (p.price_max != null && price > p.price_max) return `價格 NT$${price.toLocaleString()} 高於合理上限 NT$${p.price_max.toLocaleString()}（疑似組合包或異常）`;
  return null;
}

export function transportFailure(r: PageResponse): CheckResult | null {
  if (!r.ok) {
    return {
      status: 'SITE_ERROR', reason: `連線失敗：${r.error}`, confidence: 'high',
      failure: 'transport', source: 'html', httpStatus: 0,
    };
  }
  if (r.status >= 500) {
    return {
      status: 'SITE_ERROR', reason: `網站回應 HTTP ${r.status}`, confidence: 'high',
      failure: 'transport', source: 'html', httpStatus: r.status,
    };
  }
  const blocked = detectBlock(r.status, r.html);
  if (blocked) {
    return {
      status: 'BLOCKED', reason: blocked, confidence: 'high', failure: 'blocked', source: 'html',
      httpStatus: r.status, retryAfterSec: r.status === 429 ? 600 : 300,
    };
  }
  return null;
}

/** 將頁面文字中的連續空白壓縮，方便關鍵字比對 */
export function textOf(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
}
