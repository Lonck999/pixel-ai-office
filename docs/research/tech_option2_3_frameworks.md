# 技術選項 2/3：多代理編排框架 vs. 自建（直接呼叫模型 API）

- 專案：pixel-ai-office（每個專案＝一間像素風公司，每個部門＝AI 代理）
- 查核日期：**2026-11-18**（所有版本／日期均為當日自 PyPI、npm、GitHub API 與官方文件抓取；文件頁面多無明確頁面日期，以查核日期為準）
- 原則：每項敘述附來源編號（文末對照表）；查不到者標示「查不到」，不以記憶補寫。

## 0. 我們的需求（評估基準）

| 代號 | 需求 |
|---|---|
| R1 | 每個代理是**獨立 session**（不共享對話歷史） |
| R2 | 代理間以**結構化交接文件**傳遞工作 |
| R3 | **迴圈**（駁回 → 退回上一部門）、部門滿 3 人自動加部門主管 → 需**由設定檔動態產生流程圖** |
| R4 | 持久化／中斷後恢復（長時間任務） |
| R5 | 事件串流，UI 即時顯示每個代理狀態（工作中／等待／閒置） |
| R6 | 每間公司一個隔離環境（容器／VM）：檔案讀寫、執行指令、網路搜尋 |
| R7 | 先在 Windows 11 瀏覽器上跑，之後搬到伺服器；避免模型廠商綁定 |

---

## 1. OpenAI Agents SDK

- **語言**：Python（PyPI `openai-agents` 0.25.0，2026-11-18）[1]；TypeScript（npm `@openai/agents` 0.22.0，2026-11-12）[2]。
- **授權**：MIT [1][64]。GitHub 約 30.7k stars，2026-11-18 仍有推送 [64]。
- **成熟度／節奏**：自 2025-03-04（0.0.1）起共 125 個版本；近期約 1–4 週一個 minor（0.22.x 9 月、0.23.1 10-02、0.24.0 10-15、0.25.0 11-18）[1]。版本仍是 `0.Y.Z`，官方明說 **minor 版本可包含破壞性變更**，建議鎖版 [11]。
- **獨立代理／交接**：兩種模式——「Agents as tools」（manager 代理以 `Agent.as_tool()` 呼叫專家）與「Handoffs」（轉交給專家代理）[4]。Handoff 以工具形式呈現給 LLM [3]；**預設新代理「看得到先前完整對話歷史」**，要隔離須自寫 `input_filter`（`HandoffInputData`）[3]。→ 與 R1 預設相反，但可透過 filter 或「每個代理各自 Runner + 各自 Session」達成。
- **迴圈／動態圖**：文件分「LLM 編排」與「程式碼編排」兩路 [4]；沒有宣告式的流程圖／設定檔格式（查不到），迴圈需自己寫程式控制。`handoff` 的 `is_enabled` 可在執行期動態開關 [3]。
- **持久化／恢復**：內建 Sessions（SQLite、Redis、SQLAlchemy、MongoDB、加密 session 等）[5]；`RunState` 可恢復暫停或 `cancel(mode="after_turn")` 的執行 [7]；長流程建議接 Dapr / Temporal / Restate / DBOS 等 durable execution 整合 [7]。
- **事件串流**：`Runner` 串流提供 token 級與 `RunItemStreamEvent`（tool_called、tool_output 等）事件 [6]，足以推導代理狀態。
- **沙箱**：新增「Sandbox Agents」：持久工作區、檔案編輯、執行指令、快照與恢復 [8]。Client 有 `UnixLocalSandboxClient`（macOS/Linux，主機權限，非隔離）、`DockerSandboxClient`，及 E2B、Modal、Daytona、Cloudflare、Vercel、Blaxel、Databricks 等託管 client [9]。文件未提 Windows 原生 client（查不到）→ Win11 上需走 Docker。
- **廠商綁定**：可用 `set_default_openai_client`（OpenAI 相容端點）、`ModelProvider`、每代理指定 `Agent.model`，或第三方 adapter 接非 OpenAI 模型 [10]；但部分功能（如 hosted multi-agent，實驗中、需 Responses WebSocket）僅限 OpenAI [10]。

## 2. LangGraph（LangChain）

