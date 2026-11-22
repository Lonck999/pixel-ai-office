# Telegram 說明（第一版開發項目 7，看板 #68）

- 日期：2026-11-19
- 分支：`feat/telegram`（從 `main` 開，已推上 GitHub；**沒有開 PR、沒有合併**）
- 依據：`00_需求與流程圖.md`「跟平台溝通：網頁＋Telegram」「登入」、`02_第一版開發時程.md` 第 7 項、`04_agent執行層說明.md`（`quota.paused`）、`05_流程引擎說明.md`（`question.opened`、`gate.opened`、`reminder.due`、回答與確認的方法）
- **前提：沒有真的 bot token**。全部用本機的假 Bot API（`server/src/telegram/mockBotApi.ts`）驗證，沒有連過 `api.telegram.org`

## 一句話

用一個**新的** Telegram 機器人（不共用 Hermes 的 bot）：部門的提問、規劃書／需求變更／結案確認、每日提醒、額度暫停都發到你的 Telegram；你按按鈕或回覆訊息，平台就接回對應的公司、部門、第幾題。只接受你本人的帳號，其他人傳的一律忽略並記錄。

## 你要做的事：建立機器人（約 5 分鐘）

> token 等於機器人的密碼：**只放在專案根目錄的 `.env`，不要貼在對話、文件、截圖或 issue 裡**。`.env` 已經在 `.gitignore`，不會進版控。

1. **建立機器人**
   1. 在 Telegram 搜尋 **@BotFather**（有藍色勾勾的官方帳號），按「開始」
   2. 傳 `/newbot`
   3. 輸入顯示名稱，例如「像素辦公室通知」
   4. 輸入帳號名稱，一定要用 `bot` 結尾，例如 `pixel_office_yourname_bot`
   5. BotFather 回一段訊息，裡面有一串像 `123456789:AA…` 的 **token** → 直接複製，貼到下一步的 `.env`（不要貼到別的地方）
   6. （建議）傳 `/setjoingroups` → 選這個 bot → `Disable`，不讓別人把它拉進群組
2. **查你的 Telegram 使用者 id**（一串數字，不是 @帳號名稱）
   - 做法 A：搜尋 **@userinfobot**，按「開始」，它會回你的 `Id`
   - 做法 B（不用第三方 bot）：先跟你剛建的 bot 傳一句話，再用瀏覽器打開 `https://api.telegram.org/bot<你的token>/getUpdates`，找 `"from":{"id":數字` 那個數字。**這個網址含 token，看完關掉、不要分享**；另外平台開著時會搶走這些訊息，要在平台關著時看
3. **寫進 `.env`**（專案根目錄；沒有就複製 `.env.example`）：
   ```
   PAO_TELEGRAM_ENABLED=true
   PAO_TELEGRAM_BOT_TOKEN=（第 1 步的 token）
   PAO_TELEGRAM_ALLOWED_USER_IDS=（第 2 步的數字）
   ```
4. 重新啟動平台（`npm start`）。紀錄出現「Telegram 機器人已啟動」就好了；打開你的 bot 傳 `/help` 試試
5. 不想用了：把 `PAO_TELEGRAM_ENABLED` 改成 `false`（或刪掉）再重開。token 外洩：到 @BotFather 傳 `/revoke` 換一個新的，改 `.env` 後重開

## 設定（環境變數）

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `PAO_TELEGRAM_ENABLED` | `false` | 不是 `true` 就完全不建立機器人、不連 Telegram，平台跟以前一樣 |
| `PAO_TELEGRAM_BOT_TOKEN` | （無） | BotFather 給的 token。開啟時一定要有，格式不對會拒絕啟動（錯誤訊息不印出值） |
| `PAO_TELEGRAM_ALLOWED_USER_IDS` | （無） | 只接受的使用者 id，多個用逗號分開（也可寫單數 `PAO_TELEGRAM_ALLOWED_USER_ID`）。開啟時一定要有 |
| `PAO_TELEGRAM_CHAT_ID` | 第一個允許的使用者 | 訊息發到哪個聊天室（私訊時 chat id＝使用者 id） |
| `PAO_TELEGRAM_API_BASE` | `https://api.telegram.org` | 只有測試才改（指向本機假伺服器） |
| `PAO_TELEGRAM_POLL_TIMEOUT_SEC` | `30` | 長輪詢等幾秒（0～50） |
| `PAO_TELEGRAM_POLL_STALL_SEC` | 長輪詢秒數 × 3 + 30（預設 `120`） | 一次長輪詢等超過這麼多秒還沒回來就當成卡住：中斷那一次、記警告、馬上重新連。要比「長輪詢秒數 + 20」大、最多 3600，不合就拒絕啟動 |
| `PAO_WEB_URL` | `http://127.0.0.1:<PAO_WEB_PORT 或 5180>` | 訊息裡網頁連結的開頭 |

