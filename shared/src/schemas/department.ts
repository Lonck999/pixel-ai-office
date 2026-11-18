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
  })
  .strict()
export type AgentConfig = z.infer<typeof agentSchema>

export const departmentPermissionsSchema = z
  .object({
    /** 可以直接找使用者（第一版只有專案經理與需求部門） */
    canContactUser: z.boolean().default(false),
    /** 任何部門都能直接找它（技能部門） */
    reachableFromAnyDepartment: z.boolean().default(false),
    /** 每一關做完都交一份給它（文件部門） */
    receivesAllDeliverables: z.boolean().default(false),
    /** 可以合併進正式版本（第一版只有審查部門） */
    canMerge: z.boolean().default(false),
    /**
     * 負責需求文件（#64：需求部門）：每次交出的需求文件留版本紀錄；
     * 使用者中途改需求時由它更新需求文件
     */
    maintainsRequirements: z.boolean().default(false),
  })
  .strict()
export type DepartmentPermissions = z.infer<typeof departmentPermissionsSchema>

export const departmentSchema = z
  .object({
    id: idSchema,
    name: nameSchema,
    description: z.string().default(''),
    agents: z.array(agentSchema).min(1, { error: '每個部門至少要有一個 agent' }),
    /** 可用工具（佔位；#66「10 個部門」再定義實際工具名稱） */
    tools: z.array(z.string().trim().min(1)).default([]),
    permissions: departmentPermissionsSchema.default({
      canContactUser: false,
      reachableFromAnyDepartment: false,
      receivesAllDeliverables: false,
      canMerge: false,
      maintainsRequirements: false,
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
    deliverableFormats: z.array(deliverableFormatSchema).min(1),
    departments: z.array(departmentSchema).min(1, { error: '至少要有一個部門' }),
  })
  .strict()
export type DepartmentsFile = z.infer<typeof departmentsFileSchema>
