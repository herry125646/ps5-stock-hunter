-- 第二批通路：由家中電腦以真實瀏覽器監控（module = 'agent'）
INSERT OR IGNORE INTO stores (id, name, module, default_interval_sec, hunt_interval_sec, notes) VALUES
  ('tk3c',  '燦坤線上購物',    'agent', 60, 30, '家中電腦以瀏覽器讀取商品頁按鈕'),
  ('yahoo', 'Yahoo 購物中心', 'agent', 60, 30, '家中電腦以瀏覽器讀取商品頁按鈕'),
  ('acer',  'Acer 官方商城',  'agent', 60, 30, '家中電腦以瀏覽器讀取商品頁按鈕');

UPDATE stores SET notes = '商品頁會擋雲端機房連線，由家中電腦讀取 product:availability 欄位' WHERE id = 'momo';
UPDATE stores SET notes = '家中電腦以瀏覽器讀取商品頁；家中電腦離線時改用雲端讀取分類頁' WHERE id = 'pchome';

INSERT OR IGNORE INTO products (store_id, external_id, url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, priority, created_at)
VALUES ('pchome', 'DGBJG9-1900JOIZX', 'https://24h.pchome.com.tw/prod/DGBJG9-1900JOIZX',
  'PS5 遊戲主機（光碟版）', 'CFI-2118A01', '["CFI-2118A01","CFI-2018A01","光碟版"]',
  '["二手","福利品","中古","水貨","日版","港版","直立架"]', 15000, 26000, 20180, 'console', 8,
  CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO products (store_id, external_id, url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, priority, created_at)
VALUES ('tk3c', '263750', 'https://www.tk3c.com/product/263750',
  'PS5 光碟版主機 (1TB)', 'CFI-2118A01', '["CFI-2118A01","CFI-2018A01","PlayStation 5"]',
  '["二手","福利品","中古","水貨","組合"]', 15000, 26000, 20180, 'console', 6,
  CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO products (store_id, external_id, url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, priority, created_at)
VALUES ('acer', '0042704', 'https://store.acer.com/zh-tw/marketplace-games-0042704',
  'PS5 Slim 數位版主機', 'CFI-2118B01', '["數位版","PlayStation"]',
  '["二手","福利品","中古","水貨","Pro"]', 13000, 24000, 17989, 'console', 6,
  CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO products (store_id, external_id, url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, bundle_note, priority, created_at)
VALUES ('yahoo', '12364894', 'https://tw.buy.yahoo.com/gdsale/PlayStation-PS5-Slim-光碟版主機-PS-隨機遊戲-4-台灣公司貨-12364894.html',
  'PS5 Slim 光碟版主機＋PS 隨機遊戲×4', 'CFI-2118A01', '["光碟版","PS5"]',
  '["二手","福利品","中古","水貨"]', 26000, 36000, 31980, 'bundle', '主機＋PS 隨機遊戲 4 款（台灣公司貨）', 3,
  CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO products (store_id, external_id, url, name, model, match_terms, exclude_terms,
  price_min, price_max, reference_price, category, bundle_note, priority, created_at)
VALUES ('yahoo', '12364893', 'https://tw.buy.yahoo.com/gdsale/PlayStation-PS5-Slim-數位版主機-PS-隨機遊戲-4-台灣公司貨-12364893.html',
  'PS5 Slim 數位版主機＋PS 隨機遊戲×4', 'CFI-2118B01', '["數位版","PS5"]',
  '["二手","福利品","中古","水貨"]', 23000, 33000, 28980, 'bundle', '主機＋PS 隨機遊戲 4 款（台灣公司貨）', 3,
  CAST(strftime('%s','now') AS INTEGER) * 1000);
