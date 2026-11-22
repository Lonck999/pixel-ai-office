# 像素辦公室 AI 工作平台

每個專案是一家公司，畫面是像素風辦公室；每個部門由獨立的 AI agent 組成，看畫面就知道誰在忙、誰在等、誰閒著。

目前完成第一版開發項目 1「骨架」：npm workspaces（Node.js + Vue 3，都用 TypeScript）、公司／部門／流程／格局的 JSON 設定檔與驗證、每家公司一個 Docker 容器的管理、最小的 REST API 與公司清單頁。說明見 `docs/03_骨架說明.md`；需求與所有決定見 `docs/00_需求與流程圖.md`。

第一版開發項目 2「agent 執行層」（分支 `feat/agent-runtime`）：公司容器裡的 agent-runner（每件工作開全新對話、事件以 NDJSON 回報）、全平台 3 名額排隊（優先公司插隊）、額度 20% 暫停、SSE 即時事件與 agent 狀態除錯頁 `/agents`。**目前沒有登入 Claude，只用假 agent（fake 模式）驗證**；Claude Agent SDK 模式未實測。說明見 `docs/04_agent執行層說明.md`。

第一版開發項目 3「流程引擎」（分支 `feat/flow-engine`）：照各公司的 `flows.json`＋`departments.json` 推動案件（圖 1 需求到規劃、使用者確認規劃書、圖 2 開發→驗證→審查、回報、使用者點頭結案）；交接單固定「做了什麼／還缺什麼／要注意什麼」；退件迴圈（改完從驗證重測）、退件 3 次或卡住 30 分鐘找使用者、等使用者每天提醒；只有專案經理與需求部門能找使用者；案件 API、SSE 與案件除錯頁 `/cases`。同樣只用假 agent 驗證。說明見 `docs/05_流程引擎說明.md`。

第一版開發項目 4「10 個部門」（分支 `feat/departments`）：每個部門的工作說明（`config/defaults/prompts/`）、工具權限（對應 Claude Agent SDK 的 options，路徑與指令限制用 PreToolUse hook）、各交付格式的結構化內容與檢查、claude 模式解析交付 JSON；公司映像檔加 Playwright＋Chromium（`WITH_BROWSER` 建置參數）。新增部門只要加設定與一個工作說明檔。說明見 `docs/06_部門說明.md`。

第一版開發項目 5「單層辦公室畫面」（分支 `feat/office-view`）：`/companies/<公司 id>/office` 用 Canvas 2D 畫一家公司的像素辦公室，每個 agent 一個角色，依即時狀態動作（工作中回座位、等交付轉椅子、等你回答冒「!」、閒置閒晃逗貓、排隊、暫停）；滑過提示、點擊面板、無障礙清單；素材經過可替換的素材包（預設 MetroCity＋Kenney 的 CC0 素材與自製圖，來源見 `web/public/assets/CREDITS.md`）。網址加 `?demo=30` 是 30 個假 agent 的示範模式、`?stats=1` 顯示 fps。說明見 `docs/07_辦公室畫面說明.md`。

第一版開發項目 6「大樓總覽」（分支 `feat/building-overview`）：首頁 `/` 是像素大樓，一層一家公司，窗戶亮燈 = 有人在忙、冒「!」= 在等你，另有暫停與排隊標示；滑過看各層狀態、點一層進辦公室；旁邊是跨公司的「待你處理」清單（連到回答的地方）、5 小時與每週額度條（20% 暫停線、暫停橫幅與恢復）、名額 x／3；可在首頁開新公司、暫停／恢復、設為優先、結束公司（新增 `PUT /api/companies/:id/priority`）。原本的公司表格在 `/companies`。說明見 `docs/10_大樓總覽說明.md`。

