# 技術選項 1：可程式化驅動、多個獨立 session 並行的 AI Agent 工具調查

- 調查日期：2026-11-18（下文所有「查證日」若未另註，皆為此日）
- 調查範圍：Claude Agent SDK / Claude Code headless、OpenAI Codex SDK / app-server、Hermes Agent（Nous Research）、OpenCode V2、Google Gemini CLI / Antigravity CLI
- 原則：每項說法附來源 URL；查不到的寫「查不到」，不從記憶補。
- 說明：任務說明把「Claude Code by Anthropic」的文件寫成 `https://hermes-agent.nousresearch.com/docs`，但該網址實際是 **Nous Research 的 Hermes Agent**，不是 Anthropic 的 Claude Code。所以本報告把兩者分開寫：Claude Code 寫在第 1 節，Hermes Agent 寫在第 3 節。
- 版本與發版日期都是 2026-11-18 用 `gh api repos/<repo>/releases` 查到的。

---

## 0. 平台需求對照（評分基準）

| 需求 | 說明 |
|---|---|
| R1 獨立 session | 每個 agent 各有自己的對話歷史，彼此不共用 |
| R2 並行 | 同一台機器同時跑很多個 |
| R3 即時狀態 | 能分辨工作中、等待中、閒置三種狀態，用來驅動像素動畫 |
| R4 隔離 | 每家公司使用獨立的容器或 VM，agent 可以讀寫檔案、執行指令 |
| R5 網路搜尋 | 內建或可外掛 |
| R6 Windows 11 | 先在使用者的 PC 上執行，之後移到常駐伺服器 |

---

## 1. Claude Agent SDK（前身 Claude Code SDK）／Claude Code headless（Anthropic）

**啟動獨立 session**
- 官方提供 Python 與 TypeScript 函式庫，內含 Claude Code 的工具、agent loop 和 context 管理；其他語言可以用 `claude -p` 加上 `--output-format json` 以子程序方式呼叫。來源：https://code.claude.com/docs/en/agent-sdk/overview
- 每個 session 對應一個 `claude` CLI 子程序，透過 stdio 溝通。N 個並行 session 就是 N 個子程序，各有自己的 process tree 和 transcript 檔。如果要分開檔案系統，每個 `query()` 傳不同的 `cwd`。來源：https://code.claude.com/docs/en/agent-sdk/hosting
- `resume` 用 session ID 接回指定 session，官方說明多 session 的情境（例如一個使用者一個 session）必須用這個方式；另外有 `continue`（接回最近一次）和 `fork`（複製歷史後分支）。Python 的 `ClaudeSDKClient` 可以在同一個程序內維持多輪對話。來源：https://code.claude.com/docs/en/agent-sdk/sessions
- CLI 的做法：`claude -p ... --output-format json | jq -r '.session_id'` 取得 ID，再用 `--resume "$session_id"` 接續。來源：https://code.claude.com/docs/en/headless
- 跨主機保存 transcript 可以接 `SessionStore` adapter；transcript 預設存在 `~/.claude/projects/`。來源：https://code.claude.com/docs/en/agent-sdk/hosting

**即時狀態／事件**
- 設定 `include_partial_messages`（Python）或 `includePartialMessages`（TS）後，SDK 會吐出 `StreamEvent`，內含 `content_block_start`、`tool_use`、`text_delta` 等原始 API 事件。注意：subagent 的 token 級 delta 不會轉發。來源：https://code.claude.com/docs/en/agent-sdk/streaming-output
- CLI 用 `--output-format stream-json --verbose --include-partial-messages` 輸出逐行 JSON，最後一行是 `result`，內含費用和 session 資訊。來源：https://code.claude.com/docs/en/headless
- Hooks 和權限 callback 可以在 agent 生命週期的關鍵點執行自訂程式碼，能用來標記「等待核准」。來源：https://code.claude.com/docs/en/agent-sdk/overview
- 「等待另一個 agent」這種狀態官方沒有現成概念，需要平台自己定義（推論）。

