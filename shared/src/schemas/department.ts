import { z } from 'zod'
import { idSchema, nameSchema, schemaVersionSchema } from './common.ts'

/** 部門之間交接一定要有的三段（agent 記憶不互通，只能靠交付內容） */
export const REQUIRED_HANDOFF_SECTIONS = ['做了什麼', '還缺什麼', '要注意什麼'] as const

export const deliverableFormatSchema = z
  .object({
    id: idSchema,
    name: nameSchema,
    /** 交付內容的段落標題；必須包含 REQUIRED_HANDOFF_SECTIONS */
    sections: z.array(z.string().trim().min(1)).min(1, { error: '至少要有一個段落' }),
  })
  .strict()
export type DeliverableFormat = z.infer<typeof deliverableFormatSchema>

/**
 * 工作說明檔的路徑（相對公司設定資料夾），一律放在 prompts/ 下、副檔名 .md，不能有 ..
 */
export const PROMPT_PATH_PATTERN = /^prompts\/(?!.*\.\.)[A-Za-z0-9_\-./]+\.md$/
export const promptPathSchema = z.string().regex(PROMPT_PATH_PATTERN, {
  error: '工作說明檔要寫成 prompts/<檔名>.md（只能用英文、數字、底線、連字號，不能有 ..）',
})

/**
 * 工具權限設定（#65）：對應 Claude Agent SDK 的 options（tools／allowedTools／disallowedTools／
 * permissionMode），加上平台自己的 PreToolUse hook 才能做到的限制（可寫路徑、Bash 指令白名單）。
 * 說明與官方文件出處見 docs/06_部門說明.md。
 */
export const SDK_PERMISSION_MODES = [
  'default',
  'dontAsk',
  'acceptEdits',
  'bypassPermissions',
  'plan',
] as const
export type SdkPermissionMode = (typeof SDK_PERMISSION_MODES)[number]

/** Bash 政策（hook 強制）：none = 不能用；any = 隨便用（只在公司容器裡）；allowlist = 只能用 allow 開頭的指令 */
export const BASH_POLICIES = ['none', 'any', 'allowlist'] as const
export type BashPolicy = (typeof BASH_POLICIES)[number]

/** SDK 內建工具名稱（@anthropic-ai/claude-agent-sdk 0.3.327 的 sdk-tools.d.ts；設定檔寫錯名稱會被擋） */
export const SDK_BUILTIN_TOOLS = [
  'Read',
  'Write',
  'Edit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'Bash',
  'WebSearch',
  'WebFetch',
  'TodoWrite',
  'Agent',
  'AskUserQuestion',
  'Skill',
  'ToolSearch',
  'Monitor',
] as const

export const toolProfileSchema = z
  .object({
    id: idSchema,
    name: nameSchema,
    description: z.string().default(''),
    /** SDK `tools`：agent 看得到的內建工具（其他工具不存在） */
    tools: z.array(z.enum(SDK_BUILTIN_TOOLS)).default([]),
    /** SDK `allowedTools`：不用問就核准的工具或規則（例如 Bash(git diff *)） */
    allowedTools: z.array(z.string().trim().min(1)).default([]),
    /** SDK `disallowedTools`：一律拒絕（任何權限模式都有效） */
    disallowedTools: z.array(z.string().trim().min(1)).default([]),
    /** SDK `permissionMode`；預設 dontAsk（沒核准的就拒絕，不會停下來問） */
    permissionMode: z.enum(SDK_PERMISSION_MODES).default('dontAsk'),
    /**
     * 可以寫入的路徑（hook 強制）：相對工作目錄的 glob，例如 `docs/**`；`**` = 工作目錄內都可以；
     * [] = 不能寫。工作目錄外一律不能寫
     */
    writePaths: z.array(z.string().trim().min(1)).default([]),
    /** Bash 政策（hook 強制） */
    bash: z
      .object({
        policy: z.enum(BASH_POLICIES).default('none'),
        /** policy=allowlist 時允許的指令開頭（例如 `git diff`）；不能串接（; && | 等） */
        allow: z.array(z.string().trim().min(1)).default([]),
        /** 任何政策下都擋的指令片段（例如 `git merge`、`git push`；空白會先正規化） */
        deny: z.array(z.string().trim().min(1)).default([]),
      })
      .strict()
      .default({ policy: 'none', allow: [], deny: [] }),
  })
  .strict()
export type ToolProfile = z.infer<typeof toolProfileSchema>

