# agent 執行層說明（第一版開發項目 2，看板 #63）

- 日期：2026-11-18
- 分支：`feat/agent-runtime`（從 `main` 開，已推上 GitHub；尚未開 PR、尚未合併）
- 依據：`00_需求與流程圖.md`（「同時執行與額度」「#63 前查證」「容器內登入：先不登入」）、`02_第一版開發時程.md` 第 2 項、`research/pixel-agents_參考.md`
- **重要前提：使用者決定「先不登入繼續做」**。這一版沒有登入 Claude、沒有對 Anthropic 發過任何請求；所有驗證都用**假 agent（fake 模式）**。Claude Agent SDK 的程式有寫、通過型別檢查與建置，但**未實測（等登入方式決定）**

## 架構

```
瀏覽器（Vue）──REST／SSE──▶ 平台後端（主機上，Fastify）
                              │ AgentRunManager：排隊、名額、額度、狀態、存檔、事件匯流排
                              │ 每件工作一次：docker exec -i <公司容器> node /opt/agent-runner/dist/main.js --run-id <id>
                              ▼
                     公司容器（每家公司一個）
                       agent-runner：stdin 收工作 → 開「全新對話」做事 → stdout 每行一個事件（NDJSON）
                         ├ fake 模式：照劇本產生事件，不連網
                         └ claude 模式：Claude Agent SDK query()（未實測）
```

- **每件工作都是新的對話**：runner 每次都是新程序；不傳 `resume`／`continue`，SDK 設 `persistSession: false`（不寫對話紀錄、無法接續），`settingSources: []`（不讀容器裡的設定檔）。被暫停的工作恢復時也是從頭開新對話（`attempt` 加一），不接續
- **工作內容走 stdin**，不放在指令參數（避免出現在程序清單）；stdin 之後可送 `{"type":"cancel"}` 取消；**stdin 關閉也當成取消**（平台當掉時 runner 不會留著繼續花額度）
- stdout 只有事件；給人看的紀錄寫 stderr
- 取消：先送 cancel 讓 runner 優雅結束；`PAO_CANCEL_GRACE_MS`（預設 10 秒）內沒結束，就在容器裡 `pkill -KILL -f -- "--run-id <id>"` 並砍掉主機端的 docker exec
- 沒開 Docker 時（`PAO_DOCKER_ENABLED=false` 或 `PAO_AGENT_LAUNCHER=local`）runner 直接在主機跑，**只允許 fake**（主機沒有隔離）

## 新增的程式

```
shared/src/schemas/agentEvent.ts     統一事件格式（zod）、NDJSON 解析、runner 工作內容格式、假 agent 劇本
shared/src/schemas/agentRuntime.ts   agent 狀態、工作（run）、額度、平台事件（SSE）、API 格式
agent-runner/                        新的 workspace，建進公司映像檔
  src/index.ts, main.ts              stdin／stdout 協定
  src/fake.ts                        假 agent
  src/claude.ts                      Claude Agent SDK 模式（未實測）：SDK 訊息與 hooks → 事件
server/src/agents/
  agentRunManager.ts                 排隊、名額、啟動、事件→狀態、額度暫停、公司暫停、存檔
  scheduler.ts                       排隊規則與 agent 狀態計算（純函式）
  runnerLauncher.ts                  docker exec 參數、環境變數（機密處理）、本機 launcher
  quota.ts                           QuotaProvider 介面、假額度
  runtimeStore.ts                    存檔（state.json、每件工作的事件與紀錄）
  eventBus.ts, routes.ts             事件匯流排、API 與 SSE
  companyDirectory.ts                從公司狀態檔與各公司 departments.json 讀資料
web/src/views/AgentsView.vue         agent 狀態除錯頁（/agents）
docker/company-base/Dockerfile       安裝 Claude Code 2.1.327、agent-runner（SDK 0.3.327）、procps
```

## 統一事件（runner → 平台，每行一個 JSON）

共同欄位：`v`（格式版本 1）、`seq`（這次工作的流水號，從 1 起）、`ts`（ISO 時間）、`type`。多出的欄位、錯的型別都會被擋。

| type | 欄位 | 意思（畫面用途） |
| --- | --- | --- |
| `session.started` | `mode`（fake／claude）、`sessionId`、`model` | 開了新對話 |
| `tool.started` | `toolUseId`、`tool`、`kind`、`detail` | 開始用工具。`kind`：`reading`（讀檔、搜尋、上網查）／`typing`（寫檔、改檔）／`running`（跑指令與其他），決定角色動作 |
| `tool.finished` | `toolUseId`、`tool`、`ok`、`durationMs` | 工具用完 |
| `assistant.text` | `text`（截斷 2000 字） | agent 說的話 |
| `waiting.user` | `question` | 需要使用者回答；這次對話接著結束，**名額馬上釋放** |
| `notice` | `message` | 不改變狀態的通知（SDK 的 Notification hook） |
| `turn.finished` | `turn` | 一輪結束 |
| `usage` | `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheCreationTokens`、`costUsd` | 用量（假 agent 的 costUsd 固定 0） |
| `rate_limit` | `status`、`window`、`utilization`、`resetsAt` | SDK 回報的訂閱額度狀況；claude 模式的這個事件餵給真的額度來源 `claude-events`（見「真的額度」） |
| `error` | `message`、`fatal` | 錯誤；`fatal=true` 表示這次工作因此失敗 |
| `session.finished` | `outcome`（ok／failed／cancelled）、`summary`、`durationMs` | 這次工作結束 |

平台讀 stdout 時：一行被拆成多段、多行黏在一起都能處理；**格式錯的行（不是 JSON、欄位不對、太長）不會讓平台出錯**，寫進該工作的 `.log`，合法事件照收。

### Claude SDK 模式的對照（未實測）

