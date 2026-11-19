import type { AssetPack, SpriteRect } from '@/office/assetPack'

/**
 * 大樓總覽（#67）用的素材：寫在同一個素材包（pack.json）的 `building` 區塊。
 * 跟辦公室一樣，畫面程式只認「角色（roles）」名稱，素材包把角色對應到 sprites 裡的哪一塊，
 * 所以換一套大樓外觀只要改 pack.json 與圖檔，不用改程式。格式說明見 docs/10_大樓總覽說明.md。
 */

/** 大樓畫面會用到的角色；素材包每個都要有（可以多個 sprite：變化款或動畫格） */
export const BUILDING_ROLES = [
  'facade',
  'pillarLeft',
  'pillarRight',
  'windowOff',
  'windowLit',
  'windowSoft',
  'windowBlinds',
  'lobby',
  'lobbyDoor',
  'lobbyPillarLeft',
  'lobbyPillarRight',
  'signLeft',
  'signMid',
  'signRight',
  'roofLeft',
  'roofMid',
  'roofRight',
  'roofProps',
  'sidewalk',
  'street',
  'streetLine',
  'streetProps',
  'alert',
  'pauseIcon',
  'priorityIcon',
  'queueIcon',
  'cloud',
] as const
export type BuildingRole = (typeof BUILDING_ROLES)[number]

export interface BuildingSpec {
  /** 外牆一格多寬（像素）；窗戶、招牌、柱子都是這個寬度 */
  cellWidth: number
  /** 一層樓多高（像素） */
  floorHeight: number
  roofHeight: number
  /** 人行道與馬路各多高 */
  groundHeight: number
  roles: Record<BuildingRole, string[]>
}

export type BuildingPack = AssetPack & { building: BuildingSpec }

export interface BuildingPackIssue {
  path: string
  message: string
}

function isInt(v: unknown, min = 1): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min
}

/** 檢查素材包的 building 區塊（sprite 範圍由 validateAssetPack 一起檢查）。空陣列表示沒問題 */
export function validateBuildingPack(pack: AssetPack): BuildingPackIssue[] {
  const issues: BuildingPackIssue[] = []
  const b = (pack as { building?: unknown }).building
  if (typeof b !== 'object' || b === null || Array.isArray(b)) {
    return [{ path: 'building', message: '素材包沒有 building 區塊（大樓總覽要用）' }]
  }
  const spec = b as Record<string, unknown>
  for (const k of ['cellWidth', 'floorHeight', 'roofHeight', 'groundHeight'] as const) {
    if (!isInt(spec[k])) issues.push({ path: `building.${k}`, message: '要是正整數（像素）' })
  }
  const roles = spec.roles
  if (typeof roles !== 'object' || roles === null) {
    issues.push({ path: 'building.roles', message: '要有 roles' })
    return issues
  }
  for (const role of BUILDING_ROLES) {
    const list = (roles as Record<string, unknown>)[role]
    if (!Array.isArray(list) || list.length === 0) {
      issues.push({
        path: `building.roles.${role}`,
        message: '缺少這個角色（至少要對應一個 sprite）',
      })
      continue
    }
    list.forEach((s, i) => {
      if (typeof s !== 'string' || !(s in pack.sprites)) {
        issues.push({
          path: `building.roles.${role}[${i}]`,
          message: `沒有這個 sprite「${String(s)}」`,
        })
      }
    })
  }
  return issues
}

/** 驗證過就當成 BuildingPack；有問題丟出中文錯誤 */
export function asBuildingPack(pack: AssetPack): BuildingPack {
  const issues = validateBuildingPack(pack)
  if (issues.length) {
    throw new Error(
      `素材包「${pack.id}」的大樓素材有 ${issues.length} 個問題：\n` +
        issues.map((i) => `- ${i.path}：${i.message}`).join('\n'),
    )
  }
  return pack as BuildingPack
}

/** 某個角色要用第幾個 sprite（variant 取餘數，任何整數都可以） */
export function buildingSprite(pack: BuildingPack, role: BuildingRole, variant = 0): SpriteRect {
  const list = pack.building.roles[role]
  const key = list[((variant % list.length) + list.length) % list.length]!
  return pack.sprites[key]!
}
