# 先前技術調查：像素風 AI 代理辦公室／小鎮（Prior Art）

- 調查日期：2026-11-18（GitHub 星數／最後推送時間為當日由 GitHub API 或 repo 頁面讀取）
- 範圍：把 AI 代理畫成像素角色的產品與開源專案、網頁像素渲染技術、像素辦公室素材包授權
- 原則：每項說法附來源編號；查不到就寫「查不到」，不推測

## 1. 摘要

- 「Claude Code 代理 = 像素辦公室裡的角色」這個點子 2026 年已經有人做，也做得很成熟。最大的是 Pixel Agents（MIT，約 10.3k stars，2026-11-10 發布 v1.6.0）。[1][5]
- 主流做法是透過 Claude Code hooks（`PreToolUse`、`PermissionRequest`、`Stop` 等）或解析 JSONL transcript 推斷代理狀態，再映射成動畫。[1][6]
- 「一個專案 = 一間公司、部門由代理組成」這個概念，ChatDev（虛擬軟體公司）[19] 和 MetaGPT（「First AI Software Company」）[22] 早就有。不過它們主要是代理框架，不是像素辦公室視覺化。
- 我們的差異化切點：「等待其他代理交付時坐在椅子上轉圈」這種跨代理相依狀態，加上「多公司／多部門」的組織結構。現有專案裡沒看到完全相同的設計（只在列出的專案範圍內比對）。

## 2. 先前技術：專案一覽

| 專案 | 做什麼 | 狀態→動畫映射 | 技術棧 | 授權 | 活躍度 | 連結 |
|---|---|---|---|---|---|---|
| Pixel Agents | 把終端機中的 AI coding 代理變成小辦公室裡的像素角色；有 VS Code 擴充與 `npx pixel-agents` 瀏覽器版兩種形式[1] | 走到桌前坐下；編輯檔案時打字、搜尋時閱讀；等待輸入／權限時顯示氣泡提示[1]；閒置代理散步回來後坐在椅子上休息[3]；寵物系統（PR #219，2026-04-09 建立，已合併）[4] | React 19 + Canvas（webview-ui）、Fastify HTTP/WS 伺服器、Vite、esbuild[2] | MIT[1] | 建立於 2026-02-08；v1.6.0 發布於 2026-11-10[5] | [1] |
| Claude Office Visualizer | 即時像素辦公室，模擬 Claude Code 運作：「老闆」是主代理，會生出「員工」（subagents）[6] | Working／delegating／waiting 狀態指示、思考／對話氣泡；context 用量以垃圾桶裝紙表示，壓縮時老闆踩垃圾桶[6] | Next.js、PixiJS、FastAPI、Zustand，後端狀態機透過 WebSocket 推送[6] | MIT[7] | 建立於 2026-01-22；最後推送 2026-11-11；README 列出 v0.25.1（2026 年 11 月）[6][7] | [6] |
| Pixel Office（basriayaz） | 在像素辦公室裡經營一家 AI 代理公司：用角色編輯器聘人、看他們工作與聊天、設計辦公室[8] | 一眼看出誰在工作、誰在等權限、誰已完成；工作之間會走去茶水間、在桌邊聊天；任務失敗時同事會過來拍肩[8] | Node 20+、Claude Agent SDK；支援 Claude／Codex／Gemini／OpenRouter[8] | MIT[9] | 建立於 2026-09-16；最後推送 2026-11-12[9] | [8] |
| Agent Office（Pixel & Process） | 像素虛擬辦公室，可派任務、和代理聊天，代理透過 Claude Code 回應[10] | 出席狀態：active／paused／blocked／off hours；地圖上用對話氣泡顯示代理正在做的事[10] | TypeScript、Vite、SQLite／PostgreSQL（drizzle）[10] | MIT[11] | 建立於 2026-03-17；最後推送 2026-03-19（之後無推送）[11] | [10] |
| Star Office UI | OpenClaw 的像素辦公室看板，把代理的工作狀態視覺化[12] | 6 種狀態：idle／writing／researching／executing／syncing／error，自動映射到辦公室不同區域，搭配動畫與氣泡[12] | Flask 後端 + HTML/JS 前端，另有 Electron 桌寵版[12] | 程式碼 MIT；美術素材僅限非商業學習用途[12] | 建立於 2026-02-26；最後提交日期 查不到[12] | [12] |
| Pixel Office（chuucommie，VS Code） | 視覺化 Copilot 與 Antigravity／Gemini 代理的即時活動[13] | 工具執行與背景工作會即時顯示；辦公室寵物（PixelCat 等）會四處走動[13] | VS Code 擴充；技術細節 查不到 | 查不到 | 查不到 | [13] |
| AI Town（a16z） | MIT 授權的可部署入門套件，做一座 AI 角色生活、聊天、社交的虛擬小鎮[14] | 角色 sprite sheet 定義在 `data/characters.ts`；地圖由 Tiled JSON 轉換而來[14] | Convex（遊戲引擎／DB／向量搜尋）、PixiJS 渲染、React[14] | MIT[14] | 建立於 2023-07-16；最後推送 2026-11-16[15] | [14] |
| Generative Agents（Smallville） | 論文《Generative Agents: Interactive Simulacra of Human Behavior》的模擬程式與遊戲環境[16] | 角色 sprite 頭上用 emoji（pronunciatio）表示當下動作；走路動畫用 texture atlas[17] | Python 模擬伺服器 + Django 環境伺服器；前端 Phaser 3 + Tiled 地圖[16][17] | Apache-2.0[18] | 最後推送 2024-08-05（已停滯）[18] | [16] |
| ChatDev | 起初是「虛擬軟體公司」（CEO、CTO、Programmer 等角色）[25]；現已演進為 ChatDev 2.0 多代理編排平台[19] | 1.0 版附 Flask Visualizer，可看即時 log、重播 log 與 ChatChain[20]；像素辦公室動畫 查不到 | Python[21] | Apache-2.0[21] | v2.2.0 發布於 2026-03-23；最後推送 2026-11-06[21] | [19] |
| MetaGPT | 多代理框架，標語是「First AI Software Company」[22] | 像素視覺化 查不到（屬於「公司／角色」概念的先例） | Python[23] | MIT[23] | 最後推送 2026-01-21；最新 release v0.8.1（2024-04-22）[23] | [22] |