夜間自動模式（分支 `feat/night-mode`）：每天 23:00～09:00（台灣時間，`PAO_NIGHT_*` 可改）不用你決定的工作照常跑、要你決定的事先等著；5 小時額度晚上不設 20% 暫停線（用完才停），每週額度照樣 20%；5 小時額度用完時在重置時間＋60 秒自動恢復（重置在 09:00 之後就不自動恢復）；晚上的 Telegram 通知先排著，09:00 送一份晨報（網頁 `/agents` 也看得到）；`/agents` 與大樓總覽顯示現在是白天還是夜間自動、排好的自動恢復時間。重大失敗（公司容器掛了、工作一直失敗、runner 一直當掉、存不了檔）會暫停那家公司並馬上通知（Telegram＋網頁橫幅；晚上同一家公司同一種 60 分鐘一次，`PAO_CRITICAL_ALERTS=morning` 只寫晨報）；晨報時間用 `PAO_NIGHT_TZ`。真的跑一整晚：`npm run start:overnight`（`node --env-file=.env server/dist/index.js`，`.env` 要設好 claude 模式與 Telegram），隔天早上的檢查清單都在 `docs/12_夜間自動模式說明.md`。

部門角色化（看板 #88，分支 `feat/department-roles`）：預設 16 個 agent——規劃拆成架構師（架構文件要你核准）與排程規劃師（排程平台檢查過直接派工）、設計 2、開發 3（資料庫／後端／前端）、驗證 2（測試工程師／畫面驗證員）；工作項目照角色跨部門派工、依賴的合併進 main 才開工、沒有畫面略過設計；專案經理照排程追進度，落後通知你。已經開的公司照舊設定跑。說明見 `docs/13_部門角色化說明.md`。

已開公司一鍵升級（看板 #89，分支 `feat/company-upgrade`）：大樓總覽與公司清單顯示「有新版部門分工可升級」，預覽差異（agent、工具權限、流程關卡、座位、你改過的地方與沒辦法保留的）後按「升級」，升級前自動備份、之後可以「還原」；有 agent 工作在跑或案件進行中（停在舊的規劃書確認關卡也算）會擋下來並列出原因。API：`GET /api/companies/upgrade-status`、`GET /api/companies/:id/upgrade/preview`、`POST /api/companies/:id/upgrade`、`POST /api/companies/:id/upgrade/rollback`。說明見 `docs/13_部門角色化說明.md`「舊公司怎麼辦」。

優化工程師（看板 #92，分支 `feat/optimizer-agent`）：開發部門加一位**需要時才派**的「優化工程師」（共 17 個 agent）：①需求或架構有效能／品質目標時，排程規劃師排 role `optimization` 的工作項目 ②驗證量到目標沒達到、審查看到重複或很慢的寫法時，在交付裡提出優化需求，平台開一個工作項目給優化工程師（同樣的目標只開一次、不擋原本的合併；目標是硬性完成條件就照舊驗證不過）③案件「必要」的工作項目都合併後排一次整體優化（開發工作項目少於 3 個的小案件不排）。優化一定要交優化前後的數據（沒附平台退回），數據沒改善審查不合併，既有測試要全過（不能改變行為）；一個案件最多 3 個優化工作項目。16 個 agent 的公司用一鍵升級變成 17 個。說明見 `docs/13_部門角色化說明.md`「優化工程師」。

成品匯出（看板 #93，分支 `feat/case-export`）：案件頁按「匯出成品」把公司工作區 `main` 打包成 zip（程式碼）與 git bundle（含歷史）下載，同時存在主機 `<資料目錄>/companies/<公司 id>/exports/<案件 id>/`（附 `manifest.json`，每個案件留最新 5 份）；結案時自動存一份。匯出前先做機密掃描，`main` 的內容或歷史裡有像 token、金鑰、`.env` 的東西就整個不匯出（只告訴你檔案與規則，不顯示內容）；還沒結案的案件也能匯出，但會標成「還沒完成的版本」。API：`POST /api/cases/:caseId/export`、`GET /api/cases/:caseId/exports`、`GET /api/cases/:caseId/exports/:exportId/download?kind=zip|bundle`。不會推到 GitHub 或任何遠端。說明見 `docs/14_成品匯出說明.md`。

流程收斂（看板 #95、#94、#96，分支 `feat/flow-hardening`）：①**工程師只能改自己工作項目的 worktree**：指令執行前擋掉 `cd` 出去、`git -C`、碰 `.git`、寫到外面的寫法；每次工作結束平台再比對主線工作樹，被動到就還原並退回那次交付 ②**整體驗收**：所有工作項目都合併後，測試工程師（有畫面再加畫面驗證員）在 main 上跑完整測試、逐項檢查需求文件的驗收條件；不過的平台照角色開修正工作項目、修好再驗，連續 3 輪沒過才找你；無法驗證的項目列在完成報告與結案確認 ③**文件與專案經理少跑**：文件部門每個案件只跑兩次（架構核准後、整體驗收結束後），專案經理只跑開案與完成報告，派工由平台照排程做——假模式同一個劇本從 49 次工作降到 32 次（沒有畫面 43 → 25）。舊公司照舊，可以一鍵升級。細節見 `docs/15_流程收斂說明.md`。

