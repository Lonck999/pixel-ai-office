import { z } from 'zod'
import { idSchema, nameSchema, schemaVersionSchema } from './common.ts'

/**
 * 流程圖的節點：
 * - start／end：流程起點與終點；end 可用 next 接到下一張流程圖
 * - department：某個部門（可指定部門裡的某個 agent）
 * - user：使用者回答問題（只有 canContactUser 的部門能連到這裡）
 * - userGate：使用者確認關卡，由公司設定 settingKey 決定要不要停下來等確認
 */
const labelSchema = z.string().trim().min(1, { error: '節點要有顯示名稱 label' })

export const flowNodeSchema = z.discriminatedUnion(
  'type',
  [
    z.object({ type: z.literal('start'), id: idSchema, label: labelSchema }).strict(),
    z
      .object({
        type: z.literal('end'),
        id: idSchema,
        label: labelSchema,
        /** 接到哪一張流程圖（flow id）；沒有就是整個流程結束 */
        next: idSchema.optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal('department'),
        id: idSchema,
        label: labelSchema,
        department: idSchema,
        /** 部門裡指定的 agent；不填表示整個部門 */
        agent: idSchema.optional(),
        /**
         * 工作項目（#64）：split = 這個節點把確認過的規劃書工作項目拆成一張張工作單，
         * 之後每個工作項目各自往下走；join = 等所有工作項目都走到這裡才做一次（例如完成報告）
         */
        workItems: z.enum(['split', 'join']).optional(),
        /**
         * 平台代辦（#96）：只能設在拆分節點（workItems=split）。把通過檢查的排程變成工作單、照角色派工
         * 是照資料做的事，平台自己做、不派這個部門的 agent（工作單一樣以這個部門的名義發出）
         */
        byPlatform: z.boolean().optional(),
        /**
         * 照工作項目找人（#88）：role = 找 workRoles 有這個工作項目 role 的 agent（可以跨部門，例如 ui-ux 給設計部門），
         * 而且工作項目的依賴（dependsOn）都合併進 main 才派；verifier = 在這個部門裡挑驗證的人
         * （verifiesRoles 有這個 role 的優先；案件不需要畫面時不挑 requiresUi 的 agent）
         */
        assign: z.enum(['role', 'verifier']).optional(),
        /** assign=role 時，工作項目沒寫 role（例如結案前使用者回報、文件對不上開的修正）用哪個角色 */
        defaultRole: idSchema.optional(),
        /**
         * 整體驗收（#94）：只能設在匯合節點（workItems=join）。所有工作項目都合併進 main 後，這個部門在
         * 主線工作樹跑完整測試、逐項檢查需求文件的驗收條件（交付格式 acceptance-report）；通過才交下一關
         * （完成報告），有不過的平台開修正工作項目、修好再驗一次
         */
        acceptance: z.boolean().optional(),
      })
      .strict(),
    z.object({ type: z.literal('user'), id: idSchema, label: labelSchema }).strict(),
    z
      .object({
        type: z.literal('userGate'),
        id: idSchema,
        label: labelSchema,
        /** 對應公司設定的布林值，例如 requireUserConfirmPlan；false 時自動視為「可以」 */
        settingKey: z.string().min(1),
      })
      .strict(),
  ],
  { error: '節點 type 只能是 start、end、department、user、userGate' },
)
export type FlowNode = z.infer<typeof flowNodeSchema>

/**
 * 邊的種類：
 * - handoff：做完交給下一關
 * - reject：退件（不過、有缺）
 * - query：發查詢單／詢問，對方做完交回（bidirectional）
 * - discuss：兩個部門來回討論（bidirectional）
 * - notify：通知（不等回覆，例如需求要有畫面時通知設計）
 * - approve／revise：使用者確認關卡的「可以」／「要改」
 */
export const EDGE_KINDS = [
  'handoff',
  'reject',
  'query',
  'discuss',
  'notify',
  'approve',
  'revise',
] as const
export const flowEdgeSchema = z
  .object({
    id: idSchema,
    from: idSchema,
    to: idSchema,
    kind: z.enum(EDGE_KINDS, { error: `邊的 kind 只能是 ${EDGE_KINDS.join('、')}` }),
    label: z.string().optional(),
    /** 雙向（查詢單、討論）：from 也會收到 to 的回覆 */
    bidirectional: z.boolean().default(false),
  })
  .strict()
export type FlowEdge = z.infer<typeof flowEdgeSchema>

export const flowSchema = z
  .object({
    id: idSchema,
    name: nameSchema,
    description: z.string().default(''),
    nodes: z.array(flowNodeSchema).min(2, { error: '流程至少要有起點與終點' }),
    edges: z.array(flowEdgeSchema).min(1, { error: '流程至少要有一條邊' }),
  })
  .strict()
export type FlowConfig = z.infer<typeof flowSchema>

/** config/defaults/flows.json */
export const flowsFileSchema = z
  .object({
    schemaVersion: schemaVersionSchema,
    /** 開案時從哪一張流程圖開始 */
    entryFlow: idSchema,
    flows: z.array(flowSchema).min(1, { error: '至少要有一張流程圖' }),
  })
  .strict()
export type FlowsFile = z.infer<typeof flowsFileSchema>
