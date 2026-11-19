import type { LayoutFile, Zone } from '@pixel-ai-office/shared'
import type { Direction, Role } from './assetPack'

/**
 * 從公司的 layout.json 組出辦公室場景：牆、地板、家具、座位、閒晃點、可走的格子。
 * 只看格局，不看素材；家具用「角色（role）」表示，畫的時候再查素材包。
 */

export type ZoneKind = Zone['kind']

export interface FurnitureItem {
  role: Role
  /** 同一角色有多個 sprite 時用第幾個 */
  variant: number
  x: number
  y: number
  /** 擋路（桌子、流理台、盆栽）；椅子不擋 */
  blocks: boolean
}

export interface SeatSpot {
  index: number
  x: number
  y: number
  /** 坐下時面向哪邊（桌子在那一邊） */
  facing: Direction
  zoneId: string
  departmentId: string | null
  /** layout.json 指定的 agent；空位是 null */
  assignedAgent: string | null
  /** 這個座位的螢幕放在哪一格（桌上） */
  monitor: { x: number; y: number }
}

export type PoiKind = 'pantry' | 'meeting' | 'catBed'

/** 閒晃時可以去待一下的點 */
export interface Poi {
  x: number
  y: number
  facing: Direction
  kind: PoiKind
  zoneId: string
}

export interface ZoneInfo {
  id: string
  name: string
  kind: ZoneKind
  departmentId: string | null
  x: number
  y: number
  w: number
  h: number
}

export interface Scene {
  width: number
  height: number
  tileSize: number
  /** 每格的地板角色；牆是 null */
  floor: Array<Role | null>
  /** 每格是不是牆 */
  wall: boolean[]
  /** 每格屬於哪個區域（zones 的索引，-1 表示走道） */
  zoneOf: Int16Array
  furniture: FurnitureItem[]
  seats: SeatSpot[]
  pois: Poi[]
  zones: ZoneInfo[]
  /** 1 = 可以走 */
  walkable: Uint8Array
  /** 貓窩的位置（貓睡覺的地方） */
  catBed: { x: number; y: number } | null
}

export function idx(scene: Pick<Scene, 'width'>, x: number, y: number): number {
  return y * scene.width + x
}

export function inBounds(scene: Pick<Scene, 'width' | 'height'>, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < scene.width && y < scene.height
}

export function isWalkable(scene: Scene, x: number, y: number): boolean {
  return inBounds(scene, x, y) && scene.walkable[idx(scene, x, y)] === 1
}

const FLOOR_ROLE: Record<ZoneKind, Role> = {
  department: 'floorDepartment',
  pantry: 'floorPantry',
  meeting: 'floorMeeting',
  catBed: 'floorCatBed',
}