伺服器啟動紀錄只記「有沒有開、API 位址、允許幾個人、網頁連結」，**不記 token**。`GET /api/telegram/status` 看機器人狀態（不含 token）：`polling` 有沒有在收、`lastPollAt` 最後一次成功收的時間、`lastError` 最後的錯誤、`consecutiveFailures` 收訊息連續失敗幾次（成功一次歸零）、`stalls`／`lastStallAt` 長輪詢卡住被中斷重連幾次與最後一次的時間、`lastHandledAt` 最後一次處理完你的按鈕或文字的時間、`sent`／`received`／`ignored` 送／收／忽略幾則。

## 會收到什麼

每則都寫明**公司、案件、部門、編號【#N】**，問題還有「第幾題」（這個案件裡依提出順序），最後附網頁連結（`<PAO_WEB_URL>/cases`）。

| 平台事件 | 訊息 | 按鈕 |
| --- | --- | --- |
| `question.opened` 部門的問題 | ❓ 部門的問題【#N】、部門（轉問的寫「由專案經理轉給你」）、第幾題、問題 | 一般問題沒有按鈕，**回覆訊息**就是回答 |
| `question.opened` 退件太多次／卡住／失敗／文件對不上 | 同上，加「選項」清單 | 每個選項一個按鈕（改派／重做／取消工作項目／文字指示…）；選「文字指示」會請你寫內容 |
| `gate.opened` 規劃書 | 📋 方案清單（每個方案標題＋摘要，標出「建議」） | 每個方案一個按鈕＋「退回」（按了再寫哪裡要改） |
| `gate.opened` 需求變更 | ✏️ 專案經理的影響評估 | 「同意」「不同意」 |
| `gate.opened` 結案 | ✅ 完成報告等你點頭 | 「結案」「還不結案」（按了再寫哪裡不對） |
| `reminder.due` 每日提醒 | ⏰ 每日提醒（第 N 次），內容同上 | 同上（從提醒按也可以） |
| `quota.paused` | ⏸ 額度不足全部暫停、哪個額度剩幾 %、中斷幾件；已達上限（SDK `rejected`）時標題改成「⏸ 額度已達上限」並列重置時間（台灣時間）；暫停中才收到已達上限會再發一則「⏸ 額度已達上限（暫停原因更新）」＋原本的原因 | 無；恢復要到網頁按 |
| `quota.resumed` | ▶️ 暫停解除 | 無 |
| `alert.critical` 重大失敗 | 🚨 種類（公司容器掛了或連不到／工作一直失敗／agent runner 一直當掉／平台存不了狀態）、公司、時間（`PAO_NIGHT_TZ`）、原因、平台處理（例如已暫停這家公司）、網頁連結 | 無 |

- 處理完（在 Telegram 或網頁都一樣）原訊息會改成結果（例如「—— 已確認，選『方案 B』」）並拿掉按鈕
- **按按鈕馬上有反應**（#104）：會動到流程的按鈕（選方案、核准、同意／不同意、結案、問題的選項）按下去，機器人先回一個「收到，處理中…」的小提示，再去叫流程引擎；做完把原訊息改成結果、拿掉按鈕。失敗的話回覆一則「沒辦法處理 #N：原因」，按鈕留著可以再按。Telegram 規定一次按只能回一次小提示，所以**結果一律留在訊息上**，不是第二個提示。原訊息改不了時改用回覆一則訊息寫結果
- 機器人關著時開出來的問題與確認：下次啟動時補送（送過的不重送）
- **夜間自動模式**（預設 23:00～09:00，`12_夜間自動模式說明.md`）：晚上上面這些訊息都先不送（網頁照常馬上看得到），09:00 送一則「☀️ 晨報」（時間用 `PAO_NIGHT_TZ`），接著補送還開著的問題與確認（帶按鈕、可以回覆，跟平常一樣）；晚上已經處理掉的不會再送
- **重大失敗**（`PAO_CRITICAL_ALERTS=on`，預設）：白天、晚上都**馬上送**，不排到晨報；同一家公司同一種晚上 60 分鐘最多一則、白天 10 分鐘最多一則。`PAO_CRITICAL_ALERTS=morning` 時不送，只寫進晨報