- **語言**：Python（`langgraph` 1.2.22，2026-11-14）[13]；JS/TS（`@langchain/langgraph` 1.7.5，2026-11-17）[14]。
- **授權**：MIT [65]。約 45.1k stars [65]。PyPI 標示 Production/Stable [13]。
- **成熟度／節奏**：自 2024-01 起 287 個版本；10–11 月幾乎每週一版（1.2.17→1.2.22）[13]。
- **定位**：「低階編排框架與 runtime，用於長時間、有狀態的代理」，以**共享狀態（shared state）、節點、邊**組成圖；不規定 prompt 或代理架構 [15]。
- **獨立代理／交接**：預設是共享 state 的圖，各代理要「獨立歷史」需自己把每個代理的訊息放在各自的 state key 或子圖（subgraph）中（文件有 subgraph 指南）；交接用 `Command`（同時更新狀態＋路由，`goto`）與 `Send`（map-reduce 動態派工）[18]。
- **迴圈／動態圖**：官方支援序列、平行分支、條件邊與**迴圈** [19]。圖在 Python 中建構，因此可在執行期讀設定檔組圖（屬程式作法；官方的宣告式設定格式：查不到）。
- **持久化／恢復**：Checkpointer（以 thread 為範圍，支援 HITL、time travel、容錯）＋ Store（跨 thread 長期記憶）[16]；有 Postgres checkpointer（`langgraph-checkpoint-postgres` 3.2.1，2026-11-14）[21][16]；`interrupt()` 可無限期暫停，再用 `Command` 恢復 [20]。
- **事件串流**：stream modes：`updates`、`values`、`messages`、`custom`、`checkpoints`、`tasks`、`debug`，另有依投影分開的 event streaming API，支援子圖 [17]。→ R5 最完整之一。
- **沙箱**：LangGraph 本身文件未提供 sandbox（查不到）；需自行整合。
- **廠商綁定**：框架與模型無關（不規定模型）[15]。註：部署／觀測的商用平台（LangSmith）非本次查核範圍。

## 3. CrewAI

- **語言**：僅 Python（`crewai` 1.15.41，2026-11-12；之後每日 dev 版，Python <3.14）[22]。TS 版：查不到。
- **授權**：MIT [28][66]。約 61k stars [66]。
- **成熟度／節奏**：514 個版本（含 dev），發版極頻繁 [22]。
- **獨立代理／交接**：Crew 以 Process 執行：Sequential 或 Hierarchical（需 `manager_llm` / `manager_agent` 委派）[24]；Flows 以 `@start`、`@listen`、`@router` 組事件驅動流程 [23]。
- **迴圈／動態圖**：Flows 宣稱支援條件、迴圈、分支，`@router` 依輸出動態路由 [23]。新專案代理用 JSONC（`agents/<name>.jsonc`、`crew.jsonc`），舊式 YAML 仍支援 [27] → 代理定義可設定化，但**流程**本身仍以 Python 裝飾器撰寫。
- **持久化／恢復**：`@persist` 自動持久化 Flow state，預設 `SQLiteFlowPersistence` [23]。
- **事件串流**：事件匯流排＋`BaseEventListener`，有 Crew kickoff、Agent 執行完成、工具使用等事件 [25]。
- **沙箱**：`allow_code_execution` / `code_execution_mode`（原本 Docker）**已棄用**，`CodeInterpreterTool` 已從 crewai-tools 移除，官方建議改用 E2B 或 Modal [27] → 沙箱需自備。
- **廠商綁定**：部分供應商走原生 SDK，其餘透過 LiteLLM（`crewai[litellm]`）[26]。風險：LiteLLM 曾於 2026-03-24 在 PyPI 1.82.7/1.82.8 發現未授權程式碼（供應鏈事件，見 Google ADK 文件公告）[52]。

## 4. Microsoft Agent Framework（MAF）／AutoGen 現況

