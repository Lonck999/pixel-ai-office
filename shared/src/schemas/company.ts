import { z } from 'zod'
import { idSchema, nameSchema, schemaVersionSchema } from './common.ts'

/** 公司狀態：營運中／暫停（該層 agent 全停、不用額度）／封存（結束公司，資料保留、不再顯示） */
export const COMPANY_STATUSES = ['active', 'paused', 'archived'] as const
export const companyStatusSchema = z.enum(COMPANY_STATUSES, {
  error: `狀態只能是 ${COMPANY_STATUSES.join('、')}`,
})
export type CompanyStatus = z.infer<typeof companyStatusSchema>

/**
 * 退件太多次／卡太久時專案經理怎麼處理（#64）：
 * - ask-user：直接找使用者
 * - reassign-then-ask-user：部門裡有其他同職能（skill 標籤相同）的 agent 就先改派一次（全新對話、帶完整交接歷史），
 *   同一件事已經改派過、或沒有人可以改派，才找使用者
 */
export const ESCALATION_POLICIES = ['ask-user', 'reassign-then-ask-user'] as const
export type EscalationPolicy = (typeof ESCALATION_POLICIES)[number]

/**
 * 每家公司可以各自調整的設定。
 * 注意：「退件 3 次或卡住 30 分鐘就找使用者」是固定值，不放這裡（見 PLATFORM_RULES）。
 */
export const companySettingsSchema = z
  .object({
    /** 規劃書要不要先給使用者確認才開始做；預設每次確認 */
    requireUserConfirmPlan: z.boolean().default(true),
    /** 退件太多次／卡太久時：先改派再找使用者（預設），或直接找使用者 */
    escalationPolicy: z
      .enum(ESCALATION_POLICIES, {
        error: `escalationPolicy 只能是 ${ESCALATION_POLICIES.join('、')}`,
      })
      .default('reassign-then-ask-user'),
  })
  .strict()
export type CompanySettings = z.infer<typeof companySettingsSchema>

/** 流程裡「使用者確認關卡」可以引用的設定名稱（必須是布林值設定） */
export const GATE_SETTING_KEYS = ['requireUserConfirmPlan'] as const satisfies ReadonlyArray<
  keyof CompanySettings
>

/** 公司範本（config/defaults/company.json）：開新公司時以它為底 */
export const companyTemplateSchema = z
  .object({
    schemaVersion: schemaVersionSchema,
    templateId: idSchema,
    name: nameSchema,
    description: z.string().default(''),
    /** 樓層；null 表示開公司時自動排到最高樓層的上一層 */
    floor: z.number().int().min(1, { error: '樓層要從 1 開始' }).nullable().default(null),
    status: companyStatusSchema.default('active'),
    /** 優先公司：排隊時插隊到最前面 */
    priority: z.boolean().default(false),
    settings: companySettingsSchema.default({
      requireUserConfirmPlan: true,
      escalationPolicy: 'reassign-then-ask-user',
    }),
  })
  .strict()
export type CompanyTemplate = z.infer<typeof companyTemplateSchema>

/** 平台固定規則（不是每家公司的設定；使用者 2026-11-18 決定） */
export const PLATFORM_RULES = {
  /** 退件幾次就由專案經理找使用者 */
  maxRejectsBeforeEscalate: 3,
  /** 卡住幾分鐘就由專案經理找使用者（等使用者回覆不算卡住） */
  stuckMinutesBeforeEscalate: 30,
  /** 全平台同時在跑的 agent 上限（原型用） */
  maxConcurrentAgents: 3,
  /** Claude 額度剩下多少比例時全部暫停 */
  pauseWhenQuotaRemainingRatio: 0.2,
} as const