export function buildScene(layout: LayoutFile): Scene {
  const { width, height } = layout.grid
  const n = width * height
  const floor: Array<Role | null> = Array.from({ length: n }, (): Role | null => 'floorCorridor')
  const wall: boolean[] = Array.from({ length: n }, () => false)
  const zoneOf = new Int16Array(n).fill(-1)
  const furniture: FurnitureItem[] = []
  const seats: SeatSpot[] = []
  const pois: Poi[] = []
  const occupied = new Set<number>()
  const key = (x: number, y: number): number => y * width + x

  const zones: ZoneInfo[] = layout.zones.map((z) => ({
    id: z.id,
    name: z.name,
    kind: z.kind,
    departmentId: z.department ?? null,
    x: z.x,
    y: z.y,
    w: Math.min(z.w, width - z.x),
    h: Math.min(z.h, height - z.y),
  }))

  zones.forEach((z, zi) => {
    for (let y = z.y; y < z.y + z.h; y++) {
      for (let x = z.x; x < z.x + z.w; x++) {
        zoneOf[key(x, y)] = zi
        floor[key(x, y)] = FLOOR_ROLE[z.kind]
      }
    }
  })

  // 外圍一圈是牆（被區域蓋到的格子不算）
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const edge = x === 0 || y === 0 || x === width - 1 || y === height - 1
      if (edge && zoneOf[key(x, y)] === -1) {
        wall[key(x, y)] = true
        floor[key(x, y)] = null
      }
    }
  }

  const free = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < width && y < height && !wall[key(x, y)] && !occupied.has(key(x, y))
  const put = (role: Role, x: number, y: number, blocks: boolean, variant = 0): void => {
    furniture.push({ role, variant, x, y, blocks })
    if (blocks) occupied.add(key(x, y))
  }
  const reserve = (x: number, y: number): void => {
    occupied.add(key(x, y))
  }

  /** 一排桌子：左、中、右（只有一格就用單人桌） */
  const deskRow = (x0: number, x1: number, y: number): void => {
    for (let x = x0; x <= x1; x++) {
      const role: Role =
        x0 === x1 ? 'deskSingle' : x === x0 ? 'deskLeft' : x === x1 ? 'deskRight' : 'deskMid'
      put(role, x, y, true)
    }
  }

  layout.zones.forEach((zone, zi) => {
    const z = zones[zi]!
    const inZone = (x: number, y: number): boolean =>
      x >= z.x && y >= z.y && x < z.x + z.w && y < z.y + z.h

    if (z.kind === 'department') {
      // 座位：桌子優先放在座位上方（人面向上、背對畫面），放不下就放下方
      const rows = new Map<number, number[]>()
      for (const s of zone.seats) {
        const up = inZone(s.x, s.y - 1)
        const deskY = up ? s.y - 1 : s.y + 1
        seats.push({
          index: seats.length,
          x: s.x,
          y: s.y,
          facing: up ? 'up' : 'down',
          zoneId: z.id,
          departmentId: z.departmentId,
          assignedAgent: s.agent ?? null,
          monitor: { x: s.x, y: deskY },
        })
        rows.set(deskY, [...(rows.get(deskY) ?? []), s.x])
        reserve(s.x, s.y)
      }
      for (const [y, xs] of rows) deskRow(Math.min(...xs), Math.max(...xs), y)
      for (const s of seats.filter((s) => s.zoneId === z.id)) {
        furniture.push({
          role: s.facing === 'up' ? 'chairFacingUp' : 'chairFacingDown',
          variant: 0,
          x: s.x,
          y: s.y,
          blocks: false,
        })
      }
      // 右上角放盆栽
      const px = z.x + z.w - 1
      if (free(px, z.y)) put('plant', px, z.y, true, zi)
    } else if (z.kind === 'pantry') {
      // 上排流理台：水槽、爐子、杯子……
      for (let x = z.x; x < z.x + z.w; x++) {
        const i = x - z.x
        if (i === 2) put('counterSink', x, z.y, true)
        else if (i === z.w - 2) put('stove', x, z.y, true)
        else if (i % 3 === 1) put('counterItems', x, z.y, true, i)
        else put('counter', x, z.y, true, i)
        if (z.h > 2 && i % 2 === 1) {
          pois.push({ x, y: z.y + 1, facing: 'up', kind: 'pantry', zoneId: z.id })
        }
      }
      // 中間一張小桌子（3×2），上下各一張椅子
      if (z.w >= 5 && z.h >= 6) {
        const tx = z.x + Math.floor((z.w - 3) / 2)
        const ty = z.y + 3
        put('tableTopLeft', tx, ty, true)
        put('tableTopMid', tx + 1, ty, true)
        put('tableTopRight', tx + 2, ty, true)
        put('tableBottomLeft', tx, ty + 1, true)
        put('tableBottomMid', tx + 1, ty + 1, true)
        put('tableBottomRight', tx + 2, ty + 1, true)
        for (const cx of [tx, tx + 2]) {
          furniture.push({ role: 'chairFacingDown', variant: 0, x: cx, y: ty - 1, blocks: false })
          pois.push({ x: cx, y: ty - 1, facing: 'down', kind: 'pantry', zoneId: z.id })
          if (ty + 2 < z.y + z.h) {
            furniture.push({ role: 'chairFacingUp', variant: 0, x: cx, y: ty + 2, blocks: false })
            pois.push({ x: cx, y: ty + 2, facing: 'up', kind: 'pantry', zoneId: z.id })
          }
        }
      }
      if (free(z.x, z.y + z.h - 1)) put('plant', z.x, z.y + z.h - 1, true, 1)
    } else if (z.kind === 'meeting') {
      // 長會議桌（2 列高），上下排椅子
      const margin = z.w >= 8 ? 3 : 1
      const x0 = z.x + margin
      const x1 = z.x + z.w - 1 - margin
      const ty = z.y + Math.max(1, Math.floor((z.h - 2) / 2))
      if (x1 > x0 && ty + 1 < z.y + z.h) {
        for (let x = x0; x <= x1; x++) {
          const pos = x === x0 ? 'Left' : x === x1 ? 'Right' : 'Mid'
          put(`tableTop${pos}` as Role, x, ty, true)
          put(`tableBottom${pos}` as Role, x, ty + 1, true)
        }
        for (let x = x0; x <= x1; x += 2) {
          if (ty - 1 >= z.y) {
            furniture.push({ role: 'chairFacingDown', variant: 0, x, y: ty - 1, blocks: false })
            pois.push({ x, y: ty - 1, facing: 'down', kind: 'meeting', zoneId: z.id })
          }
          if (ty + 2 < z.y + z.h) {
            furniture.push({ role: 'chairFacingUp', variant: 0, x, y: ty + 2, blocks: false })
            pois.push({ x, y: ty + 2, facing: 'up', kind: 'meeting', zoneId: z.id })
          }
        }
      }
      if (free(z.x, z.y)) put('plant', z.x, z.y, true, 0)
      if (free(z.x + z.w - 1, z.y)) put('plant', z.x + z.w - 1, z.y, true, 1)
    } else if (z.kind === 'catBed') {
      const bx = z.x + Math.floor(z.w / 2)
      const by = z.y + Math.floor(z.h / 2)
      // 貓窩不擋路（貓要能走進去睡）；人站在旁邊逗貓
      furniture.push({ role: 'catBed', variant: 0, x: bx, y: by, blocks: false })
      reserve(bx, by)
      const around: Array<[number, number, Direction]> = [
        [bx - 1, by, 'right'],
        [bx + 1, by, 'left'],
        [bx, by - 1, 'down'],
        [bx, by + 1, 'up'],
        [bx - 2, by + 1, 'right'],
        [bx + 2, by - 1, 'left'],
      ]
      for (const [x, y, facing] of around) {
        if (inZone(x, y)) pois.push({ x, y, facing, kind: 'catBed', zoneId: z.id })
      }
      if (free(z.x, z.y)) put('plant', z.x, z.y, true, 0)
      if (free(z.x + z.w - 1, z.y + z.h - 1)) put('plant', z.x + z.w - 1, z.y + z.h - 1, true, 1)
    }
  })

  const walkable = new Uint8Array(n)
  for (let i = 0; i < n; i++) walkable[i] = wall[i] ? 0 : 1
  for (const f of furniture) if (f.blocks) walkable[key(f.x, f.y)] = 0

  const catZone = zones.find((z) => z.kind === 'catBed')
  const bed = furniture.find((f) => f.role === 'catBed')
  return {
    width,
    height,
    tileSize: layout.tileSize,
    floor,
    wall,
    zoneOf,
    furniture,
    seats,
    pois,
    zones,
    walkable,
    catBed: bed ? { x: bed.x, y: bed.y } : catZone ? { x: catZone.x, y: catZone.y } : null,
  }
}

