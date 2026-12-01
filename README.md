# PS5 STOCK HUNTER

台灣 PS5 Slim 24 小時庫存監控與補貨通知系統。跑在 Cloudflare 免費方案上，你的電腦關機、瀏覽器關閉、Claude 關閉都會持續運作。

- 每分鐘檢查 momo、PChome；搶購模式下 momo 每 30 秒一次
- 補貨時寄 Email 到 `s11013086@gmail.com`，信裡有「網頁購買」與「用 App 開啟」兩個按鈕
- Web 儀表板：即時狀態、補貨歷史、價格走勢、系統健康、設定
- 讀取失敗、被擋、頁面改版一律標為「待確認／無法連線」，**絕不當成缺貨**

---

## 架構

```mermaid
flowchart LR
  subgraph CF["Cloudflare（免費方案）"]
    CRON["Cron 每分鐘觸發"] --> ENG["監控引擎 Worker"]
    ENG <--> D1[("D1 資料庫")]
    ENG --> BR["Browser Run<br/>（PChome 渲染確認）"]
    WEB["儀表板 + API"] <--> D1
  end
  ENG -->|一般 HTTP| MOMO["momo 商品頁<br/>product:availability"]
  ENG -->|一般 HTTP| PCL["PChome 分類頁<br/>到貨通知我"]
  BR --> PCP["PChome 商品頁"]
  ENG -->|SMTP| GMAIL["Gmail → 你的手機"]
  ENG -->|每輪心跳| HC["healthchecks.io<br/>（外部看門狗）"]
  HC -->|監控停止時寄信| GMAIL
  GH["GitHub main 分支"] -->|Actions 自動部署| CF
```

### 為什麼這樣選

| 需求 | 選擇 | 理由 |
|---|---|---|
| 24 小時常駐、免費 | Cloudflare Workers Cron | 官方支援每分鐘排程、不休眠、不需信用卡。Render/Railway 免費方案會休眠或已取消。 |
| 資料庫 | Cloudflare D1（SQLite） | 與 Worker 同平台、免費 5GB、內建 7 天時間回溯，另有每週自動備份。 |
| momo 監控 | 一般 HTTP 讀 `product:availability` | 實測商品頁伺服器端 HTML 就有官方結構化庫存欄位，最快也最穩。 |
| PChome 監控 | 分類頁訊號 ＋ Browser Run 渲染 | 商品頁原始 HTML 永遠寫「加入購物車」（真實按鈕由 JavaScript 載入），只讀 HTML 會一直誤報；庫存 API 被 robots.txt 禁止，因此不使用。 |
| 通知 | Gmail SMTP（應用程式密碼） | 你指定 Gmail。密碼只存在 Cloudflare 加密 Secrets。 |
| 外部健康檢查 | healthchecks.io | 獨立於 Cloudflare：整套監控停止時，由它寄信通知你。 |

一開始規格建議的 Next.js + FastAPI + Supabase + Playwright + Render 共有五個元件，每一個都可能在補貨當下失效，免費方案也會休眠。本系統把監控、API、儀表板合併成一個 Worker，故障點最少。

---

## 監控邏輯

### 十種狀態

| 狀態 | 顏色 | 會觸發補貨信？ |
|---|---|---|
| 有貨，可直接購買 | 綠 | ✅ |
| 已開放預購 | 綠 | ✅ |
| 缺貨 / 售完補貨中 / 可訂購時通知我 / 預購中（尚未開放） | 紅 | — |
| 無法確認（待確認） | 橘 | — |
| 網站暫時無法讀取 / 被網站限制 / 商品頁不存在 | 灰 | — |

### 防誤報