## 怎麼回

1. **回覆（reply）那則訊息**：最準，直接對到那一題
2. 只有一題在等時，**直接打字**也算那題的回答
3. 好幾題在等時直接打字：機器人列出每題的編號、公司、部門、第幾題，並給每題一個按鈕，點了才送出
4. 打 `#編號 內容`（例如 `#3 給會計用`）指定回哪一題
5. 按了「退回」「還不結案」「文字指示」後，回覆提示訊息或直接打字都可以（1 小時內有效）
6. 已經處理過的題目再回覆或再按按鈕：回「已經回過了」，不會重複送出；被按的那則如果還帶著按鈕（上次沒改成功），會再改成結果一次，改不了就回覆一則寫結果

指令：`/list` 待你處理（所有公司的問題與確認、含編號）、`/help` 說明（`/start` 同 `/help`）。

## 按鈕按了好像沒反應：怎麼看紀錄（#104）

2026-11-22 那次整晚實跑，早上按「結案」好幾次都沒反應，事後紀錄裡沒有任何一行寫「收到按鈕」，所以查不出原因。現在每一筆都有紀錄（info，**只有種類、編號、結果、時間，沒有訊息內容、沒有你打的字、沒有 token**）：

| 紀錄 | 什麼時候 | 內容 |
| --- | --- | --- |
| `Telegram：收到更新` | getUpdates 一拿到就記（還沒開始處理） | `updateType`（`callback_query` 按鈕／`message` 文字）、`updateId`、`ageSec`（文字：這則訊息幾秒前送出的；按鈕：Telegram 不給按下去的時間，所以是 `null`） |
| `Telegram：處理完一筆更新` | 處理完（成功或失敗都記） | `action`（按鈕的兩個字母代碼，如 `ce` 結案、`po` 選方案、`aa` 核准架構、`ca`／`cd` 變更、`sa`／`sj` 技能、`qc` 問題選項；文字是 `text:answer` 這種；指令是 `command:list`）、`ref`（訊息上的 #編號）、`kind`（`question`、`plan`、`close`…）、`result`、`waitMs`（收到後排了多久才開始處理）、`durationMs`（處理花多久） |
| `Telegram：長輪詢卡住，中斷後重新連`（warn） | 一次 getUpdates 等超過 `PAO_TELEGRAM_POLL_STALL_SEC` | `waitedSec`、`limitSec`、`lastPollAt`、`stalls` |
| `Telegram：一筆更新處理很久還沒完…`（warn） | 一筆更新處理超過同一個門檻（例如流程引擎在忙） | `updateId`、`action`、`ref`、`busySec`。這段時間機器人收不到新的按鈕與訊息 |
| `Telegram 收訊息失敗，N 秒後重試`（warn） | getUpdates 失敗 | 原因（已遮 token）、`consecutiveFailures` |
| `Telegram：晨報後補送夜間排著的通知` | 晨報送完、補送完 | `reportSent`、`count`（補送幾項）、`at` |

`result`：`ok` 做完了；`already-done` 之前就處理過；`error` 失敗（另有一則回覆寫原因）；`prompt` 請你補一段文字；`invalid` 按鈕或指令不對；`not-found` 找不到那一項；`ignored` 不是你本人；`info` 只是查詢（`/list`、`/help`）或沒有對到任何一項。

照這個順序看：

1. **按的那個時間有沒有 `收到更新`**。沒有 → 平台沒收到：看 `GET /api/telegram/status` 的 `lastPollAt`（很久以前 = 長輪詢沒在動）、`consecutiveFailures`、`lastError`、`stalls`，以及那段時間有沒有「收訊息失敗」「長輪詢卡住」「處理很久還沒完」的警告
2. **有 `收到更新`、沒有對應的 `處理完一筆更新`**（同一個 `updateId`）→ 還在處理（多半是流程引擎在忙）；超過門檻會有「處理很久還沒完」的警告
3. **兩行都有** → 看 `result` 與 `waitMs`／`durationMs`：`waitMs` 很大是前面有別的事排著（例如正在補送一串訊息），`durationMs` 很大是流程引擎那一步本身很久。兩種情況你在 Telegram 都應該先看到「收到，處理中…」
4. 只看得到「收到，處理中…」、訊息一直沒改 → 對一下 `處理完一筆更新` 的 `result`；`ok` 但訊息沒改，找「Telegram 訊息改不了」的警告（這時會改用回覆一則訊息）

