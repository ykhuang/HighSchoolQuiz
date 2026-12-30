# 英文題卷入口（GitHub + Vercel 重建版）

專為手機／平板優化的英文互動題卷平台，內建完整的**線上發布與題卷管理後台**，未來新增、修改、匯入或封存題卷皆透過網頁介面或 API 直接寫入資料庫，**不再需要修改網站原始碼或重新部署**。

## 已整合資料總覽（初始種子 `data/seed.json`）

- **題卷總計：87 份**
  - 使用中：**39 份**（含原正式站 27 份，以及 2026-12-23～12-30 未上架的 12 份：`exam3-26`～`exam3-37`）
  - 已封存：**48 份**（保留原封存日期）
- **學習目標：1 筆**（`三段`，目標日期 `2027-01-18`）
- **歷史作答紀錄：40 筆**（保留學習代號、分數與提交時間）

## 主要功能

### 學生前台（`#/`、`#/archive`）
- 學習代號跨裝置同步：已完成題卷自動以深色卡片標示，下方顯示個人作答紀錄。
- 題卷排序（新到舊／舊到新）、關鍵字搜尋、出題範圍預設折疊。
- 選擇題＋填空題互動評分（自動容錯大小寫與彎引號），錯題訂正附**題號**與中文解析。
- 底部浮動學習目標倒數卡片（多目標支援左右鍵切換）。
- 封存題庫獨立檢視與作答。

### 管理後台（`#/admin`）
1. **發布／編輯題卷（免改程式碼）**
   - **表單出題**：支援選擇題／填空題切換、題序調整、一鍵套用「5 選擇＋5 填空」模板、**即時預覽**。
   - **JSON／文字草稿快速匯入**：可上傳 `.json`、貼上 JSON（單份或批次陣列），或貼上 Sheldon 產出的 Markdown 題目草稿（`1. ...`＋`## 答案與解析`）直接解析載入表單或直接發布。
   - **自動化 API**：未來排程可直接呼叫 `POST /api/admin/quizzes`（帶 `Authorization: Bearer <ADMIN_PASSWORD>`）自動上架。
2. **題卷管理與封存**：搜尋篩選、線上編輯既有題卷、單份／整批封存、解除封存、匯出單份 JSON、刪除。
3. **學習目標管理**：新增與刪除目標。
4. **練習紀錄與完整備份**：每頁 10 筆（支援代號篩選與頁碼翻頁），以及**一鍵下載／還原完整資料庫 JSON**。

---

## 本機啟動與測試

本專案採用零外部依賴的標準 Node.js（Node 18+），不需額外 `npm install`：

```bash
# 啟動本機伺服器（預設 http://127.0.0.1:3000）
npm start

# 若想在本機測試管理員密碼保護：
ADMIN_PASSWORD=your-secret PORT=3000 npm start

# 執行自動化 API 驗證（9 項測試，使用暫存檔不影響正式資料）：
npm test
```

> 若系統未將 `node` 加入 PATH，可直接指定 Node 執行檔路徑，例如：`/usr/lib/chatgpt/resources/node server.js`。
> 本機資料會持久儲存在 `data/db.json`（已列入 `.gitignore`，不會被提交至 GitHub）。

---

## 發布到 GitHub 並同步 Vercel

### 步驟 1：推送至 GitHub
在 GitHub 建立一個新 Repository（例如 `english-quiz-portal`），接著在此專案目錄執行：

```bash
git remote add origin https://github.com/ykhuang/HighSchoolQuiz.git
git branch -M main
git push -u origin main
```

### 步驟 2：連結 Vercel
1. 前往 [Vercel Dashboard](https://vercel.com/new)，選擇剛建立的 GitHub Repository 匯入。
2. Framework Preset 保持 **Other**，Build Command 留空，Output Directory 設為 `public`（或交由 `vercel.json` 自動處理）。
3. 先點 **Deploy** 完成首次部署。

### 步驟 3：連接雲端持久化資料庫（必要！）
Vercel Serverless 函式本身沒有永久磁碟；為了讓**未來在後台發布的題卷與學生作答紀錄永久保存**，請在 Vercel 專案中完成以下設定（二選一，皆有免費額度）：

- **方案 A（最推薦，一鍵完成）：Upstash Redis**
  1. 在 Vercel 專案頁面點選 **Storage → Create Database → Upstash Redis**（或從 Marketplace 安裝 Upstash）。
  2. 連接至本專案後，Vercel 會自動注入 `UPSTASH_REDIS_REST_URL` 與 `UPSTASH_REDIS_REST_TOKEN`（也相容舊版 `KV_REST_API_URL` / `KV_REST_API_TOKEN`）。
- **方案 B：Turso (libSQL / SQLite)**
  1. 在 [Turso](https://turso.tech/) 或 Vercel Marketplace 建立資料庫。
  2. 於 Vercel 專案 **Settings → Environment Variables** 新增 `TURSO_DATABASE_URL` 與 `TURSO_AUTH_TOKEN`。

### 步驟 4：設定後台管理密碼
在 Vercel 專案 **Settings → Environment Variables** 新增：
- `ADMIN_PASSWORD` = 你自訂的後台登入密碼（建議至少 12 字元）

儲存環境變數後點一次 **Redeploy**。首次開啟網站時，系統會自動將 `data/seed.json`（87 份題卷、1 個目標、40 筆作答紀錄）匯入雲端資料庫；之後即可直接透過 `https://<你的網域>/#/admin` 登入發布與管理題卷！