**沙箱／隔離**
- 內建沙箱只管 shell 指令；檔案工具、MCP、hooks 都在沙箱外。macOS 使用 Seatbelt，Linux 和 WSL2 使用 bubblewrap。**原生 Windows 不做沙箱**，指令直接在主機上執行。來源：https://code.claude.com/docs/en/sandboxing
- 官方建議每個任務或租戶一個容器，cookbook 附 Docker、Modal、Kubernetes 範例。資源建議起點是每個 agent 約 1 GiB RAM、5 GiB 磁碟、1 CPU。來源：https://code.claude.com/docs/en/agent-sdk/hosting

**Windows**
- 可原生安裝，但原生 Windows 的沙箱標示為 Not supported；WSL2 才支援沙箱。來源：https://code.claude.com/docs/en/setup

**模型／計費**
- 使用 Claude 模型，可經 Anthropic API，或 Bedrock、Google Cloud Agent Platform、Microsoft Foundry。來源：https://code.claude.com/docs/en/headless
- 官方條款：**第三方產品（包括用 Agent SDK 做的 agent）除非事先核准，不得使用 claude.ai 登入或訂閱額度**，必須用 API key。來源：https://code.claude.com/docs/en/agent-sdk/overview
- API 價格（每百萬 token，輸入／輸出）：Opus 5.5 是 $4 / $20；Sonnet 5.5 是 $2 / $10；Fable 5.2 是 $8 / $40。來源：https://platform.claude.com/docs/en/about-claude/pricing 、https://platform.claude.com/docs/en/models/overview

**授權與成熟度**
- Agent SDK 適用 Anthropic Commercial Terms，並非開源 SDK 授權。來源：https://code.claude.com/docs/en/agent-sdk/overview
- GitHub 上 `claude-agent-sdk-python` 標示 MIT，`claude-agent-sdk-typescript` 未標示授權（來源：GitHub API，2026-11-18）。
- Claude Code 本體的 LICENSE 是「© Anthropic PBC. All rights reserved」，屬閉源。來源：https://github.com/anthropics/claude-code/blob/main/LICENSE.md
- 發版頻率極高：claude-code v2.1.327 於 2026-11-17 發布；SDK Python v0.2.184 於 2026-11-18、TS v0.3.327 於 2026-11-17 發布，約每 1–3 天一版。來源：https://github.com/anthropics/claude-code/releases 、https://github.com/anthropics/claude-agent-sdk-python/releases

**限制**
- 一個 session 就是一個常駐子程序，記憶體會隨 session 長度增長。來源：https://code.claude.com/docs/en/agent-sdk/hosting
- 只能使用 Claude 模型。
- 不能用訂閱制，只能按 API 用量計費。
- 原生 Windows 沒有沙箱。

---

## 2. OpenAI Codex SDK／Codex app-server／Codex CLI

**啟動獨立 session**
- TypeScript：`@openai/codex-sdk`，需要 Node 18 以上；用 `codex.startThread()` 建立 thread、`thread.run()` 執行，`resumeThread(id)` 接回。來源：https://developers.openai.com/codex/sdk
- Python：`pip install openai-codex` 已是 stable 版，透過 JSON-RPC 控制本機的 Codex app-server，發佈的套件內附 pinned 版本的 Codex CLI runtime。來源：https://developers.openai.com/codex/sdk
- app-server 是 VS Code 擴充等富客戶端使用的介面，使用 JSON-RPC 2.0，傳輸方式有 stdio（預設）、WebSocket（標示 experimental 且 unsupported）和 Unix socket。主要方法包括 `thread/start`、`thread/resume`、`thread/fork`、`turn/start`、`turn/interrupt`、`turn/steer`。來源：https://developers.openai.com/codex/app-server
- 舊的 `codex mcp-server` 已經移除，官方改推 app-server。來源：https://developers.openai.com/codex/sdk

**即時狀態／事件**
- SDK 提供 `thread.runStreamed()`，事件包括 `item.completed`、`turn.completed`（含 usage）等。來源：https://github.com/openai/codex/tree/main/sdk/typescript
- app-server 提供「streamed agent events」和核准請求（例如 server request `item/permissions/requestApproval`），可以直接對應到「等待核准」狀態。來源：https://developers.openai.com/codex/app-server