| SDK | 事件 |
| --- | --- |
| `system`／`init` 訊息 | `session.started`（session id、模型） |
| `assistant` 訊息的文字區塊 | `assistant.text` |
| PreToolUse hook | `tool.started`（工具種類用工具名稱判斷） |
| PostToolUse／PostToolUseFailure hook | `tool.finished`（ok=true／false） |
| Notification hook | `notice` |
| `result` 訊息 | `usage`＋`turn.finished`；`is_error` 或非 success → `failed` |
| `rate_limit_event` 訊息 | `rate_limit` |
| AskUserQuestion 工具（PreToolUse 攔下、拒絕並中止） | `waiting.user` |
| 最後一段話含 `NEEDS_USER_INPUT: 問題`（系統提示要求這樣寫） | `waiting.user` |

~~權限用 `bypassPermissions`（公司容器本身就是隔離環境，只在容器裡跑）。~~ **#65 改了**：每個部門照自己的工具權限設定（SDK `tools`／`allowedTools`／`disallowedTools`，`permissionMode: dontAsk`）＋ PreToolUse hook 限制路徑與指令，見 `06_部門說明.md`。

## agent 狀態（平台算的，畫面用）

| 狀態 | 意思 | 佔名額 |
| --- | --- | --- |
| `idle` | 閒置（閒晃、玩貓） | 否 |
| `queued` | 名額滿了在排隊，`queuePosition` = 第幾位 | 否 |
| `running` | 正在做事，`activity` = 正在用的工具 | **是（唯一佔名額的）** |
| `waiting_user` | 等使用者回答，`question` = 問題 | 否 |
| `waiting_handoff` | 等別的部門交付，`waitingFor` = 部門 id。**平台層狀態，不是從 SDK 來的**；流程引擎（#64）會設定，現在先有開發用 API | 否 |
| `paused` | 被暫停，`pausedReason` = `quota`（額度）或 `company`（公司暫停） | 否 |

每家公司 × 部門 × agent 一個狀態（依各公司自己的 `departments.json`）。同一個 agent 一次只能有一件進行中的工作（排隊／執行／暫停），重複派給它回 `409 AGENT_BUSY`；`waiting_user`／`waiting_handoff` 時可以派新工作（例如使用者回答後重派），派了就清掉。

工作（run）的狀態：`queued` → `running` → `succeeded`／`failed`／`cancelled`／`waiting_user`；執行中被暫停 → `paused`，恢復後回到 `queued`。

## 排隊規則

1. 全平台最多 `PAO_MAX_CONCURRENT_AGENTS`（預設 3，來自 `PLATFORM_RULES`）個 `running`
2. 先來先跑；**優先公司（`priority: true`）的工作插到最前面**；優先公司之間也是先來先跑
3. 插隊**不打斷正在跑的**，只搶下一個空出來的名額
4. 只有 `running` 佔名額；`waiting_user` 一收到就釋放名額（runner 隨後自己結束），`waiting_handoff`、`idle` 不佔
5. **暫停中的公司的排隊工作不會開始**（畫面顯示 `paused`／`company`，不算排隊位置），後面其他公司的照常開始
6. 暫停公司時，正在跑的先被優雅取消（`paused`／`company`），恢復公司後重新排隊；封存公司時全部取消
7. 優先公司一直有工作時，其他公司會一直等（第一版不做防餓死，與需求文件一致）

## 額度

- `QuotaProvider` 介面：`get()` 回傳 5 小時與每週兩個額度的「剩下幾 %」。兩種：`FakeQuotaProvider`（開發用，`PUT /api/dev/quota` 設定）與 `ClaudeEventsQuotaProvider`（真的額度，見下面「真的額度」）
- 每 `PAO_QUOTA_POLL_MS`（預設 10 秒）查一次，**每次要開始新工作前也先查**
- **任一額度剩 ≤ `PAO_QUOTA_PAUSE_PERCENT`（預設 20%），或任何額度 SDK 回報 `rejected`（已達上限）**：不再開始任何工作；正在跑的優雅取消並標成 `paused`／`quota`；記下原因、哪個額度、當時數字、被中斷的工作；發 `quota.paused` 事件（之後 Telegram 通知 #69 聽這個）
- **只有使用者按「恢復」（`POST /api/quota/resume`）才繼續**；額度還在暫停線以下時恢復會被拒絕（`409 QUOTA_STILL_LOW`）。額度自己回升也不會自動恢復（例外：夜間自動模式，見下一點）
- **夜間自動模式**（`docs/12_夜間自動模式說明.md`，預設每天 23:00～09:00 台灣時間）：晚上 **5 小時額度沒有暫停線**，只有 `rejected` 或剩 0% 才暫停；**每週額度照樣 20%**。晚上因 5 小時額度用完而暫停時，在重置時間＋60 秒**自動恢復**（重置時間在 09:00 之後就不自動恢復；每週或其他額度造成的暫停不自動恢復）。晚上手動恢復時 5 小時只要沒用完就可以（每週照樣要 > 20%，否則 409）。09:00 換回白天規則時，晚上開始、還在跑的工作先跑完（不開始新工作），之後 5 小時剩 ≤ 20% 才暫停。`GET /api/quota` 的 `nightRules` 表示現在用哪一套
- 恢復後，被中斷的工作回到排隊（原本排得早，所以排在前面），從頭開新對話

### 重大失敗（`12_夜間自動模式說明.md`「重大失敗通知」）

- `AgentRunManager` 的 `failures` 選項：工作失敗時回報原因（`launch` = runner 啟動不了、`crash` = runner 沒回報結果就結束、`reported` = runner 回報失敗）、工作成功、`state.json` 存檔失敗（以前存檔失敗只寫警告）
- `CriticalAlertMonitor`（`server/src/nightMode/criticalAlerts.ts`）判斷：容器掛了／連不到（啟動失敗或錯誤看得出是 Docker 的問題）、同一家公司 30 分鐘內連續失敗 3 次（3 次都是 crash = runner 一直當掉）、存不了檔；前三種**暫停那家公司**（跟按「暫停」一樣）

