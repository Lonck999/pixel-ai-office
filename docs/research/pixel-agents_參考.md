# 參考：pixel-agents-hq/pixel-agents

- 查閱日期：2026-11-18（讀 README、CLAUDE.md 架構段落〔Communication Flow、Provider、Team、Agent Status、Office UI〕、檔案樹 739 個檔）
- 網址：https://github.com/pixel-agents-hq/pixel-agents（原 pablodelucca/pixel-agents，同一個專案）
- 使用者提供，作為像素辦公室的參考

## 基本資料

| 項目 | 內容 |
| --- | --- |
| 說明 | A playful way to manage your AI workforce；把終端機裡的 AI coding agent 變成小辦公室裡的像素角色 |
| 授權 | MIT |
| 星數 | 10,280 |
| 建立 | 2026-02-08 |
| 發版 | v1.6.0 2026-11-10、v1.5.0 2026-10-17、v1.4.1 2026-08-15（持續更新） |
| 形式 | 同一份程式兩種：VS Code 擴充；`npx pixel-agents` 本機伺服器＋瀏覽器 |
| 平台 | Windows、Linux、macOS；Node 20+ |
| 支援的 agent | 目前只有 Claude Code（相容到 Claude Code v2.1.309）；Codex、Gemini、Cursor 在路線圖 |
| 技術 | TypeScript；伺服器 Fastify＋WebSocket＋PTY；畫面 React＋Canvas（遊戲狀態放在獨立的 `OfficeState` 類別，不放 React state）；AsyncAPI 3.0 定義前後端訊息（伺服器→畫面 46 種、畫面→伺服器 34 種），訊息型別由規格自動產生 |
| 美術 | 角色以 JIK-A-4 MetroCity（CC0）為基礎；可載入外部素材包 |

## 怎麼運作

- **狀態來源兩條**：Claude Code hooks（SessionStart、PreToolUse、PermissionRequest、Stop…）HTTP POST 到伺服器（預設）；hooks 不能用時改讀 `~/.claude/projects/` 的 JSONL 對話紀錄推測。
- **一條管線**：hook／對話紀錄 → 轉成統一的 `AgentEvent`（toolStart、toolEnd、turnEnd、subagentStart、permissionRequest、sessionStart、sessionEnd…）→ `AgentRuntime` → `AgentStateStore` → 廣播給畫面。
- **加一種 agent CLI = 加一個資料夾**（`server/src/providers/hook/<id>/`），runtime 與畫面不用改。
- **角色動作（狀態機）**：工作中 → 走到座位坐下，依工具打字（寫檔、跑指令）或閱讀（讀檔、搜尋）；閒置 → 隨機閒晃，走一段後回座位；等權限 → 頭上「...」琥珀色泡泡，點掉才消失；做完一輪 → 綠色勾勾 2 秒，並有提示音。
- **子 agent／隊友**：Claude 的 sub-agent 會變成小助手角色站在主角旁邊；Claude Agent Teams 的隊友有自己的座位。
- **辦公室編輯器**：地板、牆、家具、地毯；可畫有名字的「區域（Area）」，指定某個資料夾的 agent 優先坐在那區；可放寵物；版面匯出成 JSON。
- **角色**：衣櫃（身體、頭髮、衣服、配件）、調色、像素編輯器；角色名冊可指定預設給某個資料夾。
- **資料夾（Directory）**：agent 要在哪個資料夾工作；從名冊挑角色、再挑資料夾，就用這個角色開一個 agent。
- **其他**：每個 agent 有「剩餘 context」血條；Claude 方案額度條（週、5 小時）；過去的對話可一鍵恢復；8-bit 背景音樂；手機版。
- **路線圖**（README「Where This Is Going」）：一個專案一個辦公室、像存檔一樣打開；拖框組隊；**agent 之間交接工作**；讓 agent 自己從看板領任務——方向跟我們很像，但大多還沒做。

## 跟我們的平台比較

可以直接借用或對應：
- 像素 2D、俯視辦公室、角色走到座位工作、閒置閒晃、寵物 → 跟我們的角色動作幾乎一樣
- 「區域」對應我們的**部門**（部門的人坐在自己那區）
- 「名冊角色＋選資料夾開 agent」= **角色共用、每次開新對話**
- 統一事件 `AgentEvent` 與「加一種 CLI 加一個資料夾」→ 我們的「轉接層」照這個分法
- 用 AsyncAPI 定義前後端訊息 → 交接格式、狀態訊息可照做
- 美術用 CC0 的 MetroCity，可商用

要自己做：
- 部門流程、交接單、退件迴圈、專案經理、技能部門——它都沒有（路線圖有提交接，還沒做）
- 「等另一個 agent 交付」的狀態（它只有等使用者權限、做完一輪）→ 轉椅子要自己加
- 大樓、多層樓、總覽
- 每家公司一個 Docker 容器（它直接在本機資料夾跑）
- 它是 React，我們決定 Vue；但遊戲狀態與繪圖在獨立類別，搬到 Vue 比 agent-office（three.js）容易

## 結論

比 agent-office 更貼近我們：像素 2D、持續更新、MIT、架構分層清楚。可考慮「以它的辦公室畫面為底，往上加部門流程與大樓」，或「用 Vue 重寫畫面、參考它的事件管線與角色狀態機」——兩條路會影響已決定的「前端用 Vue」，要跟使用者討論。