**沙箱／隔離**
- SDK 有 `read_only`、`workspace_write`、`full_access` 三種預設，可以逐 turn 切換。來源：https://developers.openai.com/codex/sdk
- **原生 Windows 有沙箱**，共三種實作：`mxc`（推薦，原生程序隔離，不需管理員設定）、`elevated`（舊版後備，需管理員設定）、`unelevated`（網路隔離較弱）。來源：https://developers.openai.com/codex/windows

**模型／計費**
- 可以用 ChatGPT 登入走訂閱額度，或用 API key 按量計費；Codex cloud 只接受 ChatGPT 登入。來源：https://developers.openai.com/codex/auth
- 方案：Free $0、Go $8、Plus $20、Pro、Business、Edu、Enterprise，每 5 小時有訊息額度，可能另有週上限；API key 按標準 API 費率計費。來源：https://developers.openai.com/codex/pricing
- 模型：GPT-6.1 Sol、GPT-6.2 Sol、GPT-6.2 Astra、GPT-6 Luna 等。GPT-5.5 已於 2026-10-14 從 ChatGPT 登入的 Codex 退役，但 API key 不受影響。也支援自訂的 Responses API 相容 provider。來源：https://developers.openai.com/codex/models
- 「第三方平台能不能用使用者的 ChatGPT 訂閱來驅動多個 agent」：官方條款**查不到**明確說法。

**授權與成熟度**
- openai/codex 採 Apache-2.0。最新正式版 rust-v0.170.0 於 2026-11-18 發布，alpha 版幾乎每天出。來源：https://github.com/openai/codex/releases

**限制**
- WebSocket 傳輸仍是 experimental；非 loopback 的監聽預設沒有驗證，必須自己設定 `--ws-auth`。來源：https://developers.openai.com/codex/app-server
- 走訂閱時，額度是所有並行 agent 共用的。來源：https://developers.openai.com/codex/pricing

---

## 3. Hermes Agent（Nous Research；即任務給的 docs 網址）

**啟動獨立 session**
- 內建 OpenAI 相容的 API server，用 `hermes gateway` 啟動，預設監聽 `http://127.0.0.1:8642/v1`。提供 `/v1/chat/completions`、`/v1/responses`、`/v1/runs`、`/api/sessions/{id}/chat/stream`。用 `X-Hermes-Session-Key`、`session_id` 指定 session；並行數由 `max_concurrent_runs` 控制（範例值 10，設 0 表示不限）。來源：https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server
- 也可以當 ACP server，透過 stdio 對接 ACP 相容的 host，能取得 chat、工具活動、diff、終端指令、核准提示和串流輸出。來源：https://hermes-agent.nousresearch.com/docs/user-guide/features/acp
- **Bot Mode / Profiles**：每個 Bot 就是一個 profile，有自己的設定、記憶、skills、憑證和聊天紀錄（`~/.hermes/profiles/<name>/`）。Bot 之間可以互傳訊息、開群組聊天，每個 Bot 可以使用不同的模型。這和「部門＝agent」的概念非常接近。來源：https://hermes-agent.nousresearch.com/docs/user-guide/bot-mode

**即時狀態／事件**
- 所有 SSE 串流每 10 秒送一次 keepalive。Responses 串流有 `response.output_item.added`、`response.completed` 等事件；Chat Completions 有 `hermes.tool.progress`；`/v1/runs/{id}/events` 提供 run 事件，終止狀態有 `cancelled`、`failed`。來源：https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server

**沙箱／隔離**
- terminal backend 可選 local、Docker、SSH、Daytona、Modal、Vercel Sandbox 或 plugin。來源：https://hermes-agent.nousresearch.com/docs/llms.txt
- Docker backend 的做法是一個 Hermes 程序對應一個持續存在的沙箱容器。如果要做到「一家公司一個容器」，可行的設計是每家公司一個 profile 或一個 gateway 程序（推論）。來源：https://hermes-agent.nousresearch.com/docs/user-guide/docker
- 有網路 egress 隔離文件。來源：https://hermes-agent.nousresearch.com/docs/llms.txt

**Windows**
- Windows 10/11 列為 Tier 1，支援 x86_64 和 aarch64，可用 `install.ps1` 或 MSIX 安裝（MSIX 需 Windows 11 22H2 以上）；也支援 WSL2 和 Docker。來源：https://hermes-agent.nousresearch.com/docs/getting-started/platform-support

