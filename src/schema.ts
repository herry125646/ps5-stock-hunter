import type { Env } from './types';
import initSql from '../migrations/0001_init.sql';
import seedSql from '../migrations/0002_seed.sql';

/**
 * 自動建立資料表與初始資料（Worker 啟動時執行一次）。
 * 讓「Cloudflare 直接連 GitHub 部署」不需要另外執行資料庫遷移指令。
 * - 資料表：CREATE TABLE IF NOT EXISTS，可重複執行。
 * - 初始商品/設定：只在第一次執行（settings.seeded），之後刪除的商品不會被加回來。
 */
let ready = false;

function statements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function ensureSchema(env: Env): Promise<void> {
  if (ready) return;
  await env.DB.batch(statements(initSql).map((s) => env.DB.prepare(s)));
  const seeded = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'seeded'`).first<{ value: string }>();
  if (!seeded) {
    await env.DB.batch(statements(seedSql).map((s) => env.DB.prepare(s)));
    await env.DB.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('seeded', '1')`).run();
  }
  ready = true;
}