export interface RosterEntry {
  agentId: string
  departmentId: string
}

/**
 * 每個 agent 分配一個座位：layout.json 指定的位子優先 → 自己部門的空位 → 任何空位。
 * 位子不夠時沒有座位（回傳裡沒有這個 agent），畫面讓它站在部門區裡。
 */
export function assignSeats(scene: Scene, roster: RosterEntry[]): Map<string, SeatSpot> {
  const out = new Map<string, SeatSpot>()
  const taken = new Set<number>()
  const ids = new Set(roster.map((r) => r.agentId))
  for (const s of scene.seats) {
    if (s.assignedAgent && ids.has(s.assignedAgent) && !out.has(s.assignedAgent)) {
      out.set(s.assignedAgent, s)
      taken.add(s.index)
    }
  }
  // layout 指定給別人（不在名單上）的位子先保留，最後才拿來用
  const reservedForOthers = (s: SeatSpot): boolean => s.assignedAgent !== null
  const pick = (pred: (s: SeatSpot) => boolean): SeatSpot | undefined =>
    scene.seats.find((s) => !taken.has(s.index) && pred(s))
  for (const r of roster) {
    if (out.has(r.agentId)) continue
    const seat =
      pick((s) => s.departmentId === r.departmentId && !reservedForOthers(s)) ??
      pick((s) => s.departmentId === r.departmentId) ??
      pick((s) => !reservedForOthers(s)) ??
      pick(() => true)
    if (seat) {
      out.set(r.agentId, seat)
      taken.add(seat.index)
    }
  }
  return out
}

/** 某個部門區裡所有可以走的格子（沒有座位的 agent 站這裡） */
export function zoneWalkableTiles(scene: Scene, zoneId: string): Array<{ x: number; y: number }> {
  const zi = scene.zones.findIndex((z) => z.id === zoneId)
  const out: Array<{ x: number; y: number }> = []
  if (zi === -1) return out
  for (let y = 0; y < scene.height; y++) {
    for (let x = 0; x < scene.width; x++) {
      if (scene.zoneOf[idx(scene, x, y)] === zi && isWalkable(scene, x, y)) out.push({ x, y })
    }
  }
  return out
}