**模型／計費**
- 可用 Nous Portal、OpenRouter、OpenAI、Anthropic、Google，或任何 OpenAI 相容端點，按各家 API 計費；Nous Portal 另有訂閱方案。來源：https://hermes-agent.nousresearch.com/docs/llms.txt 、https://hermes-agent.nousresearch.com/docs
- Portal 打包了網頁搜尋、瀏覽器等工具。來源：https://hermes-agent.nousresearch.com/docs

**授權與成熟度**
- MIT 授權，GitHub 約 26.4 萬星。v0.23.2 於 2026-11-16 發布，canary 版每天出。來源：https://github.com/NousResearch/hermes-agent/releases

**限制**
- API server 不能綁定其他介面（CLI、TUI、Desktop、ACP）擁有的 session，會回 409。來源：https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server
- 功能面廣、版本變動快，升級時的相容性需要自己驗證（推論）。

---

## 4. OpenCode V2（anomalyco/opencode，原 sst/opencode）

**啟動獨立 session**
- `@opencode/sdk` 可以把 OpenCode server 直接嵌進應用程式，不開 HTTP。API 包括 `sessions.create({location:{directory}})`、`sessions.prompt()`，以及 worktree 管理。來源：https://opencode.ai/docs/build/sdk/
- 也有 HTTP API：173 個 operation，附 OpenAPI 3.1，包括 session fork、逐 session 切換模型或 agent、`/api/session/{id}/shell` 等。來源：https://opencode.ai/docs/api/
- V1 的 `opencode serve` 文件仍在。來源：https://opencode.ai/docs/server/

**即時狀態／事件**
- `opencode.events.subscribe()` 是 AsyncIterable 串流；V1 server 有 `/event` SSE。來源：https://opencode.ai/docs/build/sdk/ 、https://opencode.ai/docs/server/
- shell 執行時會發出 `shell.started` 和 `shell.ended` 事件。來源：https://opencode.ai/docs/api/

**沙箱／隔離**
- 有權限規則（allow / ask / deny）。來源：https://opencode.ai/docs/permissions/
- OS 級沙箱：**查不到**。
- 官方有 Docker 映像 `ghcr.io/anomalyco/opencode`。來源：https://opencode.ai/docs/

**Windows**
- 有 Windows x64 和 ARM64 原生 binary，但「Windows package managers are not supported」。來源：https://opencode.ai/docs/

**模型／計費**
- 使用 models.dev 的 provider 目錄，支援自訂 OpenAI 相容 provider，也支援用 ChatGPT Plus/Pro 登入（扣該方案的額度）。另有自家訂閱 OpenCode Go。來源：https://opencode.ai/docs/providers/

**授權與成熟度**
- MIT，GitHub 約 22.8 萬星。v2.3.2 於 2026-11-18 發布，v1.19.6 仍在維護。來源：https://github.com/anomalyco/opencode/releases

**限制**
- V1 到 V2 是大改版（有官方遷移文件）；HTTP API 標示 Experimental。來源：https://opencode.ai/docs/api/

---

## 5. Google：Gemini CLI／Antigravity CLI

- Gemini CLI 採 Apache-2.0，有 headless 模式（`-p` 或非 TTY），支援 `--output-format json` 和 JSONL 串流事件（`init`、`message`、`tool_use`、`tool_result`…）。來源：https://geminicli.com/docs/cli/headless
- **重大變動**：Gemini CLI 現在只服務 Gemini Code Assist Standard / Enterprise。免費版和 Google AI Pro/Ultra 已於 2026-06-18 轉到 Antigravity CLI，而且 Gemini CLI 沒有針對 Gemini 4 以上調校。來源：https://github.com/google-gemini/gemini-cli
- 最新版 v0.68.0 於 2026-11-10 發布。來源：https://github.com/google-gemini/gemini-cli/releases
- Antigravity CLI（`agy`）支援 Windows PowerShell 和 CMD 安裝，有 subagents 和並行 agent session，但官方頁面以 TUI 為主。來源：https://antigravity.google/product/antigravity-cli 、https://antigravity.google/docs/cli/getting-started
- Antigravity CLI 的 headless／SDK／串流事件：**查不到**。授權、價格：**查不到**。
- 結論：不建議當作第一選擇。