- **身分驗證**：頁面必須出現指定型號（例如 CFI-2118A01）；momo 另外比對品號。標題出現「二手、福利品、水貨…」等排除字則不採用。
- **價格驗證**：價格超出合理區間（預設光碟版 15,000–26,000）會標為待確認，避免把周邊或組合包當成主機。
- **二次確認**：只有低可信度訊號（例如 PChome 只有渲染結果、沒有分類頁佐證）時，系統會在 1 分鐘內再檢查一次，兩次都有貨才寄信。momo 官方庫存欄位與 PChome「分類頁通知按鈕消失＋渲染頁可購買」屬高可信度，立即寄信。
- **讀取失敗不等於缺貨**：補貨判斷只看「確定」狀態。網站被擋、逾時、改版時，補貨期間不會被打斷，恢復後也不會重複寄信。

### 通知去重

只在以下情況寄信：缺貨→有貨、重新售完後再次補貨、有貨期間降價超過門檻（預設 5%）、新加入的商品第一次就有貨。持續有貨不會每分鐘寄一次。寄送失敗會保留在佇列，每分鐘自動重試，最多 6 次。

### 異常通知

- 某通路連續 5 輪全部失敗 → 寄「監控異常」，恢復後寄「監控恢復」
- 單一商品連續 10 次無法確認（例如網站改版、型號變了）→ 寄一次異常通知
- 監控程式本身停止 → 由 healthchecks.io 從外部寄信（需設定，見下方步驟 4）

---

## 部署（約 10 分鐘，只需做一次）

### 步驟 1：Gmail 應用程式密碼
1. 確認 Google 帳號已開啟「兩步驟驗證」。
2. 前往 <https://myaccount.google.com/apppasswords>，名稱輸入 `PS5 Stock Hunter`，按建立。
3. 複製那組 16 碼密碼（空格可留可不留），**不要貼到聊天或任何公開地方**。

### 步驟 2：Cloudflare 金鑰（兩組）
1. 登入 <https://dash.cloudflare.com>，左側點 **Workers & Pages**。新帳號第一次進入時，系統會請你設定 `workers.dev` 子網域，任意取名即可。
2. 頁面右側（或網址列）可以看到 **Account ID**，先複製起來。
3. 前往 <https://dash.cloudflare.com/profile/api-tokens> → **Create Token**：
   - **部署用**：選範本「Edit Cloudflare Workers」，在 Permissions 再加一列 `Account → D1 → Edit`，建立後複製。
   - **PChome 渲染用**：選「Create Custom Token」，Permissions 只加 `Account → Browser Rendering → Edit`（介面可能顯示為 Browser Run），建立後複製。

### 步驟 3：填入 GitHub Secrets
到 repo 的 **Settings → Secrets and variables → Actions → New repository secret**，逐一新增：

| 名稱 | 內容 | 必填 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | 部署用金鑰 | ✅ |
| `CLOUDFLARE_ACCOUNT_ID` | Account ID | ✅ |
| `GMAIL_USER` | 寄件的 Gmail（例如 `s11013086@gmail.com`） | ✅ |
| `GMAIL_APP_PASSWORD` | 步驟 1 的 16 碼密碼 | ✅ |
| `DASHBOARD_PASSWORD` | 自訂儀表板登入密碼（至少 12 碼） | ✅ |
| `CLOUDFLARE_BR_TOKEN` | PChome 渲染用金鑰 | 建議 |
| `HEALTHCHECK_PING_URL` | 步驟 4 取得的網址 | 建議 |
| `NOTIFY_TO` | 收件信箱（不填 = `s11013086@gmail.com`） | 選填 |

### 步驟 4（建議）：外部看門狗 healthchecks.io
1. 到 <https://healthchecks.io> 免費註冊。
2. 新增 Check：Period 設 **1 minute**，Grace 設 **5 minutes**。
3. 複製 Ping URL（`https://hc-ping.com/xxxx`），填入 GitHub Secret `HEALTHCHECK_PING_URL`。

### 步驟 5：部署
到 repo 的 **Actions → 部署到 Cloudflare → Run workflow**。完成後，該次執行的 Summary 會顯示儀表板網址。之後每次推送程式到 `main` 都會自動重新部署。