補充：

- 有 Hermes 外掛 `hermes-hq/plugins/pixel-office`，從 pixel-agents 移植渲染引擎（遊戲迴圈、Canvas 2D 渲染、BFS 尋路、角色 FSM、sprite 快取、版面序列化），並記錄了素材授權。[24]
- 2026-10-23 有一篇整理「開源 AI 代理辦公室」的文章，收錄 ChatDev、Pixel Agents 等，可作為市場參考。不過作者是競品 Munder Difflin 的開發者，有立場。[25]

## 3. 網頁渲染選項

| 選項 | 現況（日期） | 授權 | 適合度備註 |
|---|---|---|---|
| Phaser 4 | 2026 年 4 月推出[27]；最新 v4.2.1，2026-07-09 發布[26] | MIT[28] | 完整遊戲框架，內建 Tiled tilemap、動畫、arcade 物理；Smallville 用的是 Phaser 3[17] |
| PixiJS v8 | 2026-06-12 的月報涵蓋 v8.18.0[29]；最後推送 2026-11-17[30] | MIT[30] | 純 2D 渲染器，要自己寫遊戲邏輯；AI Town[14] 和 Claude Office[6] 都採用 |
| 純 Canvas 2D | — | — | Pixel Agents 用 React + Canvas 自己寫引擎[2]；依賴最少，但尋路、FSM、sprite 快取都要自己做[24] |
| KAPLAY | 4000.0.0-alpha.27.1，2026-05-12[31] | MIT[31] | TS 遊戲函式庫；v4000 仍是 alpha[31] |
| Excalibur | v1.0.1，2026-11-13[32] | BSD-2-Clause[32] | TS 2D 引擎 |
| Tiled（地圖編輯器） | v1.12.2，2026-05-27[35] | 編輯器 GPL-2.0-or-later；libtiled 為 BSD[34][35] | 免費開源的關卡編輯器，可匯出 JSON 等格式[33]；AI Town 和 Smallville 都用 Tiled 地圖[14][17] |