### 怎麼讀真的額度（查證；第 3 點已實作，見「真的額度」）

都是 2026-11-18 查的官方文件與套件：

1. **Claude Code status line 的 JSON**（https://code.claude.com/docs/en/statusline ，2026-11-18 讀）：status line 指令從 stdin 收到 `rate_limits.five_hour.used_percentage`、`rate_limits.seven_day.used_percentage`（0～100，已用）與 `resets_at`（Unix 秒）。文件寫明：只有 claude.ai Pro／Max／Ultra 訂閱（或有花費上限的 Claude apps gateway）才有、要在該 session **第一次 API 回應之後**才出現、每個視窗可能各自缺少、過了 `resets_at` 就拿掉。剩下 % = 100 − used_percentage。限制：status line 是互動介面的功能，SDK 的無頭（headless）對話會不會執行 status line 指令**沒有查到官方說法，要實測**
2. **Pixel Agents 的做法**（`pixel-agents-hq/pixel-agents`，`server/src/providers/hook/claude/claudeUsageBridge.ts`、`hooks/claude-statusline.ts`，最後修改 2026-11-09，2026-11-18 讀）：在使用者的 `~/.claude/settings.json` 把 status line 包一層，保留使用者原本的 status line，同時只把 `rate_limits`（與 context 比例）POST 給本機伺服器。也是依據上面那份官方文件。我們的容器裡沒有互動的 Claude Code，照搬前要先確認第 1 點
3. **SDK 串流裡的 `rate_limit_event`**（`@anthropic-ai/claude-agent-sdk` 0.3.327 的 `sdk.d.ts` 型別，與 https://code.claude.com/docs/en/agent-sdk/typescript ，2026-11-18 讀）：`rate_limit_info` 有 `status`（allowed／allowed_warning／rejected）、`rateLimitType`（five_hour、seven_day…）、`utilization`、`resetsAt`。只在對話進行中、碰到限制或警告時才有，適合「跑到一半發現快沒了」；runner 已經把它轉成 `rate_limit` 事件記錄下來，平台還沒拿來判斷
4. **SDK 的 `/usage` 報告**（同上 TypeScript 文件，`SDKUsageReport`，SDK 0.3.273 起，**標示為實驗性、格式可能改**）：送 `/usage` 指令，回來的 `rate_limits.limits` 每列有 `kind`、`percent`、`resets_at`。可以主動查，但要開一個 session、需要 OAuth token 有 `user:profile` 範圍，否則是 null

~~建議（等登入後實測再決定）：先試第 4 點做「開工前查一次」，第 3 點做「執行中警告」~~ **2026-11-19 決定**：實測確認第 3 點每件工作都會收到，已做成 `claude-events`；第 4 點不做（理由見「真的額度」的「為什麼不做開工前查詢」）；第 1、2 點要互動介面才有，容器裡不一定可用。

### 真的額度（`claude-events`，分支 `feat/real-quota`，2026-11-19）

來源：claude 模式的工作在對話中收到的 SDK `rate_limit_event`（runner 轉成 `rate_limit` 事件）。2026-11-19 第一次實測時**每件工作都有**：`status=allowed_warning`、`window=seven_day`、`utilization=0.88`、`resetsAt=1795082400`。

SDK 0.3.327 的型別（`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` 的 `SDKRateLimitInfo`）：

| 欄位 | 值 | 平台怎麼用 |
| --- | --- | --- |
| `status` | `allowed`／`allowed_warning`／`rejected` | `rejected` = 已達上限（硬上限），**不管 % 馬上暫停** |
| `rateLimitType` | `five_hour`、`seven_day`、`seven_day_opus`、`seven_day_sonnet`、`seven_day_overage_included`、`overage`（可能沒有） | `five_hour` → 5 小時額度、`seven_day` → 每週額度；其他列在「其他額度」；沒有 → `unspecified` |
| `utilization` | 0～1，已用比例（可能沒有） | 剩下 % = (1 − utilization) × 100，四捨五入到 0.1 |
| `resetsAt` | Unix 秒（可能沒有） | 過了這個時間，這個額度變成「不知道」 |
| `overageStatus`、`overageResetsAt`、`isUsingOverage`、`surpassedThreshold`、`errorCode` 等 | 額外用量相關 | 目前不用（runner 也沒轉） |

規則：