長輪詢為什麼會卡住：連線掛著不回來。現在有兩層保護——每一次請求有自己的逾時（長輪詢秒數 + 15 秒；以前連線掛著時不一定擋得住，現在逾時一到一定回來），再加上卡住檢查（預設 120 秒）中斷重連。

## 安全

- **只接受**設定的使用者 id，而且訊息要來自私訊（或 `PAO_TELEGRAM_CHAT_ID` 指定的聊天室）。其他人傳的訊息、按的按鈕一律忽略、不回覆；紀錄只寫「誰（id）、哪種（message／callback_query）」，**不記內容**
- token 是 Bot API 網址的一部分（`/bot<token>/方法`），所以所有錯誤訊息、紀錄、狀態 API 都先把 token 換成 `***`（含網址編碼過的）
- 送出一律是**純文字**（不設 `parse_mode`），agent 或任何人寫的內容不會被當成粗體、連結等格式；控制字元拿掉
- 回答與確認一律呼叫流程引擎原本的方法（`answerQuestion`、`approvePlan`、`returnPlan`、`approveClose`、`returnClose`、`approveChange`、`declineChange`），跟網頁 API 同一套檢查，沒有另寫流程邏輯

## 程式

```
server/src/telegram/
  botApi.ts          Bot API 用戶端：可設定位址、token 遮蔽、網路錯誤／5xx 指數退避（1、2、4…秒，最多 60 秒）、429 照 retry_after 等；逾時或中斷一定回得來（fetch 或回應本文掛著也一樣）
  format.ts          訊息文字與按鈕（純函式）：問題、規劃書、需求變更、結案、提醒、額度；4096 字切段；按鈕 callback_data 只帶「動作:編號:選項」（64 bytes 內）
  store.ts           存檔 <資料目錄>/telegram/state.json：getUpdates offset、編號、bot 訊息 id ↔ 問題／關卡、等補文字的動作
  bot.ts             機器人：聽事件匯流排送訊息、長輪詢收訊息、按鈕與回覆的路由、只收本人
  mockBotApi.ts      假 Bot API（測試與實測用）：getUpdates 長輪詢、sendMessage、editMessageText、answerCallbackQuery；可塞使用者訊息、按按鈕、下一次回 429／5xx
  mockBotApiMain.ts  單獨跑假 Bot API（實測用，有 /_mock/text、/_mock/press、/_mock/sent、/_mock/transcript）
server/src/config.ts  Telegram 設定（loadTelegramSettings）
server/src/index.ts   開啟時建立機器人，在流程引擎之後啟動、關機時先停
server/src/app.ts     GET /api/telegram/status
```

- 存檔先寫暫存檔再改名；壞掉的存檔改名備份、從空的開始（之後的回覆對不到舊訊息，要用 `#編號` 或 `/list`）
- 每處理完一筆 update 就存 offset，重新啟動不會重複處理也不會漏
- 收訊息失敗（網路斷、Telegram 5xx、409 有別的程式在用同一個 bot）：記錄後退避重試，不會讓伺服器掛掉；送訊息失敗重試 5 次後放棄並記錄（不補送）

## 限制

- Telegram 限制：一則最多 4096 字（太長會切成幾則，按鈕在最後一則）；按鈕資料 64 bytes；同一個聊天室大約每秒 1 則、群組每分鐘 20 則，超過會回 429（機器人照 `retry_after` 等）
- 一個 token 同時只能有一個程式在收（getUpdates）；有設 webhook 時 getUpdates 會回 409，要先到 BotFather 或用 `deleteWebhook` 拿掉
- bot **不能主動先找你**：第一次要你先在 Telegram 對 bot 按「開始」，之後它才能私訊你
- 原訊息改不了時（例如你刪掉了那則訊息），按鈕會留著；之後再按會回「已經回過了」
- 回答時沒有「改答案」：要改就到網頁或用文字跟專案經理說（流程引擎本來就不支援改已回答的題目）
- 只有文字，不收圖片、檔案、語音
- 送不出去的訊息不會排隊補送（下一次每日提醒會再送）
- 沒有用真的 Telegram 測過：等你建好 bot、把 token 放進 `.env` 再實測一次

