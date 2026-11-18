/**
 * claude 模式：從 agent 最後的回覆找出交付（#65）。
 *
 * 工作說明要求 agent 最後輸出「剛好一個」```json 區塊，內容是 deliverable。這裡：
 * 1. 找出所有 ```json 區塊（也接受 ```JSON）
 * 2. 沒有 → 錯誤「沒有交付」
 * 3. 有好幾個 → 用最後一個，另外回報一則提醒（說明要求只能一個）
 * 4. JSON 解析失敗或 zod 檢查不過 → 錯誤，列出前幾個問題（哪個欄位、什麼問題）
 * 5. formatId 不是這個部門的格式 → 錯誤
 */
import { deliverableSchema } from '@pixel-ai-office/shared'
import type { Deliverable } from '@pixel-ai-office/shared'

export type DeliverableParse =
  { ok: true; deliverable: Deliverable; warning: string | null } | { ok: false; reason: string }

const FENCE = /```[ \t]*json[ \t]*\r?\n([\s\S]*?)\r?\n?```/gi

/** 文字裡所有 ```json 區塊的內容（依出現順序） */
export function extractJsonBlocks(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(FENCE)) out.push(m[1] ?? '')
  return out
}

function zodIssues(err: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>
}): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '（整份）'}：${i.message}`)
    .join('；')
}

export function parseDeliverableText(
  text: string,
  expectedFormatId: string | null,
): DeliverableParse {
  const blocks = extractJsonBlocks(text)
  if (blocks.length === 0) {
    return { ok: false, reason: '最後的回覆裡沒有 ```json 區塊（沒有交出規定格式的交付內容）' }
  }
  const raw = blocks[blocks.length - 1]!
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (err) {
    return {
      ok: false,
      reason: `交付的 JSON 解析失敗：${err instanceof Error ? err.message : String(err)}`,
    }
  }
  const parsed = deliverableSchema.safeParse(data)
  if (!parsed.success) {
    return { ok: false, reason: `交付格式不對：${zodIssues(parsed.error)}` }
  }
  if (expectedFormatId !== null && parsed.data.formatId !== expectedFormatId) {
    return {
      ok: false,
      reason: `交付格式應該是「${expectedFormatId}」，但交的是「${parsed.data.formatId}」`,
    }
  }
  return {
    ok: true,
    deliverable: parsed.data,
    warning:
      blocks.length > 1
        ? `回覆裡有 ${blocks.length} 個 \`\`\`json 區塊（規定只能一個），採用最後一個`
        : null,
  }
}
