export interface Env {
  DB: D1Database;
  // Email（Gmail SMTP）
  GMAIL_USER?: string;
  GMAIL_APP_PASSWORD?: string;
  NOTIFY_TO?: string;
  EMAIL_MODE?: string; // smtp | log
  SMTP_HOST?: string;   // 預設 smtp.gmail.com（測試時可改）
  SMTP_PORT?: string;   // 預設 465
  SMTP_SECURE?: string; // 預設 true
  // 儀表板
  DASHBOARD_PASSWORD?: string;
  SESSION_SECRET?: string;
  PUBLIC_URL?: string;
  // 外部心跳（healthchecks.io）
  HEALTHCHECK_PING_URL?: string;
  // 外部回報（Google Apps Script → /api/ingest）
  INGEST_TOKEN?: string;
  MOMO_CLOUD?: string; // 測試用：雲端直接讀 momo
  // Cloudflare Browser Run（PChome 商品頁渲染）
  CF_ACCOUNT_ID?: string;
  CF_BR_TOKEN?: string;
  BR_API_BASE?: string;
  // 測試用覆寫
  TEST_MODE?: string;
  MOMO_BASE?: string;
  PCHOME_BASE?: string;
}

export type Status =
  | 'IN_STOCK'           // 有貨，可直接購買
  | 'OUT_OF_STOCK'       // 缺貨
  | 'RESTOCKING'         // 售完補貨中
  | 'NOTIFY_ME'          // 可訂購時通知我 / 到貨通知我
  | 'PREORDER_UPCOMING'  // 預購中（尚未開放下單）
  | 'PREORDER_OPEN'      // 已開放預購（可下單）
  | 'NOT_FOUND'          // 商品頁面不存在
  | 'SITE_ERROR'         // 網站暫時無法讀取
  | 'BLOCKED'            // 被網站限制或要求驗證
  | 'UNKNOWN';           // 無法確認庫存（待確認）

export type FailureKind = 'transport' | 'blocked' | 'soft' | 'renderer';

export interface CheckResult {
  status: Status;
  reason: string;
  confidence: 'high' | 'low';
  price?: number | null;
  title?: string | null;
  image?: string | null;
  httpStatus?: number;
  failure?: FailureKind;     // 有值代表「沒有取得可信的庫存結論」
  source: 'html' | 'listing' | 'render' | 'carry';
  retryAfterSec?: number;    // 建議退避秒數
  productPatch?: Record<string, unknown>; // 模組要寫回商品的欄位（例如 listing_state）
}

export interface Product {
  id: number;
  store_id: string;
  external_id: string;
  url: string;
  listing_url: string | null;
  name: string;
  model: string | null;
  match_terms: string;
  exclude_terms: string;
  price_min: number | null;
  price_max: number | null;
  reference_price: number | null;
  category: string;
  bundle_note: string | null;
  priority: number;
  hunt_target: number;
  enabled: number;
  interval_sec: number | null;
  image_url: string | null;
  page_title: string | null;
  status: Status;
  status_reason: string | null;
  definitive_status: Status | null;
  pending_confirm: number;
  current_price: number | null;
  last_checked_at: number | null;
  last_success_at: number | null;
  last_restock_at: number | null;
  last_notified_price: number | null;
  consecutive_failures: number;
  next_check_at: number;
  listing_state: string | null;
  last_render_at: number | null;
  last_render_status: Status | null;
  last_render_reason: string | null;
  created_at: number;
}

export interface Store {
  id: string;
  name: string;
  module: string;
  default_interval_sec: number;
  hunt_interval_sec: number;
  enabled: number;
  consecutive_failures: number;
  last_success_at: number | null;
  last_error_at: number | null;
  last_error: string | null;
  alert_open: number;
  notes: string | null;
}

export type Settings = Record<string, string>;

/** 單次排程執行期間共用的狀態（快取分類頁、Browser Run 配額等） */
export interface RunContext {
  env: Env;
  now: number;
  settings: Settings;
  listingCache: Map<string, Promise<ListingFetch>>;
}

export interface ListingFetch {
  ok: boolean;
  html?: string;
  httpStatus?: number;
  error?: string;
  blocked?: boolean;
}