---

## 6. 比較表

| 項目 | Claude Agent SDK | Codex SDK / app-server | Hermes Agent | OpenCode V2 | Gemini/Antigravity |
|---|---|---|---|---|---|
| 獨立 session API | ✅ query/resume/fork | ✅ thread start/resume/fork | ✅ HTTP + session key、profiles | ✅ 嵌入式 SDK + HTTP | Gemini：CLI `-p`；agy：查不到 |
| 即時事件 | ✅ StreamEvent / stream-json | ✅ runStreamed、JSON-RPC 通知 | ✅ SSE（runs/responses） | ✅ events.subscribe / SSE | Gemini：JSONL |
| 原生 Windows 沙箱 | ❌（需 WSL2） | ✅ mxc/elevated | 用 Docker backend | 查不到 | 查不到 |
| 容器／VM | 官方 Docker/K8s/Modal 範例 | 自行包裝 | Docker/SSH/Daytona/Modal | Docker 映像 | — |
| 模型 | 只有 Claude | OpenAI（另可自訂 Responses 端點） | 多家 | 多家 | Gemini |
| 計費 | 只能用 API key | 訂閱或 API key | 依 provider | 依 provider／訂閱 | — |
| 授權 | 商業條款（CLI 閉源） | Apache-2.0 | MIT | MIT | Apache-2.0 / 查不到 |
| 最新版（查證日 11-18） | v2.1.327（11-17） | v0.170.0（11-18） | v0.23.2（11-16） | v2.3.2（11-18） | v0.68.0（11-10） |

## 7. 建議

**首選：Claude Agent SDK，或 Codex SDK，作為「每個 agent 一個子程序」的執行核心，再由平台自建 orchestrator。**
- 兩者都有正式且穩定的 session ID、resume、fork，以及串流事件，可以直接對應到「工作中」（有 tool_use 或 delta）、「閒置」（收到 result 或 turn.completed）、「等待」（核准請求，或平台自己定義的 agent 間等待）。
- 在 Windows 11 PC 的階段，**Codex 的原生 Windows 沙箱是一大優勢**；Claude 在原生 Windows 上沒有沙箱，要做隔離得用 WSL2 或 Docker。
- 移到伺服器後，Claude 官方的 hosting 文件（一 session 一子程序、每 agent 約 1 GiB RAM 的建議、SessionStore）最完整，最適合「每家公司一個容器」的設計。
- 建議在 orchestrator 加一層 adapter，同時支援 Claude 與 Codex，避免被單一供應商鎖定。

**次選或備案：Hermes Agent。** 它的 Bot Mode（多個具名 agent、各自的模型和記憶、互相傳訊）加上 OpenAI 相容 API 和 SSE，和本專案概念最接近，且是 MIT、支援多模型、Windows 為 Tier 1。缺點是平台本身變動快，也不是業界標準的 SDK 介面。

**OpenCode V2** 也值得在原型階段評估（MIT、多模型、嵌入式 SDK），但它的 API 標示 Experimental，也查不到 OS 級沙箱。

## 8. 風險

1. **計費與條款**：Anthropic 明文禁止第三方產品使用 claude.ai 訂閱，所以多 agent 並行的成本只能按 API 用量估算。Codex 用 ChatGPT 訂閱驅動第三方平台是否合規，查不到明確條款，需要再確認。
2. **發版過快**：各家幾乎每天發版，必須鎖定版本（pin），並寫回歸測試。
3. **資源**：一個 agent 就是一個常駐子程序（以約 1 GiB RAM 起跳），單台 PC 能同時跑的數量有限。
4. **隔離**：內建沙箱只管 shell，檔案工具、MCP 等仍在沙箱外，要做到真正的公司級隔離還是得靠容器或 VM。
5. **「等待其他 agent」的狀態**：沒有任何工具原生提供，需要平台的 orchestrator 自己實作。
6. **WebSocket／HTTP 暴露**：Codex 的 WebSocket 和 Hermes／OpenCode 的 server 都必須設定驗證，而且只綁定 localhost。