- **AutoGen 已封存**：README 標明「Project archived and no longer maintained」，不提供錯誤或安全修正，新用戶應改用 MAF [38]；`autogen-agentchat` 最後版本 0.7.5（2025-09-30）[39]。→ **不列入候選**。
- **MAF 語言**：Python 與 .NET [31]；Go 為 public preview [30]。PyPI `agent-framework` 1.26.0（2026-11-12），標示 Production/Stable、MIT [29][31]。
- **成熟度／節奏**：首版 2025-10-01（beta）；近期約**每週一個 minor**（1.21.0 10-08 → 1.26.0 11-12）[29]。GitHub 約 14.7k stars [31]。
- **組成**：Agents（支援 Microsoft Foundry、Anthropic、Azure OpenAI、OpenAI、Ollama 等）、Harness Agent（規劃、上下文壓縮、檔案存取與記憶）、Workflows、Integrations；並有 agent session 做狀態管理 [30]。
- **獨立代理／交接**：Orchestrations 提供 Sequential、Concurrent、Handoff、GroupChat、Magentic [32][33]；Handoff 為無中心的 mesh 拓樸，可設定自主模式與 turn limit / 終止條件 [34]。
- **迴圈／動態圖**：Functional（`@workflow`，原生 Python 迴圈）與 Graph（`WorkflowBuilder`，邊與條件、fan-out/fan-in）兩種 [32]；**Declarative workflows 以 YAML 定義**流程，C# 與 Python 結構略不同 [35] → 對 R3「由設定定義流程」最貼近的官方方案。
- **持久化／恢復**：Checkpoint 於 superstep 邊界儲存並可恢復；儲存後端有 In-Memory、File、Azure Cosmos DB [33]。
- **事件串流**：WorkflowStarted/Output/Error、ExecutorInvoked/Completed/Failed、AgentResponse、SuperStepCompleted、RequestInfo 等事件，可即時串流 [36] → 直接對應 UI 狀態。
- **沙箱**：beta 套件 `agent-framework-tools` 提供 `LocalShellTool`、`DockerShellTool`（OCI 容器隔離）、`ShellPolicy`（允許／拒絕清單）[37]。
- **廠商綁定**：多供應商 [30]；但部分 checkpoint 後端與部署偏 Azure（Cosmos DB）[33]。

## 5. Google ADK（Agent Development Kit）

- **語言**：Python（`google-adk` 2.14.1，2026-11-12）[40]、TypeScript（`@google/adk` 2.5.0，2026-11-12）[41]、Go、Java、Kotlin [48][42]。
- **授權**：Apache-2.0 [40][67]。約 22.3k stars [67]。
- **成熟度／節奏**：2025-03 首版，100 個版本；ADK 2.0 Python GA 於 2026-05-19，並列出 1.x→2.0 破壞性變更 [42]；近期約每 1–2 週一版 [40]。
- **獨立代理／交接**：Collaborative workflows：協調者 + 子代理，子代理 `mode` 有 `chat`（手動 transfer 回去）、`task`（`finish_task` 自動回傳）、`single_turn`（可平行、自動回傳結果）[50]。Session 代表單一對話串 [47]；多代理是否共用同一 session 歷史的細節：本次未查到明確敘述（查不到）。
- **迴圈／動態圖**：ADK 2.0 新增 Graph-based workflows（節點＋邊）與 Dynamic workflows（程式化迴圈、條件、遞迴）[43][44]；預建 `LoopAgent`（`max_iterations` 或子代理 escalate 終止）[45]；**Agent Config 以 YAML 定義代理**（Java 為實驗性，有已知限制）[46]。
- **持久化／恢復**：`DatabaseSessionService`（PostgreSQL / MySQL / SQLite）、`VertexAiSessionService`（Google Cloud）、InMemory [47]；「Resume stopped agents」（Python v1.16.0+）[49]。
- **事件串流**：一切以 Event 表示（含 `author`、`invocation_id`、`actions` 等），Python/TS/Go/Java/Kotlin 均支援 [48]。
- **沙箱**：`EnvironmentToolset`（Python v1.29.0+）供檔案操作與 shell，目前只提供 `LocalEnvironment` 實作，遠端環境需自行實作 [51]；另有 GKE Code Executor 等 Google Cloud 選項（文件索引）。
- **廠商綁定**：支援 Claude、OpenAI、Ollama、vLLM、LiteLLM 等 [52]；但最佳化與託管（Agent Platform / Agent Runtime）偏 Google Cloud [47]。

## 6. 其他值得注意

| 名稱 | 重點 | 版本／授權 |
|---|---|---|
| Claude Agent SDK | 把 Claude Code 的工具、agent loop、上下文管理當函式庫用；內建 sessions、hooks、subagents、MCP、權限 [53]；session 自動寫入磁碟，可 continue / resume / fork [54]。**使用受 Anthropic 商業條款規範**（非 OSI 授權）[53]；模型綁 Claude | PyPI 0.2.184（2026-11-18）[55]；GitHub 標 MIT [70] |
| Mastra（TS） | workflow 分支、快照、suspend/resume、排程；代理可在隔離 sandbox（檔案系統、shell、程式執行）中執行；`.network()` 多代理 [56] | `@mastra/core` 1.84.0（2026-11-17）Apache-2.0 [57]；repo 授權標示 NOASSERTION [68] |
| Pydantic AI（Python） | 型別安全代理框架 | 2.70.0（2026-11-17）MIT [58][69] |
| Vercel AI SDK（TS） | 多供應商模型抽象層，適合做「自建」的模型 adapter | `ai` 7.0.176（2026-11-17）Apache-2.0 [59] |

