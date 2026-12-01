-- 初始通路、商品與設定。重複執行不會產生重複資料。

INSERT OR IGNORE INTO stores (id, name, module, default_interval_sec, hunt_interval_sec, notes) VALUES
  ('momo',   'momo 購物網',  'momo',   60, 30, '伺服器端 HTML 內含 product:availability 欄位，以一般 HTTP 讀取'),
  ('pchome', 'PChome 24h',   'pchome', 60, 60, '分類頁快速訊號（到貨通知我）＋ Cloudflare Browser Run 渲染商品頁確認'),
  ('jsonld', '其他通路（通用）', 'jsonld', 120, 60, '讀取 schema.org JSON-LD / meta 結構化資料，適用多數電商');

-- momo 光碟版 CFI-2118A01（品號 14881502）
INSERT OR IGNORE INTO products (store_id, external_id, url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, priority, created_at)
VALUES ('momo', '14881502', 'https://www.momoshop.com.tw/product/14881502',
  'PS5 Slim 光碟版主機', 'CFI-2118A01',
  '["CFI-2118A01"]',
  '["二手","福利品","中古","水貨","日版","港版","光碟機單","直立架"]',
  15000, 26000, 20180, 'console', 10, CAST(strftime('%s','now') AS INTEGER) * 1000);

-- momo 數位版 CFI-2118B01（品號 14882040）
INSERT OR IGNORE INTO products (store_id, external_id, url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, priority, created_at)
VALUES ('momo', '14882040', 'https://www.momoshop.com.tw/product/14882040',
  'PS5 Slim 數位版主機', 'CFI-2118B01',
  '["CFI-2118B01"]',
  '["二手","福利品","中古","水貨","日版","港版","光碟機單","直立架"]',
  13000, 24000, 18180, 'console', 10, CAST(strftime('%s','now') AS INTEGER) * 1000);

-- PChome 光碟版（使用者指定 DGBJG9-1900KBPTW）
INSERT OR IGNORE INTO products (store_id, external_id, url, listing_url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, priority, created_at)
VALUES ('pchome', 'DGBJG9-1900KBPTW', 'https://24h.pchome.com.tw/prod/DGBJG9-1900KBPTW',
  'https://24h.pchome.com.tw/store/DGBJG9',
  'PS5 Slim 光碟版 輕薄型主機', 'CFI-2118A01',
  '["CFI-2118A01","CFI-2018A01"]',
  '["二手","福利品","中古","水貨","日版","港版","直立架"]',
  15000, 26000, 20180, 'console', 8, CAST(strftime('%s','now') AS INTEGER) * 1000);

-- PChome 光碟版（分類頁上另一個光碟版賣場 DGBJG9-1900KFREG）
INSERT OR IGNORE INTO products (store_id, external_id, url, listing_url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, priority, created_at)
VALUES ('pchome', 'DGBJG9-1900KFREG', 'https://24h.pchome.com.tw/prod/DGBJG9-1900KFREG',
  'https://24h.pchome.com.tw/store/DGBJG9',
  'PS5 遊戲主機（光碟版）', 'CFI-2118A01',
  '["CFI-2118A01","CFI-2018A01"]',
  '["二手","福利品","中古","水貨","日版","港版","直立架"]',
  15000, 26000, 20180, 'console', 8, CAST(strftime('%s','now') AS INTEGER) * 1000);

-- PChome 數位版（DGBJG9-1900K6UX3，規格 CFI-2118B01）
INSERT OR IGNORE INTO products (store_id, external_id, url, listing_url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, priority, created_at)
VALUES ('pchome', 'DGBJG9-1900K6UX3', 'https://24h.pchome.com.tw/prod/DGBJG9-1900K6UX3',
  'https://24h.pchome.com.tw/store/DGBJG9',
  'PS5 Slim 數位版主機', 'CFI-2118B01',
  '["CFI-2118B01"]',
  '["二手","福利品","中古","水貨","日版","港版","直立架"]',
  13000, 24000, 18180, 'console', 8, CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('paused', '0'),
  ('hunt_mode', '0'),
  ('price_drop_pct', '5'),
  ('alert_after_failures', '5'),
  ('render_interval_min', '30'),
  ('render_daily_cap', '90'),
  ('log_retention_days', '30'),
  ('seeded', '1');
