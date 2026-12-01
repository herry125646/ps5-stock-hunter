#!/usr/bin/env bash
# 一鍵部署到 Cloudflare（由 GitHub Actions 執行，也可在本機執行）
# 需要的環境變數：CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID、GMAIL_USER、GMAIL_APP_PASSWORD、DASHBOARD_PASSWORD
# 選填：CLOUDFLARE_BR_TOKEN（PChome 瀏覽器確認）、HEALTHCHECK_PING_URL（外部心跳）、NOTIFY_TO
set -euo pipefail

DB_NAME="ps5-stock-hunter"
WR="npx wrangler"

missing=()
for v in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID GMAIL_USER GMAIL_APP_PASSWORD DASHBOARD_PASSWORD; do
  [ -n "${!v:-}" ] || missing+=("$v")
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "::error::缺少必要的 GitHub Secrets：${missing[*]}（請到 Settings → Secrets and variables → Actions 新增）"
  exit 1
fi

echo "▶ 1/4 準備 D1 資料庫"
DB_ID=$($WR d1 list --json | jq -r --arg n "$DB_NAME" '.[] | select(.name == $n) | .uuid' | head -1)
if [ -z "$DB_ID" ]; then
  echo "  建立新資料庫 $DB_NAME"
  $WR d1 create "$DB_NAME" --location apac
  DB_ID=$($WR d1 list --json | jq -r --arg n "$DB_NAME" '.[] | select(.name == $n) | .uuid' | head -1)
fi
[ -n "$DB_ID" ] || { echo "::error::無法取得 D1 資料庫 ID"; exit 1; }
sed -i.bak "s/__D1_DATABASE_ID__/$DB_ID/" wrangler.toml && rm -f wrangler.toml.bak
echo "  database_id = $DB_ID"

echo "▶ 2/4 套用資料庫結構（已套用的版本會自動略過）"
$WR d1 migrations apply "$DB_NAME" --remote

echo "▶ 3/4 部署 Worker"
OUT=$($WR deploy 2>&1 | tee /dev/stderr)
URL=$(echo "$OUT" | grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -1 || true)
if [ -z "$URL" ]; then
  echo "::warning::部署輸出中找不到 workers.dev 網址。若是新帳號，請先到 Cloudflare 後台 Workers & Pages 設定 workers.dev 子網域後重新執行。"
fi

echo "▶ 4/4 寫入加密設定（Secrets）"
umask 077
SECRETS_FILE=$(mktemp)
trap 'rm -f "$SECRETS_FILE"' EXIT
jq -n \
  --arg GMAIL_USER "$GMAIL_USER" \
  --arg GMAIL_APP_PASSWORD "$GMAIL_APP_PASSWORD" \
  --arg DASHBOARD_PASSWORD "$DASHBOARD_PASSWORD" \
  --arg CF_ACCOUNT_ID "$CLOUDFLARE_ACCOUNT_ID" \
  --arg CF_BR_TOKEN "${CLOUDFLARE_BR_TOKEN:-}" \
  --arg HEALTHCHECK_PING_URL "${HEALTHCHECK_PING_URL:-}" \
  --arg NOTIFY_TO "${NOTIFY_TO:-}" \
  --arg PUBLIC_URL "$URL" \
  '{GMAIL_USER:$GMAIL_USER, GMAIL_APP_PASSWORD:$GMAIL_APP_PASSWORD, DASHBOARD_PASSWORD:$DASHBOARD_PASSWORD,
    CF_ACCOUNT_ID:$CF_ACCOUNT_ID, CF_BR_TOKEN:$CF_BR_TOKEN, HEALTHCHECK_PING_URL:$HEALTHCHECK_PING_URL,
    NOTIFY_TO:$NOTIFY_TO, PUBLIC_URL:$PUBLIC_URL} | with_entries(select(.value != ""))' > "$SECRETS_FILE"
$WR secret bulk "$SECRETS_FILE"

echo
echo "✅ 部署完成"
[ -n "$URL" ] && echo "儀表板：$URL" && echo "健康檢查：$URL/api/health"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "## ✅ PS5 STOCK HUNTER 部署完成"
    [ -n "$URL" ] && echo "- 儀表板：$URL" && echo "- 健康檢查 API：$URL/api/health"
    echo "- D1 資料庫：$DB_NAME（$DB_ID）"
    [ -n "${CLOUDFLARE_BR_TOKEN:-}" ] && echo "- PChome 瀏覽器確認：已啟用" || echo "- PChome 瀏覽器確認：未設定 CLOUDFLARE_BR_TOKEN"
    [ -n "${HEALTHCHECK_PING_URL:-}" ] && echo "- 外部心跳：已啟用" || echo "- 外部心跳：未設定 HEALTHCHECK_PING_URL"
  } >> "$GITHUB_STEP_SUMMARY"
fi
