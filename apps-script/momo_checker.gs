/**
 * PS5 STOCK HUNTER — momo 檢查程式（Google Apps Script）
 *
 * 為什麼需要它：momo 會拒絕來自 Cloudflare Workers 的連線（實測 HTTP 403 Access Denied），
 * 所以 momo 改由你自己的 Google 帳號每分鐘讀取一次商品頁，再把頁面資料回報給監控系統判斷。
 * 判斷邏輯、通知、去重全部仍在監控系統裡，這支程式只負責「讀頁面、回報」。
 *
 * 安裝（只需一次）：
 *   1. 打開 https://script.google.com → 新專案 → 把這整份程式貼上（取代原本內容）
 *   2. 上方函式選單選「setup」→ 按「執行」→ 依畫面授權（會要求「連線至外部服務」）
 *   3. 完成。之後每分鐘自動執行，電腦關機也會繼續跑。
 */

const WORKER_URL = '__WORKER_URL__';   // 例如 https://ps5-stock-hunter.xxxx.workers.dev
const TOKEN = '__INGEST_TOKEN__';

function check() {
  const headers = { 'X-Ingest-Token': TOKEN };
  const t = UrlFetchApp.fetch(WORKER_URL + '/api/ingest/targets', { headers: headers, muteHttpExceptions: true });
  if (t.getResponseCode() !== 200) throw new Error('取得監控清單失敗：HTTP ' + t.getResponseCode());
  const ids = JSON.parse(t.getContentText()).ids || [];
  if (!ids.length) return;

  const requests = ids.map(function (id) {
    return {
      url: 'https://www.momoshop.com.tw/product/' + encodeURIComponent(id),
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'Accept-Language': 'zh-TW,zh;q=0.9' },
    };
  });

  let responses = [];
  try {
    responses = UrlFetchApp.fetchAll(requests);
  } catch (e) {
    responses = requests.map(function (r) {
      try { return UrlFetchApp.fetch(r.url, r); } catch (err) { return { error: String(err) }; }
    });
  }

  const results = responses.map(function (r, i) {
    if (r.error) return { id: ids[i], error: r.error };
    const html = r.getContentText('UTF-8');
    const end = html.indexOf('</head>');
    return {
      id: ids[i],
      status: r.getResponseCode(),
      head: html.slice(0, end > 0 ? end + 7 : 20000),
      soldOut: html.indexOf('售完補貨中') >= 0,
    };
  });

  UrlFetchApp.fetch(WORKER_URL + '/api/ingest', {
    method: 'post',
    contentType: 'application/json',
    headers: headers,
    payload: JSON.stringify({ results: results }),
    muteHttpExceptions: true,
  });
}

/** 執行一次即可：建立「每分鐘」觸發器，並立刻測試一次 */
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (tr) { ScriptApp.deleteTrigger(tr); });
  ScriptApp.newTrigger('check').timeBased().everyMinutes(1).create();
  check();
  Logger.log('完成：已設定每分鐘檢查 momo，並已回報一次結果。');
}
