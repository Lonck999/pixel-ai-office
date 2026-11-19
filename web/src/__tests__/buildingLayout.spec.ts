import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AssetPack } from '../office/assetPack'
import { validateAssetPack } from '../office/assetPack'
import {
  BUILDING_ROLES,
  asBuildingPack,
  buildingSprite,
  validateBuildingPack,
} from '../building/buildingPack'
import {
  buildingZoom,
  computeBuildingLayout,
  hitTestFloor,
  DEFAULT_LAYOUT_OPTIONS,
} from '../building/layout'
import { fitText, hashId } from '../building/renderer'

// 大樓版面與大樓素材（#67）

const M = { cellWidth: 16, floorHeight: 24, roofHeight: 16, groundHeight: 16 }

function floors(n: number, windows = 11): Array<{ companyId: string; windows: number }> {
  return Array.from({ length: n }, (_, i) => ({ companyId: `c${i + 1}`, windows }))
}

describe('大樓版面', () => {
  it('一層：寬高、屋頂、大廳、人行道、馬路的位置', () => {
    const l = computeBuildingLayout(floors(1), M)
    const o = DEFAULT_LAYOUT_OPTIONS
    expect(l.windowCells).toBe(11)
    expect(l.buildingW).toBe((1 + o.plateCells + 11 + 1) * 16)
    expect(l.width).toBe(o.marginLeft + l.buildingW + o.indicatorWidth)
    expect(l.roofY).toBe(o.skyHeight)
    expect(l.floorsTop).toBe(o.skyHeight + 16)
    expect(l.lobbyY).toBe(l.floorsTop + 24)
    expect(l.sidewalkY).toBe(l.lobbyY + 24)
    expect(l.streetY).toBe(l.sidewalkY + 16)
    expect(l.height).toBe(l.streetY + 16)
    expect(l.floors[0]).toMatchObject({ companyId: 'c1', level: 1, y: l.floorsTop, h: 24 })
  })

  it('N 層：1 樓在最下面、越後面越高，樓層之間不重疊', () => {
    for (const n of [1, 3, 15]) {
      const l = computeBuildingLayout(floors(n), M)
      expect(l.floors).toHaveLength(n)
      expect(l.floors[0]!.y + 24).toBe(l.lobbyY)
      expect(l.floors[n - 1]!.y).toBe(l.floorsTop)
      for (let i = 1; i < n; i++) expect(l.floors[i]!.y).toBe(l.floors[i - 1]!.y - 24)
      expect(l.floors.map((f) => f.level)).toEqual(Array.from({ length: n }, (_, i) => i + 1))
      expect(l.height).toBe(DEFAULT_LAYOUT_OPTIONS.skyHeight + 16 + n * 24 + 24 + 32)
    }
  })

  it('一個 agent 一扇窗；寬度取最多 agent 的那層，至少 6 格', () => {
    const l = computeBuildingLayout(
      [
        { companyId: 'a', windows: 2 },
        { companyId: 'b', windows: 13 },
      ],
      M,
    )
    expect(l.windowCells).toBe(13)
    expect(l.floors[0]!.windowXs).toHaveLength(2)
    expect(l.floors[1]!.windowXs).toHaveLength(13)
    const f = l.floors[1]!
    expect(f.windowXs[0]).toBe(f.plateX + f.plateW)
    expect(f.windowXs[1]! - f.windowXs[0]!).toBe(16)
    // 最後一扇窗的右邊就是右柱子
    expect(f.windowXs[f.windowXs.length - 1]! + 16).toBe(f.x + f.w - 16)
    expect(computeBuildingLayout([{ companyId: 'a', windows: 1 }], M).windowCells).toBe(6)
  })

  it('沒有公司：只有屋頂、大廳與地面', () => {
    const l = computeBuildingLayout([], M)
    expect(l.floors).toEqual([])
    expect(l.lobbyY).toBe(l.floorsTop)
  })

  it('點擊位置對應到樓層（含右邊標示區），其他地方回 null', () => {
    const l = computeBuildingLayout(floors(3), M)
    const top = l.floors[2]!
    expect(hitTestFloor(l, top.x + 5, top.y + 1)?.companyId).toBe('c3')
    expect(hitTestFloor(l, top.indicatorX + 10, l.floors[0]!.y + 23)?.companyId).toBe('c1')
    expect(hitTestFloor(l, 2, top.y + 5)).toBeNull() // 左邊留白
    expect(hitTestFloor(l, top.x + 5, l.roofY + 2)).toBeNull() // 屋頂
    expect(hitTestFloor(l, top.x + 5, l.lobbyY + 2)).toBeNull() // 大廳
  })

  it('放大倍數：放得下就放大；樓層多時不小於 2 倍（改成捲動）；手機寬度優先', () => {
    const three = computeBuildingLayout(floors(3), M) // 328×188
    expect(buildingZoom(1000, 800, 1, three)).toBe(3)
    expect(buildingZoom(1000, 800, 2, three)).toBe(6)
    const many = computeBuildingLayout(floors(15), M) // 高 476
    // 高度只有 600：1 倍才放得下，但最少 2 倍 → 上下捲動
    expect(buildingZoom(1000, 600, 1, many)).toBe(2)
    // 手機 390 寬、DPR 3：寬度只放得下 3 個裝置像素（= 1 CSS 倍）
    expect(buildingZoom(390, 1e6, 3, many)).toBe(3)
    // 很寬很高也不超過 4 倍
    expect(buildingZoom(5000, 5000, 1, three)).toBe(4)
  })
})

