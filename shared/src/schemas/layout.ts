import { z } from 'zod'
import { idSchema, nameSchema, schemaVersionSchema } from './common.ts'

/**
 * 樓層格局（一層樓一個開放空間）：以格子座標描述，畫面（#67）再依此繪製。
 * - department：部門區（掛部門名牌、桌子擺一起）
 * - pantry：茶水間（閒晃）
 * - meeting：會議桌（部門之間討論）
 * - catBed：貓窩（玩貓）
 */
export const ZONE_KINDS = ['department', 'pantry', 'meeting', 'catBed'] as const
export const SHARED_ZONE_KINDS = ['pantry', 'meeting', 'catBed'] as const

const coord = z.number().int().min(0, { error: '座標不能是負數' })
const size = z.number().int().min(1, { error: '寬高至少是 1 格' })

export const seatSchema = z
  .object({
    x: coord,
    y: coord,
    /** 坐這個位子的 agent id；不填表示空位 */
    agent: idSchema.optional(),
  })
  .strict()
export type Seat = z.infer<typeof seatSchema>

export const zoneSchema = z
  .object({
    id: idSchema,
    name: nameSchema,
    kind: z.enum(ZONE_KINDS, { error: `區域 kind 只能是 ${ZONE_KINDS.join('、')}` }),
    /** kind 為 department 時必填，對應部門 id */
    department: idSchema.optional(),
    x: coord,
    y: coord,
    w: size,
    h: size,
    seats: z.array(seatSchema).default([]),
  })
  .strict()
export type Zone = z.infer<typeof zoneSchema>

/** config/defaults/layout.json */
export const layoutFileSchema = z
  .object({
    schemaVersion: schemaVersionSchema,
    /** 一格幾個像素（畫面用） */
    tileSize: z.number().int().min(8).max(128).default(16),
    grid: z.object({ width: size, height: size }).strict(),
    zones: z.array(zoneSchema).min(1),
  })
  .strict()
export type LayoutFile = z.infer<typeof layoutFileSchema>