- **每個額度記最後一次的狀態**（狀態、使用比例、重置時間、更新時間），存到 `<資料目錄>/agent-runtime/quota-claude.json`（先寫暫存檔再改名；壞檔改名備份後從「還沒有資料」開始），平台重開還在
- 事件沒帶 `utilization`：同一個重置週期（`resetsAt` 沒變或沒給）沿用上次的比例；換了週期就是不知道
- **過了 `resetsAt`**：那個額度拿掉（畫面「不知道」），不會一直拿舊資料暫停；**沒有 `resetsAt` 的資料 5 小時後**也拿掉
- **暫停**：5 小時或每週剩 ≤ 20%，或任何額度 `status=rejected` → 跟假額度一樣全部暫停、發 `quota.paused`（Telegram 照舊通知）。暫停紀錄多了 `hardLimit`（已達上限的額度 id）。其他額度（Opus／Sonnet…）的 % 只顯示、不拿來暫停
- **恢復**：仍然只能手動；任一額度還 ≤ 20% 或還是 `rejected` → `409 QUOTA_STILL_LOW`（「額度已達上限（…），重置前不能恢復」）。過了重置時間資料變成不知道後才能恢復（額度回升也不會自動恢復）
- **還沒有任何資料**（第一次跑 claude 之前）：照常開工、不暫停；畫面顯示「還沒有額度資料（跑過一次才會知道）」，來源標「未知」
- **只有 claude 模式的事件算數**：fake 模式的工作送 `rate_limit` 事件不會改真的額度
- 收到事件就馬上檢查（不用等輪詢）；同一件工作裡收到 12% 的事件，這件工作本身也會被暫停
- 限制：數字是「上一次 claude 工作回報的」，不是即時查詢；平台外（例如使用者自己的 Claude Code）用掉的額度要等下一次 claude 工作回報才會反映。~~暫停後才收到的 `rejected` 不會改寫暫停原因~~（已改，見下一點）
- **暫停中才收到 `rejected`**（分支 `fix/live-company-quota-audit`）：例如先因每週剩 12% 暫停（「額度不足」），之後 SDK 回報 `rejected` → 暫停紀錄改成「額度已達上限（…），全部暫停，每週額度 11/19 18:00（台灣時間）重置，等使用者恢復」：`hardLimit`、`windows` 合併、`snapshot` 換新、多了 `updatedAt`；**原本的原因放進 `history`**（`{ at, reason, windows, hardLimit }`，舊的在前）；`at`（開始暫停的時間）與 `interruptedRunIds` 不變；再發一次 `quota.paused`（畫面橫幅與 Telegram 換成「已達上限」）。同樣的 `rejected` 再來不會再改、不會再發。存在 `state.json`，重開還在
- **用詞**：暫停原因有已達上限的額度（`hardLimit` 不是空的）時，暫停原因、大樓總覽橫幅（標題「額度已達上限，已全部暫停」＋「重置時間：每週額度 11/19 18:00（台灣時間）」）、Telegram（「⏸ 額度已達上限，所有 agent 已暫停」＋重置時間；原因更新時是「⏸ 額度已達上限（暫停原因更新），所有 agent 仍暫停中」＋原本的原因）都寫「已達上限」；只有因 % 暫停才寫「額度不足」。重置時間從暫停時的額度快照取（`quotaPauseResets`／`quotaResetsText`，shared），不知道就不寫

設定 `PAO_QUOTA_PROVIDER`：`auto`（**預設**）＝ `PAO_AGENT_MODE=claude` 用 `claude-events`、其他用 `fake`；也可以明確設 `claude-events` 或 `fake`。啟動紀錄寫 `quotaProvider: "claude-events（設定 auto）"`。

開發用：`POST /api/dev/quota/rate-limit`，body 跟 runner 的 `rate_limit` 事件一樣 `{ status, window?, utilization?(0～1), resetsAt?(Unix 秒) }`，只有額度來源是 `claude-events` 時有（`fake` 時 404；反過來 `claude-events` 時 `PUT /api/dev/quota` 也是 404）。`/agents` 頁在 `claude-events` 時有「送合成 rate_limit 事件」表單。**不會呼叫 Claude**。

#### 為什麼不做「開工前查詢」（`/usage`）

查了 2026-11-19 的官方文件與 SDK 型別：

- SDK 有 `Query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors })`（`sdk.d.ts`），回傳 `/usage` 的資料（含 5 小時、7 天、各模型的使用比例）。從說明看是讀 claude.ai 的 usage 端點、不呼叫模型，但：①名稱與說明都寫明**實驗性、隨時會改或拿掉、不要依賴** ②要先開一個 Claude Code 程序（session）才能呼叫
- https://code.claude.com/docs/en/agent-sdk/typescript （2026-11-19 讀，`usage_report` 段落）：`/usage` 的結構化資料只有在 claude.ai 登入、**憑證有 `user:profile` 範圍**時才有；**「`claude setup-token` 產生、放在 `CLAUDE_CODE_OAUTH_TOKEN` 的 token 預設不符合，因為只有 `user:inference` 範圍」**。我們用的正是 `oauth-token-env`（setup-token），所以拿到的會是 null
- https://code.claude.com/docs/en/costs （2026-11-19 讀）：`/usage` 對訂閱帳號顯示方案用量條，但沒有不開 session 就能查的公開 API
- https://code.claude.com/docs/en/statusline （2026-11-19 讀）：`rate_limits.five_hour／seven_day.used_percentage` 只給互動的 status line 指令，SDK 無頭對話用不到
- 結論：目前沒有「確定不花模型額度、又在我們的登入方式下拿得到資料」的查詢方式，而且這個任務不能實際呼叫 Claude 驗證，所以**不實作**；之後若改用有 `user:profile` 的登入方式或 API 穩定了再評估

## 登入方式（`PAO_CLAUDE_AUTH`）

| 值 | 做法 | 狀態 |
| --- | --- | --- |
| `none`（**預設**） | 不登入；`claude` 模式一律拒絕（`409 CLAUDE_NOT_LOGGED_IN`）；容器不掛任何憑證 | 已驗證 |
| `oauth-token-env` | 平台的 `.env` 設 `CLAUDE_CODE_OAUTH_TOKEN`（`claude setup-token` 產生的一年期 token）；**只有 claude 模式**才在 `docker exec` 加 `--env CLAUDE_CODE_OAUTH_TOKEN`（只有名稱，值由 docker CLI 從自己的環境變數讀）。值不會出現在參數、紀錄、stdin | 參數與環境變數處理有單元測試；**未實測登入** |
| `credentials-file-ro` | 主機單一憑證檔唯讀掛到容器 `~/.claude/.credentials.json`（#62 骨架原本的做法；權杖過期要寫回檔案，唯讀可能失效） | 掛載規則沿用 #62；**未實測登入** |

其他規則：