---

## 7. 選項「自建」：直接呼叫模型 API + tool calling + 自有工具

**基礎**：工具呼叫是「應用程式與模型間的契約」——模型只發出結構化請求，由我們的程式（或 Anthropic 伺服器）執行，再把結果送回對話 [60]；Anthropic 另有伺服器端工具 `web_search`、`web_fetch`、`code_execution` [60]；OpenAI 以 JSON schema function tools 與 custom tools 提供同等機制 [61]。官方 SDK 更新頻繁（`anthropic` 2.10.0 於 2026-11-17、`openai` 3.55.0 於 2026-11-18）[62][63]。

**需要自己寫的元件**

| # | 元件 | 說明 / 對應需求 |
|---|---|---|
| 1 | Model adapter | 統一 Anthropic / OpenAI / Gemini / 本地模型的訊息、tool call、串流格式（可用 Vercel AI SDK 或 LiteLLM 取代，但需留意供應鏈風險 [52]）— R7 |
| 2 | Agent loop | 呼叫模型 → 解析 tool call → 執行 → 回填 → 直到完成；含最大輪數、逾時、重試、取消 — R1 |
| 3 | Session store | 每代理一條獨立對話（DB 表：agent_id, session_id, messages）＋上下文壓縮／摘要 — R1, R4 |
| 4 | 交接文件 schema | JSON Schema 定義 handoff 文件（目標、產出、驗收條件、駁回理由），以 structured output 產生並驗證 — R2 |
| 5 | 流程引擎 | 讀 YAML/JSON 設定：部門、角色、邊（含駁回邊）、規則（如 ≥3 人自動加主管）→ 狀態機；持久化每步狀態以便恢復 — R3, R4 |
| 6 | 事件匯流排 | agent.started / tool.called / waiting / idle / handoff.sent 等事件 → WebSocket/SSE 推給前端 — R5 |
| 7 | 工具：檔案 | read / write / edit / list / search（限定在公司工作區路徑內）— R6 |
| 8 | 工具：指令執行 | 在公司容器內 `exec`（逾時、輸出截斷、允許清單）— R6 |
| 9 | 工具：網路 | web_search（用模型廠商伺服器工具或第三方搜尋 API）＋ web_fetch — R6 |
| 10 | 沙箱管理 | 每公司一個 Docker 容器／VM 的建立、掛載、快照、銷毀、資源限制 — R6, R7 |
| 11 | 權限／審批 | 危險操作人工核可、秘密管理 |
| 12 | 觀測 | token 用量、成本、trace、錯誤（可接 OpenTelemetry） |
| 13 | （選配）MCP client | 接外部工具生態 |

**成本**：元件 2、3、6、7 都不難；真正的工作量在 5（設定驅動流程＋恢復）與 10（沙箱）。框架在這兩處也只提供部分（見下表）。

---

## 8. 比較表

| 項目 | OpenAI Agents SDK | LangGraph | CrewAI | MS Agent Framework | Google ADK | 自建 |
|---|---|---|---|---|---|---|
| 語言 | Py / TS [1][2] | Py / TS [13][14] | Py [22] | Py / .NET（Go 預覽）[30][31] | Py/TS/Go/Java/Kotlin [48] | 任選 |
| 授權 | MIT | MIT | MIT | MIT | Apache-2.0 | — |
| 最新版（查核日） | 0.25.0 / 11-18 | 1.2.22 / 11-14 | 1.15.41 / 11-12 | 1.26.0 / 11-12 | 2.14.1 / 11-12 | — |
| API 穩定度 | 0.x，minor 可破壞 [11] | 1.x Stable [13] | 1.x | 1.x Stable [29] | 2.x（2.0 GA 2026-05）[42] | 自控 |
| 獨立 session（R1） | 預設 handoff 共享歷史，需 filter [3] | 共享 state，需自行切分 [15] | 查不到明確隔離設定 | 有 agent session [30] | 子代理模式 [50]；隔離細節查不到 | 天生獨立 |
| 設定檔定義流程（R3） | 無（查不到） | 程式組圖 [19] | 代理 JSONC/YAML，流程程式 [27][23] | **YAML declarative workflows** [35] | **YAML Agent Config** [46] + graph [43] | 自訂 schema |
| 迴圈 | 程式控制 [4] | 原生 [19] | Flow 迴圈 [23] | Graph/Functional [32] | LoopAgent / dynamic [45][44] | 自寫 |
| 持久化／恢復 | Sessions + RunState + Temporal 等 [5][7] | Checkpointer（Postgres）[16][21] | `@persist` SQLite [23] | Checkpoint：檔案/Cosmos [33] | DB session + resume [47][49] | 自寫 |
| 事件串流（R5） | 有 [6] | 最完整 [17] | Event bus [25] | 細緻 executor 事件 [36] | Event 物件 [48] | 自訂 |
| 沙箱（R6） | **Sandbox Agents + Docker/託管** [8][9] | 無內建（查不到） | 已棄用，需外接 [27] | DockerShellTool（beta）[37] | LocalEnvironment 為主 [51] | 自寫（Docker） |
| 廠商中立（R7） | 可接他牌，部分功能限 OpenAI [10] | 中立 [15] | LiteLLM [26] | 多牌，偏 Azure | 多牌，偏 GCP | 完全中立 |