## 4. 像素辦公室素材包（授權是重點）

| 素材 | 授權重點 | 價格 | 連結 |
|---|---|---|---|
| LimeZu Modern Interiors（16x16，含角色產生器、100+ 動畫物件） | 付費完整版（至少 1.50 美元）可修改，可用於商業／非商業專案；不可轉售或散布[36] | 有免費版；完整版至少 1.50 美元[36] | [36] |
| LimeZu Modern Office – Revamped（16x16） | 可用於商業／非商業專案；不可轉售或散布原始素材；建議標示來源[24][37] | 2.50 美元[37] | [37] |
| JIK-A-4 MetroCity 免費角色包（Pixel Agents 角色的來源）[1] | CC0（Creative Commons Zero v1.0）；不必標示來源[38] | 自由出價[38] | [38] |
| Retropi Office Interior Tileset（16/32/48） | 可修改並商用；不可轉售或散布；不可用於 web3／NFT；不可拿來訓練 AI；必須標示來源[39] | 至少 2 美元[39] | [39] |
| Kenney 素材（如 Roguelike Indoors） | 全部為 CC0 公共領域，可商用，不必標示來源[40] | 免費 | [40] |
| Donarg Office Tileset | 付費，Agent Office 不隨附[10]；授權條款 查不到 | 查不到 | [10] |
| lennoxstudio Office Pixel Art Mega Bundle | 授權 查不到（只確認 bundle 存在）[41] | 查不到 | [41] |
| Star Office UI 內附美術 | 僅限非商業學習用途，商用產品不可用[12] | — | [12] |

注意：付費素材（LimeZu、Retropi、Donarg）都禁止「散布」。開源 repo 不能直接放這些素材的原始檔，要比照 Agent Office 的做法，讓使用者自己購買後放入。[10][24]

## 5. 我們可以重用或學習的

- **狀態偵測**：直接採用 Claude Code hooks（`SessionStart`、`PreToolUse`、`PermissionRequest`、`Stop`）為主、JSONL transcript 掃描為輔的雙路徑設計。[1]
- **狀態分類參考**：Star Office UI 的 6 態[12]、Agent Office 的 active／paused／blocked[10]，以及 Pixel Agents「工具類型 → 動作」（寫入＝打字、搜尋＝閱讀）的映射。[1]
- **引擎**：Pixel Agents 是 MIT 授權，Canvas 引擎（尋路、角色 FSM、sprite 快取、版面序列化）可以合法 fork 或移植，Hermes 外掛就是這樣做的。[1][24]
- **寵物與閒逛**：Pixel Agents 寵物系統（PR #219）[4]、Pixel Office 的閒置社交行為（聊天、茶水間、拍肩）[8]，都可參考來做「閒置時逛辦公室、逗貓」。
- **組織結構**：Claude Office 的「老闆／員工＝主代理／subagent」與多樓層建築[6]、basriayaz Pixel Office 的「聘用員工、多間辦公室（每家公司一間）」[8]，都和我們的「專案＝公司」概念接近。
- **技術選型**：已有前例證明 PixiJS 加 WebSocket 推送狀態這條路可行[6][14]；需要 tilemap、相機、物理時可以選 Phaser 4。[26][27]
- **素材**：原型期先用 CC0 素材（MetroCity、Kenney），沒有授權風險。[38][40]

## 6. 我們必須自己設計的

- **「等待交付」狀態**：現有專案都只畫單一代理自己的狀態（工作中／等使用者權限／完成）。「在等另一個代理交付 → 坐在椅子上轉圈」需要我們自己建模代理之間的相依關係（誰在等誰）。這需要我們自己的協作層或任務圖，hooks 不會直接提供。
- **公司／部門階層與 UI**：多專案就是多公司、部門分組、跨公司總覽，現有專案沒有相同的資料模型。
- **動畫狀態機規格**：明確定義 busy、spinning、idle-wander、play-with-cat 之間的轉換條件與優先順序（例如等待中被派新任務時怎麼辦）。
- **素材策略**：決定要用付費素材（不能放進 repo）、CC0 素材，還是自繪或委託；也要確認角色需要的「轉椅子」「逗貓」動畫幀。現成素材包有沒有這些幀，查不到，要購買後實際檢查。
- **非 Claude 代理的接入協定**：Pixel Agents 目前只支援 Claude Code[1]，若要接其他代理，事件協定要自己定。