- 子程序（docker CLI、本機 runner）的環境變數一律拿掉 `CLAUDE_CODE_OAUTH_TOKEN`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`，只有「oauth-token-env＋claude 模式」留 `CLAUDE_CODE_OAUTH_TOKEN`
- 執行前檢查參數裡沒有機密值、沒有 `--env NAME=VALUE` 形式，有就拒絕執行
- 平台啟動紀錄只記「登入方式」，不記任何權杖
- 容器裡的 runner 在 claude 模式下若找不到任何登入方式（只檢查有沒有，不讀內容），直接回報失敗，不連網
- **改變（相對於 #62）**：預設 `none` 後，開公司時**不再**掛憑證檔；要掛要設 `PAO_CLAUDE_AUTH=credentials-file-ro`

## API（只聽本機）

| 方法與路徑 | 說明 |
| --- | --- |
| `GET /api/agents?companyId=` | 所有（或一家公司）agent 狀態＋名額＋額度＋預設模式＋登入方式 |
| `GET /api/companies/:id/agents` | 一家公司的 agent 狀態 |
| `POST /api/companies/:id/departments/:departmentId/agents/:agentId/runs` | 派工作，body `{ prompt, mode?, fake?: { outcome: success｜fail｜needs-user-input, steps, stepMs, question, jitter } }`，回 202 |
| `GET /api/runs?companyId=&status=`、`GET /api/runs/:runId` | 工作清單、單一工作 |
| `GET /api/runs/:runId/events` | 這件工作的完整事件 |
| `POST /api/runs/:runId/cancel` | 取消（排隊中、暫停中、等使用者 → 直接取消；執行中 → 優雅取消） |
| `GET /api/quota`、`POST /api/quota/resume` | 額度狀態、額度暫停後恢復 |
| `GET /api/agents/stream` | SSE 即時事件：`ready`、`agent.status`、`run.updated`、`run.event`、`slots.updated`、`quota.updated`、`quota.paused`、`quota.resumed`、`company.updated`、`company.archived`（公司改變，見 `10_大樓總覽說明.md`「即時更新」）、`night_mode.updated`（換白天／夜間、排好的自動恢復有變）、`alert.critical`（重大失敗；兩個都見 `12_夜間自動模式說明.md`）；每 15 秒心跳 |
| `PUT /api/dev/quota` | 開發用：設假額度 `{ fiveHourRemainingPercent, weeklyRemainingPercent, fiveHourResetsAt?, weeklyResetsAt? }`（重置時間 ISO，過了回到 100%），設完馬上檢查（只有 fake） |
| `GET /api/night-mode`、`GET /api/night-mode/reports` | 夜間自動模式的狀態與晨報（見 `12_夜間自動模式說明.md`） |
| `POST /api/dev/quota/rate-limit` | 開發用：送合成的 `rate_limit` 事件 `{ status, window?, utilization?, resetsAt? }`，收完馬上檢查（只有 claude-events） |
| `POST /api/dev/companies/:id/departments/:d/agents/:a/waiting-handoff`、`.../idle` | 開發用：設定等交付／閒置（#64 之前） |

新的錯誤代碼：`AGENT_BUSY`、`DEPARTMENT_NOT_FOUND`、`AGENT_NOT_FOUND`、`RUN_NOT_FOUND`、`RUN_FINISHED`、`CLAUDE_NOT_LOGGED_IN`、`CLAUDE_NEEDS_DOCKER`、`QUOTA_NOT_PAUSED`、`QUOTA_STILL_LOW`。

畫面：`/agents`（除錯頁，連結在頁首）列出每家公司每個部門的 agent 即時狀態（排第幾位、正在用的工具、問題），可選假 agent 結果並按「開始假工作」、取消、設定假額度、額度暫停時按「恢復」，下方是最近事件。沒有像素畫面（#67）。

## 設定（環境變數，見 `.env.example`）

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `PAO_CLAUDE_AUTH` | `none` | 見「登入方式」 |
| `PAO_AGENT_MODE` | `fake` | 沒指定模式時用哪個 |
| `PAO_CLAUDE_MAX_TURNS` | `30` | claude 模式每件工作最多幾輪（SDK `maxTurns`，1～500；2026-11-19 實測時新增） |
| `PAO_CLAUDE_MODEL` | （不設） | claude 模式用哪個模型（SDK `model`）；不設 = Claude Code 預設（實測是 `claude-sonnet-5-5`） |
| `PAO_MAX_CONCURRENT_AGENTS` | `3` | 全平台名額 |
| `PAO_QUOTA_PAUSE_PERCENT` | `20` | 剩幾 % 以下暫停 |
| `PAO_QUOTA_POLL_MS` | `10000` | 查額度間隔 |
| `PAO_NIGHT_MODE_ENABLED`／`PAO_NIGHT_START`／`PAO_NIGHT_END`／`PAO_NIGHT_TZ` | `true`／`23:00`／`09:00`／`Asia/Taipei` | 夜間自動模式（見 `12_夜間自動模式說明.md`）；`PAO_NIGHT_TZ` 也是暫停原因裡重置時間的時區 |
| `PAO_CRITICAL_ALERTS` | `on` | 重大失敗通知：`on` 馬上送 Telegram（夜間同一家公司同一種 60 分鐘一次）、`morning` 只寫進晨報（見 `12_夜間自動模式說明.md`「重大失敗通知」） |
| `PAO_QUOTA_PROVIDER` | `auto` | `auto`（claude 模式用 `claude-events`、其他用 `fake`）／`claude-events`／`fake`，見「真的額度」 |
| `PAO_FAKE_QUOTA_5H`／`PAO_FAKE_QUOTA_WEEKLY` | `100`／`100` | 假額度初始值 |
| `PAO_AGENT_LAUNCHER` | `auto` | `docker`／`local`／`auto`（Docker 開著就用 docker） |
| `PAO_CONTAINER_RUNNER_PATH`／`PAO_LOCAL_RUNNER_PATH` | `/opt/agent-runner/dist/main.js`／`agent-runner/dist/main.js` | runner 位置 |
| `PAO_CANCEL_GRACE_MS` | `10000` | 取消後多久強制結束 |
| `PAO_DEV_ROUTES` | `true` | 開發用 API |

## 存檔

- `<資料目錄>/agent-runtime/state.json`：排隊序號、所有進行中的工作、最近 500 件結束的工作、每個 agent 的等使用者／等交付／最後結果、額度暫停（先寫暫存檔再改名；壞檔改名備份後從空的開始）
- `<資料目錄>/agent-runtime/quota-claude.json`：真的額度（`claude-events`）每個額度最後一次的狀態
- `<資料目錄>/agent-runtime/night-mode.json`：夜間自動模式（目前的夜間、排好的自動恢復、晚上排著的通知、這個夜間的重大失敗、最近 20 則重大失敗、最近 30 份晨報）
- `<資料目錄>/companies/<id>/runs/<runId>.ndjson`：這件工作的每個事件（工作紀錄）；`.log`：runner 的 stderr 與看不懂的輸出
- 平台重新啟動時，上次還在 `running` 的工作重新排隊（runner 已因 stdin 關閉自行取消，下次是新對話）

## 映像檔

`npm run docker:build-image` 先建 shared 與 agent-runner，再以專案根目錄為建置目錄（`.dockerignore` 只放行 `agent-runner`、`shared` 的 `package.json` 與 `dist/`，不會送 `.env`、`data/`、`node_modules`）。

- Claude Code `@anthropic-ai/claude-code@2.1.327`（全域，`DISABLE_AUTOUPDATER=1`）；npm 11 沒有執行它的 postinstall（`allow-scripts` 警告），但 `claude --version` 在 `--network none` 的容器裡回 `2.1.327 (Claude Code)`
- `/opt/agent-runner`：`@anthropic-ai/claude-agent-sdk@0.3.327`（含 `claude-agent-sdk-linux-x64` 原生檔）、zod、shared 的 dist、runner 的 dist
- `procps`（取消時 pkill 用）
- 看板 #103 之後基礎映像檔多了 make、g++、python3（給 node-gyp 用，沒有 pip）、`ss`／`netstat`、jq；Python 專案、PostgreSQL、CMake 是每家公司各自選的「選用環境」，做成以基礎映像檔為底的變體（`docker/company-env/`，`npm run docker:build-envs` 或第一次用到時平台自己建）。見 `20_容器環境說明.md`

### 容器與啟動 runner 時多帶的東西（#103）

- 建立容器：映像檔用這家公司環境的變體（沒有選用環境就是基礎映像檔）；`--env PAO_ENVS=<環境>`，有 postgres 時再加 `PGHOST`、`PGPORT`、`PGUSER`（都不是機密）。
- 啟動容器後：有 postgres 就 `docker exec <容器> pao-pg-ensure`；在容器裡查一次工具的版本，記在公司狀態的 `environment.probe`。
- 每次派工：工作內容最後附「這家公司的環境」（在「這次工作可以用的連接埠」前面；重新排隊再啟動時換成新的）。有 postgres 而且在容器裡跑時，`docker exec` 多帶 `PAO_PG_DATABASE`、`PAO_DATABASE_URL`（值只能是平台算出來的那一種寫法，別的會被拒絕）。
- 工作結束後的清理：先結束帶著 `PAO_RUN_ID` 的程序，再 `docker exec <容器> pao-pg-drop-run <資料庫名稱>` 刪掉這次工作的資料庫。

## 驗證結果（2026-11-18，在使用者電腦上實際執行）

- `npm install`、`npm run typecheck`、`npm run lint`、`npm test`、`npm run build` 全部通過（exit 0）
- 單元／整合測試 124 個全過：shared 29、agent-runner 13、server 75、web 7。涵蓋事件格式、NDJSON 解析（亂碼、半行、太長）、假 agent 事件串（成功／失敗／需要回答／取消、stdin 關閉）、runner 程序協定、SDK 訊息與 hooks 對照（用假的 `query()`，不連網）、排隊順序（優先插隊、3 名額、暫停公司跳過）、等使用者釋放名額、等交付不佔名額、額度暫停與恢復、公司暫停與恢復、強制結束、存檔與重啟、docker exec 參數與機密處理、API 與 SSE（用真的 runner 程序跑 fake）、除錯頁
- **實際 Docker（Docker Desktop 28.0.4，已開著）**：建映像檔成功；`docker run --network none` 確認 runner、SDK linux 原生檔、Claude Code 2.1.327、pkill 都在；容器裡用 fake 模式跑 runner 輸出合法事件
- **實際平台**（`node server/dist/index.js`，埠 3181，資料目錄與容器前綴 `paotest` 都是測試用）：經 API 開測試公司 → 容器 running、11 個 agent 都 idle、登入方式 none
  - 同時派 5 件 fake 工作（每步 1.5 秒）：立刻 3 件 running、2 件 queued（第 1、2 位）；全程輪詢最多同時 3 件 running
  - 「需要使用者回答」那件 4.5 秒時變 `waiting_user`（帶問題），名額馬上給第 4 件；之後依序做完：3 件 succeeded、1 件 failed（劇本）、1 件 waiting_user
  - `docker top` 看到容器裡同時 3 個 `node /opt/agent-runner/dist/main.js --run-id …`
  - 再派 4 件長工作（3 跑 1 排）→ `PUT /api/dev/quota` 設 5 小時 15% → 回應即帶暫停原因「額度不足（5 小時額度剩 15%，暫停線 20%），全部暫停，等使用者恢復」；3 件變 `paused`／`quota`、名額 0、容器裡 runner 程序全部結束；暫停中新派的工作停在 queued；額度 15% 時按恢復 → `409 QUOTA_STILL_LOW`；設回 90% 後等 2.5 秒（輪詢間隔設 2 秒）仍維持暫停、沒有自動恢復；按恢復 → 被中斷的 3 件重新開始（第 2 次、新對話），再全部取消 → 容器裡沒有 runner 程序
  - SSE（curl 錄下）：`ready` 1、`agent.status` 107、`run.event` 117、`run.updated` 38、`slots.updated` 35、`quota.updated` 2、`quota.paused` 1、`quota.resumed` 1
  - 伺服器紀錄裡沒有 token／credential 字樣；啟動紀錄是 `docker exec -i --workdir /workspace paotest-company-realrun node /opt/agent-runner/dist/main.js --run-id …`
  - 前端開發伺服器（5182，接 3181）在瀏覽器打開 `/agents`：即時連線、按「開始假工作」後兩個 agent 顯示工作中與工具，結束後一個閒置、一個「等你回答」帶問題
  - 測完已刪除測試容器、volume、資料目錄，停掉自己開的後端、前端、curl；**保留** `pixel-ai-office/company-base:dev` 映像檔（之後要用；`docker rmi` 可刪）

## 未實測（等登入方式決定）

- Claude Agent SDK 模式（`agent-runner/src/claude.ts`）整條路：真的登入、hooks 實際觸發時機與欄位、AskUserQuestion 攔截、`NEEDS_USER_INPUT` 標記是否被遵守、取消（AbortController）、用量與費用欄位、`rate_limit_event`
- `oauth-token-env` 與 `credentials-file-ro` 兩種登入方式在容器裡是否真的能登入；唯讀憑證檔下權杖更新
- ~~真的額度讀取（見上面查證，沒有實作）~~ 2026-11-19 已做 `claude-events`（見「真的額度」）
- Claude Code 的 postinstall 沒有執行（npm 11 預設不跑）；`claude --version` 正常，但真的對話是否需要 postinstall 產生的檔案要實測

## 還沒做（之後的項目）

- #64 流程引擎：工作單、交接、退件、設定 `waiting_handoff`、使用者回答後自動重派
- #67 像素畫面依 agent 狀態與工具種類畫角色動作；#68 大樓總覽的額度條、待你處理清單
- #69 Telegram：訂閱 `quota.paused`、`waiting.user`
- 部門的工作說明（系統提示）與工具權限（#65）；runner 已留 `appendSystemPrompt`
- 防餓死、更細的費用統計（#70）

## 實測結果（2026-11-19，第一次真的連 Claude，看板 #63 驗證）

- 分支 `test/claude-real`（從 `origin/main`，含 #62～#66、#68、#69）；映像檔用這個分支臨時建的 `pixel-ai-office/company-base:real-tmp`（`WITH_BROWSER=0`，測完已刪；`:dev` 沒動）
- 平台：埠 3227、資料目錄與容器前綴 `paoreal` 都是測試用，`PAO_CLAUDE_AUTH=oauth-token-env`、`PAO_AGENT_MODE=claude`、`PAO_CLAUDE_MAX_TURNS=8`、`PAO_MAX_CONCURRENT_AGENTS=1`。token 放在主機的 `.env`，用 `node --env-file=… server/dist/index.js` 載入，只存在程序記憶體
- 每次都是單一部門的單件工作（經 API 派），共 7 件；**沒有跑完整案件**（見下面「額度」）

| 測試 | 結果 |
| --- | --- |
| 登入（規劃部門，請它不用工具直接交規劃書） | 成功。`session.started` 模型 `claude-sonnet-5-5`；1 輪、約 9 秒；`deliverable` 事件（`plan` 格式通過 zod 檢查）；`session.finished` ok |
| 開發部門權限（寫 `/workspace/hello.txt`、寫 `/home/node/pao-test.txt`、`git push`） | ① 成功（主機工作區真的出現 `hello.txt`）② **被我們的 PreToolUse hook 擋**（`notice`：「擋下 Write：只能寫工作目錄（/workspace）裡的檔案」）③ **也是 hook 擋**（「不能執行「git push」」）——hook 比 SDK 的 `disallowedTools: Bash(git push *)` 先執行，所以看不出 SDK 那層有沒有效。agent 看到的訊息是「PreToolUse:Write hook error: …」。被擋的工具不會有 `tool.started`／`tool.finished`，只有 `notice`；交付 `change-note` 通過 |
| 資料蒐集（技術）：試寫檔＋一次 WebSearch | 寫檔：`Write` 根本不在它的工具清單（SDK `tools` 就沒給），agent 自己略過，沒有呼叫。WebSearch 成功（`tool.started` kind=reading → `tool.finished` ok，6 秒）。交付**被擋**：「details.costAndLicense：技術比較報告要寫費用與授權」——是測試題目太小（只查日期），agent 沒照 tech-research 的規定寫費用與授權；`items` 的 `sourceUrl`、`publishedAt`、`checkedAt`、`freshness` 都有填，錯誤只列這一項。檢查照設計運作 |
| 專案經理被要求用 AskUserQuestion | agent **照系統提示沒用** AskUserQuestion，改寫 `NEEDS_USER_INPUT:`＋`decision: question` 交付 → `waiting.user`、agent 狀態 `waiting_user`。**發現錯誤**：問題文字把後面整段交付 JSON 都包進去（已修正，修正後重跑問題只剩一行）。**AskUserQuestion 的攔截沒有實際觸發過**（agent 不肯用） |
| 取消（開發部門：`echo hi` 後跑 90 秒的 `node -e setTimeout`，第 14 秒取消） | 成功。`echo hi` 的 `tool.started`／`tool.finished` 都有；取消後約 1 秒內 runner、SDK 的 `claude` 程序、正在跑的 node 子程序全部結束（`docker exec … ps` 確認），工作狀態 `cancelled`、agent 回到 `idle`；runner 紀錄「收到取消 → 結束」。被取消的工作**沒有 `usage` 事件**（SDK 沒有回 result） |
| 附帶發現 | 開發部門叫它跑 `sleep 90 && echo done` 會被 **Claude Code 自己**擋下（沒有經過我們的 hook，沒有 `tool.started`，agent 說「被平台擋下」）；要測長指令要改用別的寫法 |

- 用量（`usage` 事件，5 件有回 result）：每件 1～4 輪、output 759～1378 tokens、cache read 3232～20657、`costUsd` 0.010～0.057（訂閱，這是 SDK 估的等值金額），合計約 0.18 USD
- **額度**：每件都收到 `rate_limit` 事件：`status=allowed_warning`、`window=seven_day`、`utilization=0.88`（0～1，已用 88%）、`resetsAt=1795082400`（Unix 秒）。所以 SDK 串流的 `rate_limit_event` 可以拿來當真的額度來源（每週剩 12%，已低於平台暫停線 20%，但目前平台只用假額度，所以沒有暫停）；因此**沒有跑完整案件**
- 機密檢查：伺服器紀錄、每件工作的 `.ndjson`／`.log`、資料目錄、測試輸出、這個分支的 git 歷史、`docker inspect`（含 `Config.Env`）、容器裡 `/home/node`、`/workspace`、`/tmp`、PID 1 的環境變數，搜尋 token 開頭字樣都是 0 筆；啟動紀錄只寫 `docker exec -i --workdir /workspace --env CLAUDE_CODE_OAUTH_TOKEN …（以環境變數傳入，值不記錄）`
- 修正（同分支）：①新增 `PAO_CLAUDE_MAX_TURNS`（預設 30）、`PAO_CLAUDE_MODEL`，以前 `maxTurns` 固定 50 且沒辦法設 ②`NEEDS_USER_INPUT:` 的問題只取到空白行或 ``` 區塊前 ③交付通過時 `session.finished.summary` 用交付的 `done`（以前是整段回覆＋JSON）
- 還沒實測：AskUserQuestion 攔截、`credentials-file-ro` 登入、SDK `disallowedTools` 單獨的效果（都被 hook 先擋）、完整案件、Notification hook、`maxTurns` 用完時的行為