### 步驟 6：上線驗收
1. 打開儀表板網址，用 `DASHBOARD_PASSWORD` 登入。
2. **設定 → 寄送測試信**，確認手機跳出推播。沒有推播的話，到 Gmail App → 設定 → 帳號 → 通知，開啟「所有新郵件」。
3. 等 2 分鐘，確認五個商品都顯示紅色（缺貨／可訂購時通知我）。**如果 PChome 在缺貨時顯示綠色，代表渲染判斷有問題，請回報。**

---

## 日常管理

| 想做什麼 | 怎麼做 |
|---|---|
| 新增商品 | 儀表板 → 新增商品 → 貼上 momo/PChome 商品頁網址（其他電商貼網址會用通用模組） |
| 修改型號、價格區間、間隔 | 商品列 → 編輯 |
| 停用某商品 | 編輯 → 關閉「啟用監控」 |
| 暫停／恢復全部監控 | 設定 → 暫停所有監控 |
| 搶購模式 | 頂部開關。搶購目標的 momo 商品改為每 30 秒檢查 |
| 立即檢查 | 商品列「立即檢查」或「全部立即檢查」 |
| 看系統是否正常 | 系統狀態頁，或打開 `/api/health`（正常回 200，超過 3 分鐘沒執行回 503） |
| 下載備份 | Actions → 資料庫備份 → 最近一次執行 → Artifacts（每週自動，保留 90 天） |
| 還原到過去時間點 | Cloudflare D1 內建 Time Travel（7 天內） |

## API

所有 `/api/*`（除 `/api/health`、`/api/login`）都需要登入 Cookie。

| 方法 | 路徑 | 用途 |
|---|---|---|
| GET | `/api/health` | 公開健康檢查 |
| GET | `/api/state` | 儀表板所有資料 |
| GET | `/api/price-history?days=30` | 價格歷史 |
| POST | `/api/products` | 新增商品 |
| PUT / DELETE | `/api/products/:id` | 編輯 / 刪除 |
| POST | `/api/products/:id/check` | 立即檢查（PChome 會強制渲染） |
| POST | `/api/run` | 立即執行一輪完整監控 |
| POST | `/api/settings` | 暫停、搶購模式、門檻、各通路間隔 |
| POST | `/api/test-email` | 寄測試信 |
| GET | `/go/:id?to=app` | 開啟購物 App（Email 按鈕使用） |

## 環境變數（Cloudflare Worker）

| 名稱 | 說明 |
|---|---|
| `GMAIL_USER`、`GMAIL_APP_PASSWORD` | Gmail SMTP 寄件（Secret） |
| `NOTIFY_TO` | 收件人，預設 `s11013086@gmail.com` |
| `DASHBOARD_PASSWORD` | 儀表板密碼（Secret） |
| `CF_ACCOUNT_ID`、`CF_BR_TOKEN` | PChome Browser Run 渲染（Secret） |
| `HEALTHCHECK_PING_URL` | 外部心跳（Secret） |
| `PUBLIC_URL` | 儀表板網址，部署腳本自動填入 |
| `EMAIL_MODE` | `smtp`（正式）或 `log`（測試，不實際寄出） |

## 免費額度與限制

- Workers 免費版每次執行有 CPU 時間上限。系統已盡量只解析必要片段；若儀表板「最近例外」出現 CPU 超時，可升級 Workers Paid（每月 US$5）。
- Browser Run 免費版每天約 10 分鐘瀏覽器時間、每 10 秒 1 次。系統預設每天最多渲染 90 次，平常靠分類頁判斷，只在訊號改變或每 30 分鐘抽查時渲染。
- momo、PChome 改版時，系統會顯示「找不到庫存欄位」並寄異常通知，而不是誤判缺貨。這時需要更新解析器。

## 本機開發與測試

```bash
npm install
python3 test/mock_shops.py 9911 &                    # 模擬 momo / PChome / Browser Run
npx wrangler d1 migrations apply ps5-stock-hunter-test --local --env test
npx wrangler dev --env test --local --test-scheduled --port 8787 &
bash test/e2e.sh                                     # 48 項端對端測試
```

`test/smtp_sink.py` 是本機 SMTP 收件器，可用來驗證真實 SMTP 寄信流程。