## Sources

[1] https://github.com/pixel-agents-hq/pixel-agents — pixel-agents repo
[2] https://github.com/pixel-agents-hq/pixel-agents/blob/main/CONTRIBUTING.md — pixel-agents CONTRIBUTING
[3] https://github.com/pixel-agents-hq/pixel-agents/blob/main/CHANGELOG.md — pixel-agents CHANGELOG
[4] https://github.com/pixel-agents-hq/pixel-agents/pull/219 — pixel-agents PR #219 pets
[5] https://api.github.com/repos/pixel-agents-hq/pixel-agents — GitHub API pixel-agents
[6] https://github.com/paulrobello/claude-office — claude-office
[7] https://api.github.com/repos/paulrobello/claude-office — GitHub API claude-office
[8] https://github.com/basriayaz/pixel-office — basriayaz pixel-office
[9] https://api.github.com/repos/basriayaz/pixel-office — GitHub API basriayaz/pixel-office
[10] https://github.com/Pixel-Process-UG/agent-office — agent-office
[11] https://api.github.com/repos/Pixel-Process-UG/agent-office — GitHub API agent-office
[12] https://github.com/ringhyacinth/Star-Office-UI — Star-Office-UI
[13] https://marketplace.visualstudio.com/items?itemName=chuucommie.copilot-pixel — Pixel Office (Copilot) VS Code
[14] https://github.com/a16z-infra/ai-town — AI Town
[15] https://api.github.com/repos/a16z-infra/ai-town — GitHub API ai-town
[16] https://github.com/joonspk-research/generative_agents — Generative Agents
[17] https://raw.githubusercontent.com/joonspk-research/generative_agents/main/environment/frontend_server/templates/home/main_script.html — Smallville main_script.html
[18] https://api.github.com/repos/joonspk-research/generative_agents — GitHub API generative_agents
[19] https://github.com/OpenBMB/ChatDev — ChatDev
[20] https://github.com/OpenBMB/ChatDev/blob/chatdev1.0/wiki.md — ChatDev 1.0 wiki
[21] https://api.github.com/repos/OpenBMB/ChatDev — GitHub API ChatDev
[22] https://github.com/FoundationAgents/MetaGPT — MetaGPT
[23] https://api.github.com/repos/FoundationAgents/MetaGPT — GitHub API MetaGPT
[24] https://github.com/hermes-hq/plugins/blob/main/plugins/pixel-office/LICENSES.md — hermes-hq pixel-office LICENSES
[25] https://munderdiffl.in/blog/ai-agent-office-github — Munder Difflin blog Oct 2026
[26] https://github.com/phaserjs/phaser/releases — Phaser releases
[27] https://phaser.io/news/2026/05/phaser-3-vs-phaser-4 — Phaser 3 vs 4
[28] https://api.github.com/repos/phaserjs/phaser — GitHub API phaser
[29] https://pixijs.com/blog/june-2026 — PixiJS June 2026
[30] https://api.github.com/repos/pixijs/pixijs — GitHub API pixijs
[31] https://api.github.com/repos/kaplayjs/kaplay — GitHub API kaplay
[32] https://api.github.com/repos/excaliburjs/Excalibur — GitHub API Excalibur
[33] https://www.mapeditor.org — Tiled
[34] https://doc.mapeditor.org/_/downloads/en/stable/pdf — Tiled docs PDF
[35] https://api.github.com/repos/mapeditor/tiled — GitHub API tiled
[36] https://limezu.itch.io/moderninteriors — LimeZu Modern Interiors
[37] https://limezu.itch.io/modernoffice — LimeZu Modern Office
[38] https://jik-a-4.itch.io/metrocity-free-topdown-character-pack — JIK-A-4 MetroCity
[39] https://retropi-art.itch.io/office — Retropi Office Interior Tileset
[40] https://kenney.nl/support — Kenney support CC0
[41] https://itch.io/s/196256/office-pixel-art-mega-bundle — lennoxstudio Office bundle