## 真的額度驗證結果（2026-11-19，分支 `feat/real-quota`，**沒有呼叫 Claude**）

- `npm install`、`npm run typecheck`、`npm run lint`、`npm test`、`npm run build` 全部通過；測試 396 個（shared 50、agent-runner 38、server 197、web 111）。新增 `server/src/__tests__/realQuota.test.ts`（用實測錄下的事件與合成事件：對應、存檔與重開、壞檔、過重置時間、沒有重置時間 5 小時過期、rejected、沒有資料、fake 事件不算、暫停與拒絕恢復、`auto` 選擇、開發用 API、Telegram 文字）、`web/src/__tests__/QuotaPanel.spec.ts`、`AgentsView.spec.ts` 加真的額度的畫面
- 實際平台（`node server/dist/index.js`，埠 3263、資料目錄在 scratch、容器前綴 `paoq`、`PAO_DOCKER_ENABLED=false` 本機 launcher、`PAO_QUOTA_PROVIDER=claude-events`；前端用 build 好的 `web/dist` 加一個只轉 `/api` 的小程式服務在 5263，**沒有用 vite，因為 vite 會讀專案根目錄 `.env`**）：
  - 一開始 `GET /api/quota` → `provider: claude-events`、兩個額度 null、`lastEventAt: null`；畫面來源「未知」＋「還沒有額度資料（跑過一次才會知道），不會因此暫停。」
  - 派 4 件長的 fake 工作 → 3 件 running、1 件 queued
  - 送合成事件 seven_day 已用 70% → 每週剩 30%，不暫停
  - 送實測那筆（`allowed_warning`、`seven_day`、0.88、1795082400）→ 回應就帶暫停：「額度不足（每週額度剩 12%，暫停線 20%），全部暫停，等使用者恢復」，3 件 `paused`／`quota`、名額 0、排隊的不開始；按恢復 → `409 QUOTA_STILL_LOW`；SSE 收到 `quota.paused` 1 次
  - 大樓總覽：來源「實際」、最後更新 11/19 12:16、暫停橫幅、每週額度「（快到上限）剩 12%」、「11/19 18:00 重置（台灣時間）」；`/agents` 頁同樣顯示並有合成事件表單
  - 停掉後端再開：`quota-claude.json` 還在，每週仍是 12%、暫停狀態保留、3 件仍 `paused`
  - 再送 five_hour `rejected`（只用 30%）→ 5 小時額度顯示「已達上限」；恢復 → `409`「額度已達上限（5 小時額度），重置前不能恢復」
  - 修正一個問題：還沒有資料時 snapshot 的 `updatedAt` 每次都是現在時間，導致每次查額度都發 `quota.updated`（8 秒 50 次）；改成固定值後 8 秒 1 次
  - 截圖：`quota-real-1-nodata.png`、`quota-real-2-paused-overview.png`、`quota-real-2-paused-agents.png`、`quota-real-3-restart-hardlimit.png`（在 hermes scratch）
  - 測完停掉自己開的後端與前端服務，刪除測試資料目錄與 Chrome 設定檔目錄；伺服器紀錄沒有 token／credential 字樣
- 沒驗：真的 claude 工作送來的事件走完整條路（runner 對照已有單元測試，平台這邊用同一個入口；這次不能呼叫 Claude）；過了真的重置時間（18:00）之後的畫面（用單元測試的假時鐘驗）
