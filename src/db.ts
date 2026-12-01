import type { Env, Product, Settings, Store } from './types';

export async function getSettings(env: Env): Promise<Settings> {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const s: Settings = {};
  for (const r of results) s[r.key] = r.value ?? '';
  return s;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value).run();
}

export async function getStores(env: Env): Promise<Map<string, Store>> {
  const { results } = await env.DB.prepare('SELECT * FROM stores').all<Store>();
  return new Map(results.map((s) => [s.id, s]));
}

export async function getProducts(env: Env): Promise<Product[]> {
  const { results } = await env.DB.prepare('SELECT * FROM products ORDER BY priority DESC, id ASC').all<Product>();
  return results;
}

export async function getProduct(env: Env, id: number): Promise<Product | null> {
  return env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first<Product>();
}

const PRODUCT_COLUMNS = new Set([
  'url', 'listing_url', 'name', 'model', 'match_terms', 'exclude_terms', 'price_min', 'price_max', 'reference_price',
  'category', 'bundle_note', 'priority', 'hunt_target', 'enabled', 'interval_sec', 'image_url', 'page_title', 'status',
  'status_reason', 'definitive_status', 'pending_confirm', 'current_price', 'last_checked_at', 'last_success_at',
  'last_restock_at', 'last_notified_price', 'consecutive_failures', 'next_check_at', 'listing_state', 'last_render_at',
  'last_render_status', 'last_render_reason',
]);

export function productUpdateStmt(env: Env, id: number, fields: Record<string, unknown>): D1PreparedStatement | null {
  const keys = Object.keys(fields).filter((k) => PRODUCT_COLUMNS.has(k));
  if (keys.length === 0) return null;
  const sql = `UPDATE products SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  return env.DB.prepare(sql).bind(...keys.map((k) => (fields[k] === undefined ? null : fields[k])), id);
}

export async function updateProduct(env: Env, id: number, fields: Record<string, unknown>): Promise<void> {
  const st = productUpdateStmt(env, id, fields);
  if (st) await st.run();
}

/** 以台北時間顯示（UTC+8，台灣無日光節約時間） */
export function fmtTaipei(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
