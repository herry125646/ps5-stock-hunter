-- PS5 STOCK HUNTER 資料庫結構（Cloudflare D1 / SQLite）
-- 所有時間欄位皆為 Unix 毫秒（UTC）。

CREATE TABLE IF NOT EXISTS stores (
  id                    TEXT PRIMARY KEY,          -- momo / pchome / jsonld
  name                  TEXT NOT NULL,
  module                TEXT NOT NULL,             -- 監控模組名稱
  default_interval_sec  INTEGER NOT NULL DEFAULT 60,
  hunt_interval_sec     INTEGER NOT NULL DEFAULT 30,
  enabled               INTEGER NOT NULL DEFAULT 1,
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  last_success_at       INTEGER,
  last_error_at         INTEGER,
  last_error            TEXT,
  alert_open            INTEGER NOT NULL DEFAULT 0, -- 是否已寄出異常通知且尚未恢復
  notes                 TEXT
);

CREATE TABLE IF NOT EXISTS products (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id              TEXT NOT NULL REFERENCES stores(id),
  external_id           TEXT NOT NULL,             -- 通路商品編號
  url                   TEXT NOT NULL,
  listing_url           TEXT,                      -- PChome 分類頁（快速訊號）
  name                  TEXT NOT NULL,
  model                 TEXT,
  match_terms           TEXT NOT NULL DEFAULT '[]', -- JSON：頁面須出現其一（型號/關鍵字）
  exclude_terms         TEXT NOT NULL DEFAULT '[]', -- JSON：標題出現即視為非目標商品
  price_min             INTEGER,
  price_max             INTEGER,
  reference_price       INTEGER,
  category              TEXT NOT NULL DEFAULT 'console', -- console / bundle / other
  bundle_note           TEXT,
  priority              INTEGER NOT NULL DEFAULT 0,
  hunt_target           INTEGER NOT NULL DEFAULT 1,
  enabled               INTEGER NOT NULL DEFAULT 1,
  interval_sec          INTEGER,                   -- 覆寫通路預設間隔
  image_url             TEXT,
  page_title            TEXT,
  status                TEXT NOT NULL DEFAULT 'UNKNOWN',
  status_reason         TEXT,
  definitive_status     TEXT,                      -- 最後一次「確定」的狀態（排除讀取失敗/待確認）
  pending_confirm       INTEGER NOT NULL DEFAULT 0,
  current_price         INTEGER,
  last_checked_at       INTEGER,
  last_success_at       INTEGER,
  last_restock_at       INTEGER,
  last_notified_price   INTEGER,
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  next_check_at         INTEGER NOT NULL DEFAULT 0,
  listing_state         TEXT,                      -- notify / ambiguous / absent
  last_render_at        INTEGER,
  last_render_status    TEXT,
  last_render_reason    TEXT,
  created_at            INTEGER NOT NULL,
  UNIQUE(store_id, external_id)
);

-- 每次狀態改變一筆
CREATE TABLE IF NOT EXISTS stock_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  INTEGER NOT NULL,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  reason      TEXT,
  price       INTEGER,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_history_product ON stock_history(product_id, at);

-- 每一次「補貨期間」一筆：何時補貨、價格、何時再售完
CREATE TABLE IF NOT EXISTS restock_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  INTEGER NOT NULL,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  price       INTEGER,
  status      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restock_product ON restock_events(product_id, started_at);

CREATE TABLE IF NOT EXISTS price_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  INTEGER NOT NULL,
  price       INTEGER NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_price_history_product ON price_history(product_id, at);

CREATE TABLE IF NOT EXISTS monitor_logs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id   INTEGER,
  store_id     TEXT,
  at           INTEGER NOT NULL,
  status       TEXT NOT NULL,
  reason       TEXT,
  price        INTEGER,
  ok           INTEGER NOT NULL,       -- 1 = 成功取得確定狀態
  failure_kind TEXT,                   -- transport / blocked / soft
  http_status  INTEGER,
  duration_ms  INTEGER,
  source       TEXT                    -- html / listing / render
);
CREATE INDEX IF NOT EXISTS idx_monitor_logs_at ON monitor_logs(at);
CREATE INDEX IF NOT EXISTS idx_monitor_logs_product ON monitor_logs(product_id, at);

CREATE TABLE IF NOT EXISTS notifications (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,           -- restock / new_channel / price_drop / system_alert / system_recovered / test
  product_id  INTEGER,
  dedupe_key  TEXT NOT NULL UNIQUE,
  subject     TEXT NOT NULL,
  body_html   TEXT NOT NULL,
  body_text   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending / sent / failed
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  created_at  INTEGER NOT NULL,
  sent_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_notifications_status ON notifications(status, created_at);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- 家中電腦回報的最近一次證據（每個商品一筆，供除錯與調整判斷規則）
CREATE TABLE IF NOT EXISTS evidence (
  product_id INTEGER PRIMARY KEY,
  at         INTEGER NOT NULL,
  data       TEXT NOT NULL
);