## 驗證結果（2026-11-19，在使用者電腦上實際執行；沒有真的 token）

- `npm install`、`npm run typecheck`、`npm run lint`、`npm test`、`npm run build` 全部 exit 0；`prettier --check` 通過
- 測試 252 個全過：shared 48、agent-runner 38、server 153（其中 Telegram 23 個）、web 13

### 測試（vitest，`server/src/__tests__/telegram.test.ts`、`telegramFormat.test.ts`，假 Bot API＋程序內流程引擎）

- 送出：問題訊息寫明公司／案件／部門／第幾題／編號／網頁連結、沒有 `parse_mode`；回覆 → `answerQuestion`、原訊息改成結果；規劃書列方案與建議、方案數＋1 個按鈕、按方案 → `approvePlan`（選的方案正確）、再按「已經回過了」不重複確認；「退回」→ 強制回覆提示 → `returnPlan`；需求變更影響評估＋同意／不同意 → `declineChange`；結案「還不結案」（直接打字當原因）→ `returnClose` → 修好再結案 → `closed`；退件 3 次的問題選項變按鈕 → `answerQuestion({ choice: 'restart' })`；每日提醒（撥時鐘 24 小時）帶按鈕、從提醒按完兩則都改；額度暫停／恢復訊息
- 收到：只有一題時直接打字；兩家公司各一題時問是哪一題（列編號、按鈕）→ 點了才送；`#編號 內容`；已回答再回覆「已經回過了」；`/list`、`/help@bot`；陌生人的訊息與按鈕、本人在群組的訊息都忽略（不回覆、不改流程，紀錄只有 id、沒有內容）
- 重新啟動：offset 與訊息對應存在資料目錄，平台（流程引擎＋agent 執行層＋機器人）整個重開後回覆舊訊息照樣接得回、送過的不重送、同一批 update 不重複處理；機器人關著時開出來的問題啟動時補送
- 網路：429 照 `retry_after`（3 秒）等再送；502 兩次退避 1、2 秒後成功；getUpdates 500、409 後退避再收；token 遮蔽（Telegram 錯誤描述裡有 token、連不到的錯誤、機器人紀錄、狀態 API 都沒有 token）
- 格式：純文字保留 `*`、`<b>`、`[連結](...)` 原樣、控制字元拿掉；callback_data ≤ 64 bytes；4096 字切段（照行、單行硬切不切斷 emoji）；設定預設關閉、開啟缺 token／使用者 id 拒絕、token 格式錯的錯誤訊息不含值

### 實測（真的後端＋真的 Docker 容器＋假 Bot API）

- 假 Bot API 跑在 4911（`mockBotApiMain.ts`，假 token `987654321:MOCK-…`），後端 `node server/dist/index.js` 跑在 3211，資料目錄在 scratch、容器前綴 `paotg`、`PAO_CLAUDE_AUTH=none`、映像檔用現有的 `pixel-ai-office/company-base:dev`（沒有重建）
- 開公司「TG 測試公司」（容器 running）與案件「家用記帳」用 API（網頁的動作）；**之後所有使用者決定只透過假 Bot API 的 update**：
  1. 收到需求部門第 1 題 → 陌生人（id 777）回覆被忽略（紀錄只有 id）→ 本人回覆「給家裡的人記帳用」→ 問題 answered
  2. 規劃書（3 個方案、建議 B、按鈕 4 個）→ 再回覆已答過的題目得到「已經回過了」→ 按「選 1. 方案 A」→ 關卡 approved、選 option-1，訊息改成「已確認，選『方案 A』」
  3. 開發用 API 把假額度設 15% → 收到「額度不足，所有 agent 已暫停（5 小時額度剩 15%，中斷 2 件）」→ 設回 90%、網頁 API 恢復 → 收到「暫停已解除」
  4. 結案確認 → `/list` 列出「#3 結案確認」→ 按「結案」→ 案件 closed（26 步、50 份交接單）