角色說明與流程缺口（看板 #98、#99，分支 `feat/role-prompts-and-flow-gaps`）：①**合併衝突有人解**：審查前平台把 main 併進工作分支，有衝突開工作單給做那一項的工程師、程式變了就重新驗證 ②**空專案先建骨架**：排程一定要有一個「專案骨架」工作項目，其他寫程式的都等它 ③**專案的指令**（安裝、測試、建置、啟動）從架構文件帶進工程師、驗證、審查、整體驗收、文件的工作內容 ④**每次工作一段不重疊的連接埠**（`PAO_RUN_PORT_BASE` 起每段 20 個），結束後平台清掉留下的程序 ⑤**每項驗收條件都要有工作項目負責**、估計改用分鐘、架構文件的 API 要寫到方法、路徑、輸入、輸出、錯誤 ⑥**17 個角色的工作說明全部重寫**成同一套段落，並自動檢查跟交付格式、工具權限一致。舊公司可以一鍵升級。細節見 `docs/16_角色說明與流程缺口.md`。

角色實跑（分支 `fix/real-run-roles`）：重寫後的工作說明與新流程第一次用真的 Claude 跑一個有畫面的小案件。**沒有跑完**（5 小時額度到 90%，第 28 件工作被平台暫停，照規定取消）；跑到的部分逐項記錄，並修了 4 個平台問題（設計師的 `prototype/` 沒有進版控、專案骨架的驗證與審查被叫去寫 `commandsChanged`、併 main 多跑驗證、`.env.example` 被當機密）與 6 份工作說明。成品匯出在 Docker 模式實測可用。**額度重置後第二次跑（2026-11-21）結案了**：27 分 41 秒、49 件工作、整體驗收 14 項全過，匯出的成品照說明裝、測、啟動後實際操作都正常；上一次的修正 6 項確認有效、2 項有問題，另外再修 3 個（架構師被叫去寫不存在的欄位、專案經理的工作單空字串、平台直接擋照名稱停程序）。見 [`docs/17_角色實跑紀錄.md`](docs/17_角色實跑紀錄.md)。

接手現有專案（看板 #100、#101，分支 `feat/existing-projects`）：①**匯入**：開公司時可以填一個 GitHub 倉庫與分支，平台（主機）用這台電腦已經登入的 git 把那個分支的完整歷史放進公司工作區當 `main`；工作區裡沒有 remote、沒有憑證 ②**基準**：現有專案開案後，測試工程師先在 `main` 上跑專案原本的安裝、測試、建置、檢查（`baseline-report`）；之後驗證與整體驗收的測試結果都跟基準比——原本就失敗的不算在案件上，新的失敗才算 ③**優化案件**：開案選「優化」並寫目標，需求分析變成可以量的驗收條件、架構師寫現況與優化計畫、以優化工程師為主（上限預設 8 項、不另外排整體優化），完成報告有優化前後對照表；一般的小案件沒有寫可以量的目標時也不再自動排整體優化 ④**推回**：案件頁按「開 PR 推回 GitHub」，平台只推一個新分支 `pao/<案件 id>-<標題>` 再開 PR——不動目標分支、不強制推、推之前只掃這次新增的 commit 有沒有機密。**預設是關的**：主機設 `PAO_GITHUB_ALLOWED_OWNERS` 才能用，而且只有清單裡的帳號／組織；**客戶的專案要先得到對方同意才能匯入**。公司容器只有 Node.js（沒有 Python、PostgreSQL）。舊公司可以一鍵升級。見 [`docs/18_接手現有專案說明.md`](docs/18_接手現有專案說明.md)。

## 需要的環境

- Node.js 24（見 `.nvmrc`），npm 11
- Docker Desktop（要開著才能建立公司容器；沒開時公司照樣建立，容器標成「錯誤」，開好後按「恢復」重試）

