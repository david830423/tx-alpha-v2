# TX-ALPHA Cloudflare Worker — 5 秒近即時台指期（日／夜盤）與台股中繼站

瀏覽器直接呼叫 `mis.taifex.com.tw` 與 `mis.twse.com.tw` 會受到瀏覽器 CORS 政策阻擋。本目錄提供開箱即用的 **Cloudflare Worker**（免費方案每日 10 萬次請求即可支撐 5 秒輪詢）。

## 一鍵部署步驟
```bash
cd workers/quote-relay
npx wrangler login
npx wrangler deploy
```
部署完成後會取得 `https://tx-alpha-quote-relay.<你的帳號>.workers.dev`，直接貼入 TX-ALPHA 第 1 分頁右上角的 **「⚙ 設定 5 秒即時中繼」** 按鈕，即刻啟用：
- **夜盤時段（15:00–05:00 台北時間）**：每 5 秒同步期交所夜盤台指期（`TXF`）／小台（`MXF`）最新成交價、高低點、量能與日夜盤價差。
- **日盤時段（08:45–13:45 台北時間）**：每 5 秒同步台指期日盤、加權現貨與台股自選股盤中報價。

## 法規與使用條款提醒
- 期交所行情網（`mis.taifex.com.tw`）與證交所基本市況報導網站（`mis.twse.com.tw`）屬公開揭示資訊，僅供個人研究參考，公開商業轉發前請先確認交易所授權條款。
- 若需**商業級逐筆即時 Tick**，建議將本 Worker 的上游替換為合法券商／行情 API：**永豐金 Shioaji**（`sinotrade.github.io`）或 **富果 Fugle API**（`developer.fugle.tw`）。
