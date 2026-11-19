import { writeFile } from 'node:fs/promises'
import { MockBotApi } from './mockBotApi.ts'

/**
 * 開發用：單獨跑假 Telegram Bot API（實測時把 PAO_TELEGRAM_API_BASE 指過來）。
 *
 *   MOCK_TG_PORT=4999 MOCK_TG_TOKEN=123456:xxxx node server/src/telegram/mockBotApiMain.ts
 *
 * 控制介面：POST /_mock/text {userId,text,replyTo?}、POST /_mock/press {userId,messageId,data}、
 * GET /_mock/sent、GET /_mock/transcript。結束（SIGINT／SIGTERM）時把紀錄寫到 MOCK_TG_TRANSCRIPT。
 */
const port = Number(process.env.MOCK_TG_PORT ?? 0)
const token = process.env.MOCK_TG_TOKEN
if (!token) {
  console.error('要設 MOCK_TG_TOKEN（假的 token，跟平台的 PAO_TELEGRAM_BOT_TOKEN 一樣）')
  process.exit(1)
}
const mock = new MockBotApi(token)
const base = await mock.start(port)
console.log(`假 Telegram Bot API：${base}`)

const finish = async () => {
  const out = process.env.MOCK_TG_TRANSCRIPT
  if (out) await writeFile(out, mock.transcript.join('\n\n'), 'utf8')
  await mock.stop()
  process.exit(0)
}
process.on('SIGINT', () => void finish())
process.on('SIGTERM', () => void finish())