- **強制結束後端程序**（模擬當機）再重開：送過的 8 則都沒重送；按重啟前的舊結案按鈕 → 「已經回過了」；第二個案件「月報匯出」：直接打字（不回覆）就答到唯一那題 → 原訊息改成「已回答」→ 按建議方案 B → 結案確認按「還不結案」→ 回覆提示「匯出的檔名沒有月份」→ 開新工作單重走 → 第二次結案確認按「結案」→ closed
- 後端紀錄裡沒有 token 字樣；`/api/telegram/status`：lastError null、ignored 1
- 測完刪除容器 `paotg-company-tgreal`、volume、資料目錄；只停掉自己開的後端與假 Bot API

## 按鈕回應、紀錄、長輪詢卡住（看板 #104，2026-11-22，分支 `fix/telegram-button-feedback`）

- 起因：2026-11-22 整晚實跑，早上按結案按鈕好幾次沒反應；案件 10:11:23 才結案。23:11～08:42 getUpdates 失敗 13 次（逾時、ECONNRESET、502）都有重試，09:00 之後紀錄裡沒有任何 Telegram 的行，也沒有「收到按鈕」的紀錄，**原因沒辦法證明**（猜是長輪詢連線掛著，或唯一的回饋是流程引擎做完才閃一下的小提示）
- 改了：按鈕先回「收到，處理中…」再叫流程引擎、做完直接把原訊息改成結果（以前靠事件匯流排的事件，現在按鈕這條路自己確定有改；改不了就回覆一則）；收到與處理完各記一行；長輪詢卡住檢查與 `PAO_TELEGRAM_POLL_STALL_SEC`；Bot API 用戶端逾時一定回得來；狀態 API 多 `consecutiveFailures`、`stalls`、`lastStallAt`、`lastHandledAt`；晨報後補送記一行
- 測試（假 Bot API，`telegram.test.ts`、`nightTelegram.test.ts`、`telegramFormat.test.ts`）：流程引擎用卡住的假方法，確認還沒做完就已經回「收到，處理中…」、關卡還開著、訊息還沒改，放行後訊息改成結果、沒有按鈕、同一次按只回一次；再按一次回「已經回過了」；引擎丟錯時回覆「沒辦法處理」、按鈕留著；收到／處理完的紀錄欄位正確而且不含訊息內容、使用者打的字、token；第一次 getUpdates 永遠不回來又不理中斷訊號時，時鐘過門檻後 `checkStall` 中斷、記警告、不退避馬上重連並照常回 `/help`；處理超過門檻只記一次警告；連續失敗次數與歸零；fetch／回應本文掛著時逾時會結束；晨報後補送的紀錄；設定預設值與太短拒絕。把修正拿掉（只留測試）跑這三個檔：10 個失敗（7 個新測試＋3 個改過或加了斷言的舊測試）
- **沒有用真的 Telegram 驗證**；也沒有重現 11/22 早上的狀況（原因本來就沒證明）。真的 Telegram 的小提示會不會如預期馬上出現、舊訊息改不改得了，要等下一次實跑看紀錄
- 2026-11-22 23:51～11-23 01:22 用真的 Telegram 跑了一次（`22_故意製造狀況的實跑紀錄.md` 最後的「補跑」）：4 則訊息送出、長輪詢 90 分鐘 getUpdates 失敗 0 次、卡住 0 次；但**使用者沒有按任何按鈕**（半夜，三項都等滿 20 分鐘後改用 API 處理），紀錄裡 `收到更新`、`處理完一筆更新` 都是 0 行。所以按鈕的回饋與那兩行紀錄**還是沒有在真的 Telegram 下看過**
- 限制：一筆更新處理中（例如流程引擎那一步要排很久）機器人不會去收下一筆，所以這段時間**再按的幾次**要等前一筆做完才有反應（第一次按已經有「收到，處理中…」）；這時紀錄會有「處理很久還沒完」的警告。前面如果有別的事排著（例如正在補送訊息、送訊息在重試），「收到，處理中…」也要等它們做完，`waitMs` 看得出來

## 沒做／之後

- 用真的 Telegram 實測（等使用者建 bot）
- 網頁上沒有 Telegram 狀態畫面（只有 `GET /api/telegram/status`），避免跟辦公室畫面的分支衝突
- 需求變更「提出」、開案、暫停／恢復公司、額度恢復還是在網頁做（Telegram 只負責通知與回答、確認）
- 送不出去的訊息沒有持久佇列
- `04_agent執行層說明.md` 裡寫 Telegram 是「#69」，看板上是 #68（本分支沒改那份文件，避免衝突）
