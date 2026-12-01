"""本機模擬商店伺服器（僅供測試）。

模擬 momo 商品頁、PChome 分類頁/商品頁、Cloudflare Browser Run API。
HTML 結構依 2026-12-01 實際抓取到的頁面欄位撰寫（momo 的 product:availability meta、
PChome 分類頁卡片上的「到貨通知我」）。用 /control?key=value 切換狀態。
"""
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

STATE = {
    "momo:14881502": "out",   # in / out / blocked / error / missing / 404 / timeout
    "momo:14882040": "out",
    "pchome_listing": "ok",   # ok / error
    "pchome:DGBJG9-1900KBPTW": "out",   # in / out
    "pchome:DGBJG9-1900KFREG": "out",
    "pchome:DGBJG9-1900K6UX3": "out",
    "br": "ok",               # ok / quota
    "momo_price:14881502": "20180",
    "momo_price:14882040": "18180",
}
HITS = {}

MOMO_TITLES = {
    "14881502": "【SONY 索尼】PlayStation 5 光碟版主機(PS5 Slim)(CFI-2118A01)",
    "14882040": "【SONY 索尼】PlayStation 5 數位版主機(PS5 Slim)(CFI-2118B01)",
}
PCHOME = {
    "DGBJG9-1900KBPTW": ("PS5 Slim 光碟版 輕薄型主機", "CFI-2118A01", 20180),
    "DGBJG9-1900KFREG": ("PS5 遊戲主機 (光碟版)", "CFI-2118A01", 20180),
    "DGBJG9-1900K6UX3": ("PS5 遊戲主機 (數位版)", "CFI-2118B01", 18180),
}


def momo_page(pid):
    s = STATE.get(f"momo:{pid}", "out")
    price = STATE.get(f"momo_price:{pid}", "20180")
    avail = "in stock" if s == "in" else "out of stock"
    meta_avail = "" if s == "missing" else f'<meta property="product:availability" content="{avail}">'
    title = MOMO_TITLES.get(pid, "未知商品")
    body_btn = "直接購買 加入購物車" if s == "in" else "加入追蹤"
    return f"""<!doctype html><html><head><title>{title} - momo購物網 - 好評推薦 -2026年12月</title>
<meta property="og:title" content="{title} - momo購物網 - 好評推薦 -2026年12月">
<meta property="og:image" content="https://i2.momoshop.com.tw/goodsimg/{pid}_R_m.webp">
{meta_avail}
<meta property="product:brand" content="SONY 索尼">
<meta property="product:price:amount" content="{int(price):,}">
<meta property="product:price:currency" content="TWD">
<meta property="product:retailer_item_id" content="{pid}">
</head><body><div class="nav">{'x' * 2000}</div><h1>{title}</h1><div>預計明天 12/02 前到貨</div>
<div class="price">促銷價 ${int(price):,}</div><div class="btns">{body_btn}</div></body></html>"""


def pchome_listing():
    cards = []
    # 一個無關商品
    cards.append('<div class="card"><a href="/prod/DGBJG9-A900KRJZK">PS5 Slim 組合</a><span>$32,580</span></div>')
    for pid, (name, _m, price) in PCHOME.items():
        if pid == "DGBJG9-1900KBPTW":
            continue  # 真實分類頁中這個商品只出現在「好評推薦」區（沒有按鈕）
        btn = '<button>到貨通知我</button>' if STATE.get(f"pchome:{pid}") == "out" else ''
        cards.append(f'<div class="card"><a href="/prod/{pid}"><img></a><a href="/prod/{pid}">{name}</a><span>${price:,}</span>{btn}</div>')
    cards.append('<section class="good"><a href="/prod/DGBJG9-1900KBPTW">PS5 光碟版</a><span>$20,180</span></section>')
    return "<html><head><title>PS5 主機 - PChome 24h購物</title></head><body>" + "".join(cards) + "</body></html>"


def br_markdown(pid):
    name, model, price = PCHOME[pid]
    btn = "加入購物車\n\n立即購買" if STATE.get(f"pchome:{pid}") == "in" else "有貨通知我"
    return f"""[購物車](https://ecssl.pchome.com.tw/)\n\n# {name}\n\n4.9\n\n${price:,}\n\n${price:,}\n\n- 本賣場為主機\n\n追蹤\n\n{btn}\n\n付款方式\n\n{'說明文字 ' * 100}\n\n規格說明\n\n型號：{model}\n\n數量有限，售完為止\n"""


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="text/html; charset=utf-8"):
        b = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        u = urlparse(self.path)
        HITS[u.path] = HITS.get(u.path, 0) + 1
        if u.path == "/control":
            for k, v in parse_qs(u.query).items():
                STATE[k] = v[0]
            return self.send(200, json.dumps(STATE), "application/json")
        if u.path == "/hits":
            return self.send(200, json.dumps(HITS), "application/json")
        if u.path.startswith("/momo/product/"):
            pid = u.path.rsplit("/", 1)[1]
            s = STATE.get(f"momo:{pid}", "out")
            if s == "blocked":
                return self.send(403, "<html><body>Access Denied</body></html>")
            if s == "error":
                return self.send(503, "Service Unavailable")
            if s == "404":
                return self.send(404, "<html><body>查無此商品</body></html>")
            if s == "timeout":
                import time
                time.sleep(20)
            return self.send(200, momo_page(pid))
        if u.path == "/pchome/store/DGBJG9":
            if STATE["pchome_listing"] == "error":
                return self.send(502, "Bad gateway")
            return self.send(200, pchome_listing())
        if u.path.startswith("/pchome/prod/"):
            # 原始 HTML 永遠顯示「加入購物車」—— 真實網站就是如此，系統不得依此判斷
            return self.send(200, "<html><body><h1>PS5</h1>加入購物車 立即購買</body></html>")
        return self.send(404, "not found")

    def do_POST(self):
        u = urlparse(self.path)
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        HITS[u.path] = HITS.get(u.path, 0) + 1
        if u.path.endswith("/browser-run/markdown"):
            if self.headers.get("Authorization") != "Bearer test-token":
                return self.send(403, json.dumps({"success": False}), "application/json")
            if STATE["br"] == "quota":
                return self.send(429, json.dumps({"success": False}), "application/json")
            pid = body["url"].rsplit("/", 1)[1]
            return self.send(200, json.dumps({"success": True, "result": br_markdown(pid)}), "application/json")
        return self.send(404, "not found")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9911
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