describe('大樓素材（pack.json 的 building 區塊）', () => {
  const publicDir = join(process.cwd(), 'public') + '/'
  const pack = JSON.parse(
    readFileSync(`${publicDir}assets/packs/default/pack.json`, 'utf8'),
  ) as AssetPack

  it('預設素材包有全部大樓角色，sprite 都在圖檔範圍內', () => {
    expect(validateBuildingPack(pack)).toEqual([])
    const images = pack.images
    const sizes = Object.fromEntries(
      Object.entries(images).map(([k, p]) => {
        const buf = readFileSync(`${publicDir}assets/packs/default/${p}`)
        return [k, { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }]
      }),
    )
    expect(validateAssetPack(pack, sizes)).toEqual([])
    const b = asBuildingPack(pack)
    for (const role of BUILDING_ROLES) expect(buildingSprite(b, role).w).toBeGreaterThan(0)
    // 窗戶與外牆一樣寬、一樣高（一格一層）
    for (const role of [
      'facade',
      'windowOff',
      'windowLit',
      'windowSoft',
      'windowBlinds',
    ] as const) {
      expect(buildingSprite(b, role)).toMatchObject({ w: 16, h: 24 })
    }
    // 亮燈有兩格（人影動）；變化款取餘數
    expect(buildingSprite(b, 'windowLit', 3)).toEqual(buildingSprite(b, 'windowLit', 1))
  })

  it('缺 building 區塊、缺角色、指到不存在的 sprite → 中文錯誤', () => {
    const { building: _b, ...noBuilding } = pack as AssetPack & { building: unknown }
    void _b
    expect(validateBuildingPack(noBuilding as AssetPack)[0]?.message).toContain('沒有 building')
    const broken = JSON.parse(JSON.stringify(pack)) as AssetPack & {
      building: { roles: Record<string, string[]>; floorHeight: unknown }
    }
    delete broken.building.roles.windowLit
    broken.building.roles.alert = ['nope']
    broken.building.floorHeight = 0
    const issues = validateBuildingPack(broken)
    expect(issues.map((i) => i.path)).toEqual(
      expect.arrayContaining([
        'building.floorHeight',
        'building.roles.windowLit',
        'building.roles.alert[0]',
      ]),
    )
    expect(() => asBuildingPack(broken)).toThrow(/大樓素材有 3 個問題/)
  })
})

describe('繪圖小工具', () => {
  it('公司名太長就截斷加…', () => {
    const ctx = { measureText: (s: string) => ({ width: s.length * 10 }) as TextMetrics }
    expect(fitText(ctx, '甲公司', 100)).toBe('甲公司')
    expect(fitText(ctx, '一二三四五六七八九十十一', 60)).toBe('一二三四五…')
  })

  it('hashId 穩定', () => {
    expect(hashId('acme')).toBe(hashId('acme'))
    expect(hashId('acme')).not.toBe(hashId('beta'))
  })
})