## 常用指令（在專案根目錄執行）

| 指令 | 做什麼 |
| --- | --- |
| `npm install` | 安裝所有 workspace 的套件 |
| `npm run docker:build-image` | 建 shared 與 agent-runner，再建立公司容器的基礎映像檔 `pixel-ai-office/company-base:dev`（含 Claude Code、agent-runner、Playwright、make／g++／python3／jq）。改了 `agent-runner/`、`shared/`、`docker/` 就要重建（平台啟動時會檢查，映像檔比程式舊會警告，見 `docs/20_容器環境說明.md`）。重建之後，已經開的公司要在公司清單按「換環境」→ 套用，才會換到新的映像檔 |
| `npm run docker:build-envs` | 事先建選用環境（python、postgres、cpp）的映像檔變體；不建也可以，第一次有公司用到時平台會自己建（要等幾分鐘）。`-- python+postgres` 只建那一組。見 `docs/20_容器環境說明.md` |
| `npm run dev:server` | 啟動後端（預設 http://127.0.0.1:3170，改檔自動重啟） |
| `npm run dev:web` | 啟動前端開發伺服器（預設 http://127.0.0.1:5180，`/api` 轉到後端） |
| `npm run start:overnight` | 真的跑一整晚：`node --env-file=.env server/dist/index.js`（先 `PAO_WEB_NO_DOTENV=1 npm run build`；`.env` 要有 claude 模式、`oauth-token-env`、`claude-events`、Telegram；沒有 `.env` 會直接失敗）。步驟與隔天早上檢查清單見 `docs/12_夜間自動模式說明.md` |
| `npm run typecheck` | 所有 workspace 型別檢查 |
| `npm run lint` | 所有 workspace 程式風格檢查 |
| `npm test` | 所有 workspace 單元測試（vitest，不需要 Docker） |
| `npm run build` | 建置 shared → agent-runner → server → web |
| `npm start` | 執行建置好的後端（`server/dist`） |
| `npm run format` | prettier 排版 |

設定都用環境變數，可複製 `.env.example` 成 `.env` 修改（`.env` 不進版控）。

## 資料夾

```
config/defaults/        預設公司範本：company.json、departments.json、flows.json、layout.json、fake-scenario.json（假 agent 劇本，選用）
config/history/         以前的預設範本（v1-11-agents = #88 之前、v2-16-agents = #92 之前），一鍵升級用來分辨哪些設定是使用者自己改的
docker/company-base/    公司容器基礎映像檔的 Dockerfile
docker/company-env/     選用環境（python、postgres、cpp）映像檔變體的 Dockerfile 與啟動腳本（docs/20_容器環境說明.md）
scripts/                npm run docker:build-envs 用的腳本
docs/                   需求、流程圖、時程、研究報告、骨架說明、進度紀錄
shared/                 前後端共用：設定檔格式（zod schema）、跨檔驗證、API 型別、agent 事件格式
agent-runner/           在公司容器裡跑一件工作的程式（fake 模式／Claude Agent SDK 模式）
server/                 後端（Fastify）：設定、設定檔載入、公司狀態存檔、Docker 容器管理、agent 執行層、流程引擎、REST API
web/                    前端（Vue 3 + Pinia + Vue Router，create-vue 建立）；辦公室畫面在 web/src/office/，大樓總覽在 web/src/building/，素材包在 web/public/assets/packs/
data/                   執行時產生的平台資料（公司狀態、工作區；不進版控，位置可用 PAO_DATA_DIR 改）
```

## 安全規則

公司容器**絕不掛主機整個 `~/.claude/`**，只以唯讀方式掛「設定指定的單一憑證檔」（預設 `~/.claude/.credentials.json`）。程式在執行 `docker create` 前一定先檢查掛載參數，違反就拒絕執行，並有單元測試把關。

GitHub 的憑證**只在主機**：匯入與推回（`docs/18_接手現有專案說明.md`）由平台用主機已經登入的 `git`／`gh` 做，公司工作區的倉庫沒有 remote、沒有憑證，agent 的程序拿不到 `GH_TOKEN`、`GITHUB_TOKEN` 等環境變數；功能預設關閉（`PAO_GITHUB_ALLOWED_OWNERS` 是空的），推回一定要你按按鈕，只推新分支、不強制推。