---

## 9. 建議

**建議：「自建編排核心 ＋ 選用輕量元件」（混合式）**，不讓任何單一框架當系統骨幹。

1. **流程引擎、交接文件、事件、session 自建**（第 7 節元件 3–6）。理由：R1（獨立 session）與 R3（設定驅動、可動態增加主管、駁回迴圈）是本產品的核心差異；主流框架預設是「共享歷史／共享 state」[3][15]，要繞開反而增加耦合。流程定義用我們自己的 YAML/JSON schema，持久化到 SQLite（本機）→ PostgreSQL（伺服器）。
2. **單一代理的 agent loop**：自寫薄層（約數百行）＋ 模型 adapter；若想省工，可在單代理內部使用 OpenAI Agents SDK 的 `Runner`（每代理各自 Session、不用 handoff）[5]，或 Pydantic AI [58]，但只作為「可替換的執行器」。
3. **沙箱**：每公司一個 Docker 容器（Win11 用 Docker Desktop），由我們的沙箱管理器負責；指令執行與檔案工具一律透過容器 `exec`。可參考 OpenAI `DockerSandboxClient` 與 MAF `DockerShellTool` 的設計 [9][37]；搬上伺服器時可換 E2B / Modal / Daytona 等託管沙箱 [9]。
4. **備案**：若團隊偏好現成 runtime，第二選擇是 **LangGraph**（MIT、Py/TS、checkpoint+interrupt+最完整串流、模型中立）[15][16][17]，執行期由設定檔組圖；若團隊是 .NET 或要官方 YAML 流程，可評估 **MAF declarative workflows** [35]。

**不建議**：AutoGen（已封存）[38]；CrewAI 當骨幹（沙箱已棄用、只有 Python、流程仍寫在程式中）[27][22]；Claude Agent SDK 當骨幹（模型綁 Claude、受商業條款）[53]，但可作為「開發部」代理的一種執行器選項。

**風險**

| 風險 | 說明 | 緩解 |
|---|---|---|
| 自建工作量 | 流程引擎＋恢復＋沙箱是主要成本 | 先做最小狀態機（部門節點＋通過/駁回邊），事件先做 5 種狀態 |
| 重造輪子品質 | 錯誤處理、重試、上下文壓縮易低估 | 參考 LangGraph checkpoint、OpenAI RunState 設計 [16][7] |
| 框架 API 變動快 | OpenAI Agents SDK 0.x minor 會破壞 [11]；ADK 1→2 有破壞性變更 [42]；各框架每週發版 [13][29] | 若採用，僅包在 adapter 後並鎖版 |
| 供應鏈 | LiteLLM 2026-03 遭植入惡意版本 [52] | 鎖版本＋雜湊、少依賴、SBOM |
| Windows 本機沙箱 | OpenAI 本機 client 只支援 macOS/Linux 且非隔離 [9]；Docker Desktop 依賴 WSL2 | 一開始就以 Docker 為唯一執行面，不在主機直接跑指令 |
| 成本失控 | 迴圈（駁回）可能無限循環 | 每條邊設最大退回次數、每公司 token 預算 |

---

## Sources（查核日 2026-11-18）

