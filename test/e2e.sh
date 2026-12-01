#!/usr/bin/env bash
# 端對端測試：在本機以 wrangler dev（真正的 Workers 執行環境 + 本機 D1）
# 搭配 test/mock_shops.py 模擬商店，驗證完整的補貨偵測、去重、異常、恢復流程。
#
# 用法：
#   python3 test/mock_shops.py 9911 &
#   npx wrangler d1 migrations apply ps5-stock-hunter-test --local --env test
#   npx wrangler dev --env test --local --test-scheduled --port 8787 &
#   bash test/e2e.sh
set -uo pipefail
B=${B:-http://127.0.0.1:8787}
M=${M:-http://127.0.0.1:9911}
J=$(mktemp)
PASS=0; FAIL=0

ok()   { echo "  ✅ $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌ $1"; FAIL=$((FAIL+1)); }
check(){ if [ "$2" == "$3" ]; then ok "$1（$2）"; else bad "$1：預期 [$3]，實際 [$2]"; fi; }
ctl()  { curl -s "$M/control?$1" > /dev/null; }
run()  { curl -s -b "$J" -X POST "$B/api/run"; }
st()   { curl -s -b "$J" "$B/api/state"; }
pstat(){ st | jq -r ".products[] | select(.id==$1) | .status"; }
sent() { st | jq -r "[.notifications[] | select(.kind==\"$1\" and .status==\"sent\")] | length"; }
total_notifs() { st | jq -r '.notifications | length'; }

curl -s -c "$J" -X POST "$B/api/login" -d '{"password":"test-password"}' > /dev/null
check "登入後可讀取儀表板 API" "$(curl -s -o /dev/null -w '%{http_code}' -b "$J" "$B/api/state")" "200"
check "未登入不可讀取 API" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/state")" "401"
# 這組測試只涵蓋雲端監控的 5 個原始商品；家中電腦通路另由 test/agent_e2e.sh 測試
for id in $(st | jq -r '.products[] | select((.store_id|IN("tk3c","yahoo","acer")) or .external_id=="DGBJG9-1900JOIZX") | .id'); do
  curl -s -b "$J" -X PUT "$B/api/products/$id" -d '{"enabled":false}' > /dev/null
done

echo "▶ 1. 基準：全部缺貨"
ctl "momo:14881502=out&momo:14882040=out&pchome:DGBJG9-1900K6UX3=out&pchome:DGBJG9-1900KBPTW=out&br=ok"
run > /dev/null
check "momo 光碟版 = 缺貨" "$(pstat 1)" "OUT_OF_STOCK"
check "PChome 數位版 = 到貨通知我" "$(pstat 5)" "NOTIFY_ME"
check "缺貨時不寄補貨信" "$(sent restock)" "0"

echo "▶ 2. momo 光碟版補貨 → 寄信一次"
ctl "momo:14881502=in"
run > /dev/null
check "momo 光碟版 = 有貨" "$(pstat 1)" "IN_STOCK"
check "寄出 1 封補貨信" "$(sent restock)" "1"
check "補貨信標題格式" "$(st | jq -r '[.notifications[] | select(.kind=="restock")][0].subject')" "【PS5 補貨警報】momo 購物網 PS5 Slim 光碟版主機 NT\$20,180"

echo "▶ 3. 持續有貨 → 不重複寄信"
run > /dev/null; run > /dev/null
check "連續有貨仍只有 1 封" "$(sent restock)" "1"

echo "▶ 4. 網站被擋（403）→ 不可判為缺貨、不寄補貨信"
ctl "momo:14881502=blocked"
run > /dev/null
check "被擋時狀態 = BLOCKED" "$(pstat 1)" "BLOCKED"
check "確定狀態仍保留為有貨" "$(st | jq -r '.products[] | select(.id==1) | .definitive_status')" "IN_STOCK"
check "補貨期間未被中斷" "$(st | jq -r '[.restocks[] | select(.product_id==1 and .ended_at==null)] | length')" "1"

echo "▶ 5. 恢復讀取且仍有貨 → 不算新補貨"
ctl "momo:14881502=in"
run > /dev/null
check "仍只有 1 封補貨信" "$(sent restock)" "1"

echo "▶ 6. 再次售完 → 結束補貨期間"
ctl "momo:14881502=out"
run > /dev/null
check "momo 光碟版 = 缺貨" "$(pstat 1)" "OUT_OF_STOCK"
check "補貨期間已記錄售完時間" "$(st | jq -r '[.restocks[] | select(.product_id==1 and .ended_at!=null)] | length')" "1"

echo "▶ 7. 再次補貨 → 寄第 2 封"
ctl "momo:14881502=in"
run > /dev/null
check "第 2 封補貨信" "$(sent restock)" "2"

echo "▶ 8. 有貨期間大幅降價 → 寄降價信"
ctl "momo_price:14881502=18000"
run > /dev/null
check "降價信 1 封" "$(sent price_drop)" "1"
check "價格歷史已更新" "$(st | jq -r '.products[] | select(.id==1) | .current_price')" "18000"

echo "▶ 9. 價格異常（疑似周邊）→ 待確認，不寄信"
ctl "momo_price:14881502=9000"
run > /dev/null
check "價格異常 = UNKNOWN" "$(pstat 1)" "UNKNOWN"
check "未多寄補貨信" "$(sent restock)" "2"

echo "▶ 10. 頁面改版（找不到庫存欄位）→ 待確認"
ctl "momo_price:14881502=20180&momo:14882040=missing"
run > /dev/null
check "改版 = UNKNOWN" "$(pstat 2)" "UNKNOWN"
check "原因提示改版" "$(st | jq -r '.products[] | select(.id==2) | .status_reason' | grep -c '改版')" "1"
ctl "momo:14882040=out"

echo "▶ 11. PChome 分類頁「到貨通知我」消失 → 渲染確認 → 立即寄信"
ctl "pchome:DGBJG9-1900K6UX3=in"
run > /dev/null
check "PChome 數位版 = 有貨" "$(pstat 5)" "IN_STOCK"
check "PChome 補貨信已寄出" "$(st | jq -r '[.notifications[] | select(.kind=="restock" and .status=="sent")] | map(.subject) | map(select(contains("PChome"))) | length')" "1"

echo "▶ 12. PChome 商品只靠渲染判斷（低可信度）→ 二次確認後才通知"
ctl "pchome:DGBJG9-1900KBPTW=in"
curl -s -b "$J" -X POST "$B/api/products/3/check" > /dev/null
check "第一次 = 待確認" "$(pstat 3)" "UNKNOWN"
check "標記二次確認中" "$(st | jq -r '.products[] | select(.id==3) | .pending_confirm')" "1"
curl -s -b "$J" -X POST "$B/api/products/3/check" > /dev/null
check "第二次確認 = 有貨" "$(pstat 3)" "IN_STOCK"
check "確認後才寄信（PChome 共 2 封）" "$(st | jq -r '[.notifications[] | select(.kind=="restock" and .status=="sent")] | map(.subject) | map(select(contains("PChome"))) | length')" "2"

echo "▶ 13. 瀏覽器渲染額度用完 → 待確認，不判缺貨"
ctl "br=quota&pchome:DGBJG9-1900KBPTW=out"
curl -s -b "$J" -X POST "$B/api/products/3/check" > /dev/null
check "額度用完 = UNKNOWN" "$(pstat 3)" "UNKNOWN"
check "確定狀態仍為有貨" "$(st | jq -r '.products[] | select(.id==3) | .definitive_status')" "IN_STOCK"
ctl "br=ok"

echo "▶ 14. momo 連續失敗 → 寄異常通知；恢復 → 寄恢復通知"
ctl "momo:14881502=error&momo:14882040=error"
for i in 1 2 3 4 5; do run > /dev/null; done
check "momo 狀態 = 網站無法讀取" "$(pstat 2)" "SITE_ERROR"
check "異常通知 1 封" "$(sent system_alert)" "1"
check "失敗時不判缺貨（確定狀態不變）" "$(st | jq -r '.products[] | select(.id==2) | .definitive_status')" "OUT_OF_STOCK"
run > /dev/null
check "異常通知不重複" "$(sent system_alert)" "1"
ctl "momo:14881502=out&momo:14882040=out"
run > /dev/null
check "恢復通知 1 封" "$(sent system_recovered)" "1"

echo "▶ 15. 連線逾時 → 網站無法讀取"
ctl "momo:14882040=timeout"
curl -s -b "$J" -X POST "$B/api/products/2/check" > /dev/null
check "逾時 = SITE_ERROR" "$(pstat 2)" "SITE_ERROR"
ctl "momo:14882040=out"

echo "▶ 16. 重複執行保護"
A=$(mktemp); C=$(mktemp)
ctl "momo:14882040=timeout"   # 讓第一輪跑久一點
run > "$A" & sleep 1; run > "$C"; wait
ctl "momo:14882040=out"
check "同時兩個執行，其中一個被略過" "$(cat "$A" "$C" | grep -c '略過')" "1"

echo "▶ 17. 排程觸發（與 Cloudflare cron 相同入口）"
BEFORE=$(st | jq -r '.server.last_run_at')
sleep 1; curl -s "$B/__scheduled?cron=*+*+*+*+*" > /dev/null; sleep 3
AFTER=$(st | jq -r '.server.last_run_at')
if [ "$AFTER" -gt "$BEFORE" ]; then ok "cron 觸發後排程時間更新"; else bad "cron 未執行"; fi
check "健康檢查端點 = 正常" "$(curl -s "$B/api/health" | jq -r .ok)" "true"

echo "▶ 18. 測試信"
check "測試信寄送成功" "$(curl -s -b "$J" -X POST "$B/api/test-email" | jq -r .ok)" "true"

echo "▶ 19. 新增 / 編輯 / 停用商品"
NEW=$(curl -s -b "$J" -X POST "$B/api/products" -d '{"input":"https://www.momoshop.com.tw/goods/GoodsDetail.jsp?i_code=99999999","name":"測試商品","match_terms":"CFI-9999"}')
NID=$(echo "$NEW" | jq -r .id)
check "可用網址新增 momo 商品" "$(echo "$NEW" | jq -r .store_id)" "momo"
check "重複新增被拒" "$(curl -s -o /dev/null -w '%{http_code}' -b "$J" -X POST "$B/api/products" -d '{"input":"99999999","name":"x"}')" "409"
curl -s -b "$J" -X PUT "$B/api/products/$NID" -d '{"enabled":false}' > /dev/null
check "可停用商品" "$(st | jq -r ".products[] | select(.id==$NID) | .enabled")" "0"
curl -s -b "$J" -X DELETE "$B/api/products/$NID" > /dev/null
check "可刪除商品" "$(st | jq -r "[.products[] | select(.id==$NID)] | length")" "0"

echo "▶ 20. 暫停 / 恢復監控"
curl -s -b "$J" -X POST "$B/api/settings" -d '{"paused":true}' > /dev/null
check "暫停後引擎狀態" "$(st | jq -r .engine)" "paused"
N1=$(st | jq -r .stats.checks_today); run > /dev/null; N2=$(st | jq -r .stats.checks_today)
check "暫停時不檢查任何商品" "$((N2-N1))" "0"
curl -s -b "$J" -X POST "$B/api/settings" -d '{"paused":false}' > /dev/null
check "恢復後引擎狀態" "$(st | jq -r .engine)" "running"

echo "▶ 21. 搶購模式：同一輪內第 30 秒再檢查 momo"
curl -s -b "$J" -X POST "$B/api/settings" -d '{"hunt_mode":true}' > /dev/null
R=$(run)
check "搶購模式一輪檢查數（5 商品 + 2 個 momo 第二次）" "$(echo "$R" | jq -r .checked)" "7"
curl -s -b "$J" -X POST "$B/api/settings" -d '{"hunt_mode":false}' > /dev/null

echo
echo "結果：通過 $PASS 項，失敗 $FAIL 項"
[ "$FAIL" -eq 0 ]
