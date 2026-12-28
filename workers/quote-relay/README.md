# TX-ALPHA Cloudflare Worker — 準點盤後 Cron Trigger ＋ 5 秒即時報價中繼

本 Worker（Cloudflare 免費方案即可完全承載）同時提供兩大核心功能：

1. **秒級準點盤後自動更新（Cloudflare Cron Trigger）**：解決 GitHub Actions 免費排程延遲 15–60 分鐘或漏跑的問題，於以下 **5 個台北時間準點** 立刻透過 GitHub REST API (`workflow_dispatch`) 啟動 `daily-update.yml`（延遲僅 1–3 秒）：
   - **`06:50` TPE（週一～五）**：夜盤收盤後盤前總整理
   - **`15:15` TPE（週一～五）**：台指期／加權收盤、VIX、PC 比與週選牆更新
   - **`16:05` TPE（週一～五）**：證交所 `T86`＋櫃買三大法人「板塊資金潮汐」泡泡圖更新
   - **`16:25` TPE（週一～五）**：盤後交易所若延遲發布之補抓保險
   - **`22:00` TPE（週一～五）**：美股開盤＋台指夜盤同步
2. **5 秒近即時行情與新聞中繼**：
   - `GET /api/quotes?tw=2330,2454`：整合期交所日／夜盤台指期＋證交所／櫃買個股盤中快照（貼入 TX-ALPHA 第 1 分頁「⚙ 設定 5 秒即時中繼」即可啟用）
   - `GET /api/news`：即時轉發鉅亨網 cnyes 台美股快訊（含 CORS 標頭）
   - `GET /api/health`：檢視目前台北時間、5 組 Cron 排程與 Token 是否已設定完成

---

## 啟用方式（二選一，約 2 分鐘）

### 方法 A：純網頁一鍵部署（完全不用開電腦終端機）
1. **取得兩個免費 Token**：
   - **Cloudflare API Token**：登入 Cloudflare → My Profile → API Tokens → Create Token → 套用 **`Edit Cloudflare Workers`** 範本。
   - **GitHub Fine-grained PAT**：GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → 只選 `david830423/tx-alpha-v2` 並勾選 **`Actions: Read and write`**。
2. 到 GitHub 專案 `david830423/tx-alpha-v2` → **Settings → Secrets and variables → Actions** 新增兩個 Repository Secrets：
   - `CLOUDFLARE_API_TOKEN`
   - `GITHUB_DISPATCH_TOKEN`
   （若 Cloudflare 帳號有多個 Account，請一併加 `CLOUDFLARE_ACCOUNT_ID`）
3. 到專案 **Actions → `Deploy Cloudflare Cron & Quote Relay Worker` → 點 `Run workflow`**，約 30 秒部署完成，從此每日準點自動更新！

### 方法 B：本機終端機部署（Wrangler CLI）
```bash
cd workers/quote-relay
npx wrangler login
npx wrangler deploy
npx wrangler secret put GITHUB_DISPATCH_TOKEN
```

部署完成後打開 `https://tx-alpha-quote-relay.<你的子網域>.workers.dev/api/health`，若看到 `"cronTokenConfigured": true` 即代表 **5 組準點 Cloudflare Cron Trigger 已正式上線運作**！

---

## 法規與使用條款提醒
- 期交所行情網（`mis.taifex.com.tw`）與證交所基本市況報導網站（`mis.twse.com.tw`）屬公開揭示資訊，僅供個人研究參考，公開商業轉發前請先確認交易所使用條款。
- 若需**商業級逐筆即時 Tick**，建議將本 Worker 的上游替換為合法券商／行情 API：**永豐金 Shioaji**（`sinotrade.github.io`）或 **富果 Fugle API**（`developer.fugle.tw`）。