[1] https://pypi.org/pypi/openai-agents/json
[2] https://registry.npmjs.org/@openai/agents
[3] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/handoffs.md
[4] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/multi_agent.md
[5] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/sessions/index.md
[6] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/streaming.md
[7] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/running_agents.md
[8] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/sandbox_agents.md
[9] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/sandbox/clients.md
[10] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/models/index.md
[11] https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/release.md
[13] https://pypi.org/pypi/langgraph/json
[14] https://registry.npmjs.org/@langchain/langgraph
[15] https://raw.githubusercontent.com/langchain-ai/docs/main/src/oss/langgraph/overview.mdx
[16] https://raw.githubusercontent.com/langchain-ai/docs/main/src/oss/langgraph/persistence.mdx
[17] https://raw.githubusercontent.com/langchain-ai/docs/main/src/oss/langgraph/streaming.mdx
[18] https://raw.githubusercontent.com/langchain-ai/docs/main/src/oss/langgraph/graph-api-send-command.mdx
[19] https://raw.githubusercontent.com/langchain-ai/docs/main/src/oss/langgraph/graph-api-control-flow.mdx
[20] https://raw.githubusercontent.com/langchain-ai/docs/main/src/oss/langgraph/interrupts.mdx
[21] https://pypi.org/pypi/langgraph-checkpoint-postgres/json
[22] https://pypi.org/pypi/crewai/json
[23] https://docs.crewai.com/en/concepts/flows.md
[24] https://docs.crewai.com/en/concepts/processes.md
[25] https://docs.crewai.com/en/concepts/event-listener.md
[26] https://docs.crewai.com/en/concepts/llms.md
[27] https://docs.crewai.com/en/concepts/agents.md
[28] https://raw.githubusercontent.com/crewAIInc/crewAI/main/LICENSE
[29] https://pypi.org/pypi/agent-framework/json
[30] https://learn.microsoft.com/en-us/agent-framework/overview/
[31] https://github.com/microsoft/agent-framework
[32] https://learn.microsoft.com/en-us/agent-framework/concepts/workflows/ （另見 https://learn.microsoft.com/en-us/agent-framework/workflows/ ）
[33] https://learn.microsoft.com/en-us/agent-framework/workflows/checkpoints
[34] https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/handoff
[35] https://learn.microsoft.com/en-us/agent-framework/workflows/declarative
[36] https://learn.microsoft.com/en-us/agent-framework/concepts/workflows/events
[37] https://learn.microsoft.com/en-us/agent-framework/integrations/by-component/tools/shell-tools
[38] https://github.com/microsoft/autogen
[39] https://pypi.org/pypi/autogen-agentchat/json
[40] https://pypi.org/pypi/google-adk/json
[41] https://registry.npmjs.org/@google/adk
[42] https://adk.dev/2.0/index.md
[43] https://adk.dev/graphs/index.md
[44] https://adk.dev/graphs/dynamic/index.md
[45] https://raw.githubusercontent.com/google/adk-docs/main/docs/agents/workflow-agents/loop-agents.md
[46] https://raw.githubusercontent.com/google/adk-docs/main/docs/agents/config.md
[47] https://adk.dev/sessions/session/index.md
[48] https://raw.githubusercontent.com/google/adk-docs/main/docs/events/index.md
[49] https://raw.githubusercontent.com/google/adk-docs/main/docs/runtime/resume.md
[50] https://adk.dev/workflows/collaboration/index.md
[51] https://adk.dev/integrations/environment-toolset/index.md
[52] https://adk.dev/agents/models/litellm/index.md
[53] https://code.claude.com/docs/en/agent-sdk/overview.md
[54] https://code.claude.com/docs/en/agent-sdk/sessions.md
[55] https://pypi.org/pypi/claude-agent-sdk/json
[56] https://mastra.ai/llms.txt
[57] https://registry.npmjs.org/@mastra/core
[58] https://pypi.org/pypi/pydantic-ai/json
[59] https://registry.npmjs.org/ai
[60] https://platform.claude.com/docs/en/agents-and-tools/tool-use/how-tool-use-works
[61] https://developers.openai.com/api/docs/guides/function-calling
[62] https://pypi.org/pypi/anthropic/json
[63] https://pypi.org/pypi/openai/json
[64] https://api.github.com/repos/openai/openai-agents-python
[65] https://api.github.com/repos/langchain-ai/langgraph
[66] https://api.github.com/repos/crewAIInc/crewAI
[67] https://api.github.com/repos/google/adk-python
[68] https://api.github.com/repos/mastra-ai/mastra
[69] https://api.github.com/repos/pydantic/pydantic-ai
[70] https://api.github.com/repos/anthropics/claude-agent-sdk-python
