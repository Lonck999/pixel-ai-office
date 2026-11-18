# 參考：AgentSystemLabs/agent-office

- 查閱日期：2026-11-18（讀 README、docs/how-it-works.md、docs/features.md、docs/agents.md、package.json、檔案樹）
- 網址：https://github.com/AgentSystemLabs/agent-office
- 使用者提供，作為「大樓地圖，每層一個專案」的參考

## 基本資料

| 項目 | 內容 |
| --- | --- |
| 說明 | A cartoon **3D** office where your team hires Claude Code workers at desks（不是像素風） |
| 授權 | MIT |
| 星數 | 932 |
| 建立 | 2026-09-26 |
| 最後發版 | v0.1.211，2026-10-09（之後沒有 commit，約 6 週） |
| 作者聲明 | README 開頭：Work in progress，為作者一個人的工作方式打造，版本之間會有破壞性變更，建議 fork 後改成自己要的 |
| 技術 | TypeScript；伺服器 Node（node-pty、ws、@xterm/headless）；畫面 three.js（3D）、React 18 |
| 平台 | macOS／Linux／Windows（有 install.ps1）；PTY 主機用 Unix socket，Windows 實際穩不穩查不到 |

## 它怎麼運作（跟我們有關的部分）

- **一個 repo 一層樓**：電梯選 GitHub repo → clone → 開一層。每層有自己的桌子、worker、issue／PR 看板、任務佇列。從外面看，大樓隨專案數長高。
- **電梯面板顯示各層有幾個 worker 在忙、幾個在等人**；別層有 worker 開始等你時會提醒。
- **worker = 一個 agent CLI 程序**（Claude Code、Codex、OpenCode 等，一個 PTY 一個），筆電上顯示它的即時終端機，任何人都能打字。
- **狀態偵測**：Claude Code 用 hooks（UserPromptSubmit、PreToolUse、PostToolUse、PermissionRequest、Notification、Stop、SessionStart）`curl` 到只聽 127.0.0.1 的 hook 伺服器，每個 worker 一組 token。狀態：starting／ready／working／waiting for input／done。
- **等你的時候**：桌子上方亮紅色信標、畫面橫幅寫誰在等什麼、警報聲；做完的會跳起來叮一聲；按 N 直接跳到下一個在等你的。
- **費用**：讀 Claude Code 對話紀錄裡每則訊息的 token 用量自己算價錢；有每日預算、超過可暫停（`AGENT_OFFICE_BUDGET`）。只算 Claude。
- **agent 管 agent**：每個 worker 都能透過 `agent-office` MCP 伺服器或 `office-workers` 指令，列出、雇用、傳訊息、送走其他 worker。
- **會議**：把幾個 worker 叫到會議桌，共用一個 git worktree，一輪一輪各自寫指定檔案，寫完才進下一步——最接近我們「部門來回討論」的設計。
- **隔離**：每個 worker 可有自己的 git worktree 分支；**不是**容器隔離，全部跑在同一台機器、同一個使用者底下。
- **登入**：支援 `claude setup-token`（用 Claude 訂閱）或 API key。
- **地圖可換**：辦公室、城堡、太空站，地圖是 JSON 設定。

## 跟我們的平台比較

相同或可借用：
- 每層一個專案、從外面看是一棟大樓、電梯面板顯示各層忙碌／等待數量 → 就是使用者要的總覽
- 用 Claude Code hooks 判斷狀態、每個 worker 一組 token 回報 → 我們判斷「忙碌」「等你」可照做
- 「等你」的信標、按一鍵跳到下一個等你的 → 對應我們的驚嘆號與「待你處理清單」
- 讀對話紀錄自己算費用、每日預算 → 對應「費用與用量」
- 會議模式（輪流寫檔、寫完才下一步）→ 部門來回討論可參考
- 地圖用 JSON 設定 → 符合擴充性

不同、要自己做：
- 它是 **3D**，我們是**像素風 2D**：畫面程式幾乎不能沿用
- 它是「人雇 worker、人派工作」；**沒有部門、流程、交接格式、退件迴圈、專案經理**，這些是我們的核心
- 沒有「等另一個 agent 交付」這種狀態（只有等人）→ 轉椅子要自己做
- 隔離只到 git worktree，不是每家公司一個容器
- 前端是 React + three.js，我們決定 Vue
- 作者聲明會常有破壞性變更，且 10/09 之後沒更新 → 不適合直接依賴，只適合參考做法或挑片段

## 結論

拿它當「大樓＋每層一個專案＋狀態偵測＋等你提醒＋費用」的設計參考；程式不直接 fork（3D、React、沒有部門流程）。MIT 授權，若要抄片段（例如 hooks 設定、費用計算）要保留授權聲明。