export const agentSchema = z
  .object({
    id: idSchema,
    name: nameSchema,
    /** 這個 agent 負責什麼（之後會變成它的工作說明開頭） */
    role: z.string().trim().min(1, { error: '要寫這個 agent 負責什麼' }),
    /**
     * 職能標籤（#64 改派）：同一個部門裡標籤相同的 agent 可以互相改派；
     * 沒寫就不會被改派、也不會改派給別人（例如資料蒐集部兩個 agent 做的事不同）
     */
    skill: idSchema.optional(),
    /** 這個 agent 自己的工作說明（部門裡有好幾種 agent 時用，例如資料蒐集部）；沒寫就用部門的 */
    prompt: promptPathSchema.optional(),
    /**
     * 這個 agent 自己的工具權限設定（#88：同一個部門裡角色不同，例如架構師只寫 docs/architecture/、
     * 排程規劃師只寫 docs/plans/）；沒寫就用部門的 toolProfile
     */
    toolProfile: idSchema.optional(),
    /** 這個 agent 自己的交付格式（#88：架構師交架構文件、排程規劃師交排程）；沒寫就用部門的 */
    deliverableFormat: idSchema.optional(),
    /**
     * 工作項目角色（#88）：排程裡 role 是這些值的工作項目，由這個 agent 做
     * （流程圖節點 assign=role 時照工作項目的 role 找人，可以跨部門，例如 ui-ux 交給設計部門）
     */
    workRoles: z.array(idSchema).optional(),
    /** 驗證哪些角色的工作項目（#88：流程圖節點 assign=verifier 時優先挑這個 agent） */
    verifiesRoles: z.array(idSchema).optional(),
    /** 只有案件需要畫面（needsUi）時才派給它（#88：設計師、畫面驗證員） */
    requiresUi: z.boolean().optional(),
  })
  .strict()
export type AgentConfig = z.infer<typeof agentSchema>

/** 這個 agent 用哪個工具權限設定（agent 自己的優先，沒有就用部門的） */
export function agentToolProfileId(
  dept: { toolProfile: string },
  agent: { toolProfile?: string | undefined } | undefined,
): string {
  return agent?.toolProfile ?? dept.toolProfile
}

/** 這個 agent 交出什麼格式（agent 自己的優先，沒有就用部門的） */
export function agentFormatId(
  dept: { deliverableFormat: string },
  agent: { deliverableFormat?: string | undefined } | undefined,
): string {
  return agent?.deliverableFormat ?? dept.deliverableFormat
}

export const departmentPermissionsSchema = z
  .object({
    /** 可以直接找使用者（第一版只有專案經理與需求部門） */
    canContactUser: z.boolean().default(false),
    /** 任何部門都能直接找它（技能部門） */
    reachableFromAnyDepartment: z.boolean().default(false),
    /** 每一關做完都交一份給它（文件部門） */
    receivesAllDeliverables: z.boolean().default(false),
    /**
     * 文件部門只在兩個時間點跑（#96）：架構文件（規劃書）核准後一次（記錄需求與架構）、
     * 所有工作項目都合併且整體驗收結束後、完成報告之前一次（最終交接文件、成品說明、檢查文件與實際有沒有對不上）。
     * false（舊設定）= 每一關交出都收一份副本、各跑一次。要跟 receivesAllDeliverables 一起設
     */
    documentsAtMilestones: z.boolean().default(false),
    /** 可以合併進正式版本（第一版只有審查部門） */
    canMerge: z.boolean().default(false),
    /**
     * 負責需求文件（#64：需求部門）：每次交出的需求文件留版本紀錄；
     * 使用者中途改需求時由它更新需求文件
     */
    maintainsRequirements: z.boolean().default(false),
    /** 審查技能部門交來的技能（#69：檢查危險或可疑的指令；預設是審查部門） */
    reviewsSkills: z.boolean().default(false),
    /** 驗證技能部門交來的技能（#69：照著實際做一次；預設是驗證部門） */
    verifiesSkills: z.boolean().default(false),
  })
  .strict()
export type DepartmentPermissions = z.infer<typeof departmentPermissionsSchema>

export const departmentSchema = z
  .object({
    id: idSchema,
    name: nameSchema,
    description: z.string().default(''),
    agents: z.array(agentSchema).min(1, { error: '每個部門至少要有一個 agent' }),
    /**
     * 平台層的能力標籤（給人看、給平台判斷，例如 user:message、query:research）；
     * 真正交給 Claude 的工具與權限在 toolProfile
     */
    tools: z.array(z.string().trim().min(1)).default([]),
    /** 工具權限設定（toolProfiles 的 id，#65） */
    toolProfile: idSchema,
    /** 部門的工作說明檔（#65） */
    prompt: promptPathSchema,
    permissions: departmentPermissionsSchema.default({
      canContactUser: false,
      reachableFromAnyDepartment: false,
      receivesAllDeliverables: false,
      documentsAtMilestones: false,
      canMerge: false,
      maintainsRequirements: false,
      reviewsSkills: false,
      verifiesSkills: false,
    }),
    /** 交出的格式，對應 deliverableFormats 的 id */
    deliverableFormat: idSchema,
  })
  .strict()
export type DepartmentConfig = z.infer<typeof departmentSchema>

/** config/defaults/departments.json */
export const departmentsFileSchema = z
  .object({
    schemaVersion: schemaVersionSchema,
    /** 所有 agent 共用的工作說明開頭（#65） */
    promptPreamble: promptPathSchema,
    toolProfiles: z.array(toolProfileSchema).min(1, { error: '至少要有一個工具權限設定' }),
    deliverableFormats: z.array(deliverableFormatSchema).min(1),
    departments: z.array(departmentSchema).min(1, { error: '至少要有一個部門' }),
  })
  .strict()
export type DepartmentsFile = z.infer<typeof departmentsFileSchema>
