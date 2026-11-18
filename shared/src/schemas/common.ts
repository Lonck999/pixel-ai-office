import { z } from 'zod'

/**
 * 設定檔裡所有 id 的共同規則：小寫英文開頭，只能有小寫英文、數字與連字號。
 * 用英文 id 是為了當成容器名稱、資料夾名稱、網址的一部分都安全；畫面上顯示 name。
 */
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,62}$/

export const idSchema = z.string().regex(ID_PATTERN, {
  error: 'id 只能用小寫英文、數字與連字號，且要以英文字母開頭（最長 63 字）',
})

export const nameSchema = z.string().trim().min(1, { error: '名稱不能是空的' }).max(60, {
  error: '名稱最長 60 字',
})

/** 設定檔格式版本；格式有不相容的改動時加一，載入器才能提示要轉換。 */
export const SCHEMA_VERSION = 1 as const

export const schemaVersionSchema = z.literal(SCHEMA_VERSION, {
  error: `schemaVersion 必須是 ${SCHEMA_VERSION}`,
})
