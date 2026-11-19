import type { AgentStatus } from '@pixel-ai-office/shared'
import type { Direction } from './assetPack'
import { behaviorFor } from './behavior'
import type { Behavior } from './behavior'
import { findPath } from './pathfinding'
import type { Point } from './pathfinding'
import { assignSeats, isWalkable, zoneWalkableTiles } from './scene'
import type { Poi, Scene, SeatSpot } from './scene'

/**
 * 辦公室的「遊戲狀態」：角色與貓的位置、路線、動作。跟 Vue 分開（不放進 reactive），
 * 每一格畫面呼叫 update(dt) 推進，再交給 renderer 畫。座標單位是格子，整數 = 格子中心。
 */

export type Rng = () => number

/** 可重現的亂數（測試用）；畫面用 Math.random */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function hashString(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

export type CharacterActivity = 'walking' | 'seated' | 'lingering' | 'petting' | 'standing'

export interface Character {
  agentId: string
  name: string
  departmentId: string
  departmentName: string
  /** 每層挑第幾個變化款（身體、衣服、頭髮……） */
  look: number[]
  x: number
  y: number
  dir: Direction
  path: Point[]
  activity: CharacterActivity
  behavior: Behavior
  status: AgentStatus
  seat: SeatSpot | null
  /** 沒有座位時站的位置 */
  home: Point
  /** 閒晃：現在佔用的閒晃點 */
  poi: Poi | null
  /** 閒晃：待到什麼時候（秒） */
  until: number
  /** 動畫時間（秒） */
  t: number
  /** 轉椅子的計時 */
  spinT: number
  /** 剛逗完貓，頭上冒愛心到這個時間 */
  heartUntil: number
}

export type CatMode = 'sleep' | 'walk' | 'sit'

export interface Cat {
  x: number
  y: number
  path: Point[]
  mode: CatMode
  facing: 'left' | 'right'
  until: number
  t: number
  /** 被誰逗（agent id） */
  pettedBy: string | null
}

export interface RosterAgent {
  status: AgentStatus
  name: string
  departmentName: string
}

const WALK_SPEED = 3.2 // 格／秒
const CAT_SPEED = 1.8
const SPIN_STEP = 0.16 // 轉椅子每個方向停留秒數
const SPIN_ORDER: Direction[] = ['down', 'left', 'up', 'right']

export interface WorldOptions {
  rng?: Rng
  /** 每層有幾個變化款（決定角色外觀）；預設身體 6、衣服 6、頭髮 8 */
  layerVariants?: number[]
  /** 部門 id → 部門順序（衣服顏色依部門） */
  departmentOrder?: string[]
}

export class OfficeWorld {
  readonly scene: Scene
  readonly characters = new Map<string, Character>()
  cat: Cat | null
  time = 0
  private readonly rng: Rng
  private readonly layerVariants: number[]
  private readonly departmentOrder: string[]
  private readonly claimed = new Set<Poi>()

  constructor(scene: Scene, options: WorldOptions = {}) {
    this.scene = scene
    this.rng = options.rng ?? Math.random
    this.layerVariants = options.layerVariants ?? [6, 6, 8]
    this.departmentOrder = options.departmentOrder ?? []
    this.cat = scene.catBed
      ? {
          x: scene.catBed.x,
          y: scene.catBed.y,
          path: [],
          mode: 'sleep',
          facing: 'right',
          until: 6 + this.rng() * 10,
          t: 0,
          pettedBy: null,
        }
      : null
  }

  /** 依 agent 清單新增／移除角色，並更新每個角色的狀態與行為 */
  sync(roster: RosterAgent[]): void {
    const seats = assignSeats(
      this.scene,
      roster.map((r) => ({ agentId: r.status.agentId, departmentId: r.status.departmentId })),
    )
    const keep = new Set(roster.map((r) => r.status.agentId))
    // 邊走訪邊刪除 Map 的項目是安全的
    for (const id of this.characters.keys()) {
      if (!keep.has(id)) {
        const c = this.characters.get(id)!
        if (c.poi) this.claimed.delete(c.poi)
        this.characters.delete(id)
      }
    }
    for (const r of roster) {
      const id = r.status.agentId
      const seat = seats.get(id) ?? null
      let c = this.characters.get(id)
      if (!c) {
        c = this.spawn(r, seat)
        this.characters.set(id, c)
      } else {
        c.name = r.name
        c.departmentName = r.departmentName
        c.seat = seat
        if (seat) c.home = { x: seat.x, y: seat.y }
      }
      this.setStatus(c, r.status)
    }
  }

  private spawn(r: RosterAgent, seat: SeatSpot | null): Character {
    const s = r.status
    const h = hashString(s.agentId)
    const deptIdx = Math.max(0, this.departmentOrder.indexOf(s.departmentId))
    const look = this.layerVariants.map((n, i) => (i === 1 ? deptIdx % n : (h >>> (i * 5)) % n))
    const home = seat
      ? { x: seat.x, y: seat.y }
      : (() => {
          const zone = this.scene.zones.find((z) => z.departmentId === s.departmentId)
          const tiles = zone ? zoneWalkableTiles(this.scene, zone.id) : []
          return tiles[h % Math.max(1, tiles.length)] ?? this.anyWalkable()
        })()
    const behavior = behaviorFor(s)
    const c: Character = {
      agentId: s.agentId,
      name: r.name,
      departmentId: s.departmentId,
      departmentName: r.departmentName,
      look,
      x: home.x,
      y: home.y,
      dir: seat?.facing ?? 'down',
      path: [],
      activity: seat ? 'seated' : 'standing',
      behavior,
      status: s,
      seat,
      home,
      poi: null,
      until: 0,
      t: this.rng() * 10,
      spinT: 0,
      heartUntil: 0,
    }
    // 一開始就閒置的人散在各個閒晃點，不要全部從座位出發
    if (behavior.goal === 'roam') {
      const poi = this.pickPoi(c)
      if (poi) {
        c.poi = poi
        this.claimed.add(poi)
        c.x = poi.x
        c.y = poi.y
        c.dir = poi.facing
        c.activity = 'lingering'
        c.until = this.time + 2 + this.rng() * 6
      }
    }
    return c
  }

  private anyWalkable(): Point {
    for (let y = 0; y < this.scene.height; y++) {
      for (let x = 0; x < this.scene.width; x++) if (isWalkable(this.scene, x, y)) return { x, y }
    }
    return { x: 0, y: 0 }
  }

  /** 狀態變了：換行為；走到一半的話，先走完這一格再改走新路線（不會瞬移） */
  setStatus(c: Character, status: AgentStatus): void {
    const prev = c.behavior
    c.status = status
    c.behavior = behaviorFor(status)
    if (prev.goal === c.behavior.goal && prev.kind === c.behavior.kind) return
    if (c.behavior.goal === 'seat') {
      if (c.poi) {
        this.claimed.delete(c.poi)
        c.poi = null
      }
      this.releaseCat(c)
      this.walkTo(c, c.home)
    } else {
      // 開始閒晃：先在座位待一下再起身
      c.until = this.time + 0.5 + this.rng() * 2
      // 走到一半：走完眼前這一格就停，接著開始閒晃
      if (c.path.length > 1) c.path = [c.path[0]!]
    }
  }

  private releaseCat(c: Character): void {
    if (this.cat && this.cat.pettedBy === c.agentId) {
      this.cat.pettedBy = null
      this.cat.until = this.time + 1
    }
  }

  /** 角色現在站的格子（走到一半時是下一格） */
  private nextTile(c: Character): Point {
    return c.path[0] ?? { x: Math.round(c.x), y: Math.round(c.y) }
  }

  walkTo(c: Character, target: Point): boolean {
    const from = this.nextTile(c)
    const rest = findPath(this.scene, from, target)
    if (!rest) return false
    c.path = c.path.length > 0 ? [c.path[0]!, ...rest] : rest
    c.activity = c.path.length ? 'walking' : c.activity
    if (!c.path.length) this.arrive(c)
    return true
  }

  private pickPoi(c: Character): Poi | null {
    const free = this.scene.pois.filter((p) => !this.claimed.has(p) && p !== c.poi)
    if (!free.length) return null
    return free[Math.floor(this.rng() * free.length)] ?? null
  }

  private arrive(c: Character): void {
    if (c.behavior.goal === 'seat') {
      const atHome = Math.round(c.x) === c.home.x && Math.round(c.y) === c.home.y
      c.activity = atHome && c.seat ? 'seated' : 'standing'
      if (c.seat && atHome) c.dir = c.seat.facing
      return
    }
    // 閒晃
    if (this.cat && this.cat.pettedBy === c.agentId) {
      c.activity = 'petting'
      c.dir = facingTowards(c, this.cat)
      c.until = this.time + 3 + this.rng() * 3
      this.cat.mode = 'sit'
      this.cat.path = []
      this.cat.facing = c.x < this.cat.x ? 'left' : 'right'
      this.cat.until = c.until + 0.5
      return
    }
    c.activity = 'lingering'
    if (c.poi) c.dir = c.poi.facing
    c.until = this.time + 3 + this.rng() * 6
  }

  /** 閒晃：下一個目的地（閒晃點，偶爾去逗貓） */
  private nextWander(c: Character): void {
    if (c.poi) {
      this.claimed.delete(c.poi)
      c.poi = null
    }
    this.releaseCat(c)
    const cat = this.cat
    if (cat && !cat.pettedBy && cat.path.length === 0 && this.rng() < 0.3) {
      const spot = this.besideCat(cat)
      if (spot && this.walkTo(c, spot)) {
        cat.pettedBy = c.agentId
        // 貓等人過來
        if (cat.mode === 'walk') cat.mode = 'sit'
        cat.until = this.time + 30
        return
      }
    }
    const poi = this.pickPoi(c)
    if (poi && this.walkTo(c, poi)) {
      c.poi = poi
      this.claimed.add(poi)
      return
    }
    // 沒有空的閒晃點：回座位待著
    this.walkTo(c, c.home)
    c.until = this.time + 4
  }

  private besideCat(cat: Cat): Point | null {
    const cx = Math.round(cat.x)
    const cy = Math.round(cat.y)
    const cands: Point[] = [
      { x: cx - 1, y: cy },
      { x: cx + 1, y: cy },
      { x: cx, y: cy + 1 },
      { x: cx, y: cy - 1 },
    ].filter((p) => isWalkable(this.scene, p.x, p.y))
    return cands[Math.floor(this.rng() * cands.length)] ?? null
  }

  update(dt: number): void {
    // 分頁切走很久再回來時 dt 會很大，限制一下避免角色穿牆般跳躍
    const step = Math.min(dt, 0.1)
    this.time += step
    for (const c of this.characters.values()) this.updateCharacter(c, step)
    if (this.cat) this.updateCat(this.cat, step)
  }

  private updateCharacter(c: Character, dt: number): void {
    c.t += dt * (c.activity === 'seated' ? c.behavior.speed : 1)
    if (c.path.length) {
      moveAlong(c, c.path, WALK_SPEED * dt, (d) => (c.dir = d))
      if (!c.path.length) this.arrive(c)
      return
    }
    if (c.activity === 'seated' && c.behavior.spin) {
      c.spinT += dt
      const i = Math.floor(c.spinT / SPIN_STEP) % SPIN_ORDER.length
      c.dir = SPIN_ORDER[i]!
    } else if (c.activity === 'seated' && c.seat) {
      c.dir = c.seat.facing
    }
    if (c.behavior.goal === 'roam' && this.time >= c.until) {
      if (c.activity === 'petting') c.heartUntil = this.time + 1.5
      this.nextWander(c)
    }
  }

  private updateCat(cat: Cat, dt: number): void {
    cat.t += dt
    if (cat.path.length) {
      moveAlong(cat, cat.path, CAT_SPEED * dt, (d) => {
        if (d === 'left' || d === 'right') cat.facing = d
      })
      if (!cat.path.length) {
        cat.mode = 'sit'
        cat.until = this.time + 2 + this.rng() * 4
      }
      return
    }
    if (cat.pettedBy) {
      // 有人要來逗貓：乖乖待著（如果那個人不見了就放開）
      const c = this.characters.get(cat.pettedBy)
      if (!c || c.behavior.goal !== 'roam') cat.pettedBy = null
      else return
    }
    if (this.time < cat.until) return
    const bed = this.scene.catBed
    const atBed = bed && Math.round(cat.x) === bed.x && Math.round(cat.y) === bed.y
    if (cat.mode === 'sit' && atBed) {
      cat.mode = 'sleep'
      cat.until = this.time + 10 + this.rng() * 15
      return
    }
    // 醒來或坐夠了：一半機率去附近晃，一半回窩睡
    const target = this.rng() < 0.55 || atBed ? this.catWanderTarget() : bed
    if (target) {
      const path = findPath(this.scene, { x: Math.round(cat.x), y: Math.round(cat.y) }, target)
      if (path && path.length) {
        cat.path = path
        cat.mode = 'walk'
        return
      }
    }
    cat.mode = atBed ? 'sleep' : 'sit'
    cat.until = this.time + 4
  }

  private catWanderTarget(): Point | null {
    const zones = this.scene.zones.filter((z) => z.kind !== 'department')
    const z = zones[Math.floor(this.rng() * zones.length)]
    if (!z) return null
    const tiles = zoneWalkableTiles(this.scene, z.id)
    return tiles[Math.floor(this.rng() * tiles.length)] ?? null
  }

  /** 世界座標（格；格子左上角 = 整數）落在哪個角色上；重疊時取畫在最前面（y 較大）的 */
  hitTest(tx: number, ty: number): Character | null {
    let best: Character | null = null
    for (const c of this.characters.values()) {
      // 角色大約 1 格寬、快 2 格高，腳在格子底部
      if (tx >= c.x + 0.1 && tx <= c.x + 0.9 && ty >= c.y - 0.9 && ty <= c.y + 1) {
        if (!best || c.y > best.y) best = c
      }
    }
    return best
  }
}

function moveAlong(
  m: { x: number; y: number },
  path: Point[],
  dist: number,
  onDir: (d: Direction) => void,
): void {
  let left = dist
  while (left > 0 && path.length) {
    const p = path[0]!
    const dx = p.x - m.x
    const dy = p.y - m.y
    const d = Math.abs(dx) + Math.abs(dy)
    if (Math.abs(dx) > 1e-6 || Math.abs(dy) > 1e-6) {
      onDir(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up')
    }
    if (d <= left) {
      m.x = p.x
      m.y = p.y
      path.shift()
      left -= d
    } else {
      m.x += (dx / d) * left
      m.y += (dy / d) * left
      left = 0
    }
  }
}

function facingTowards(from: Point, to: Point): Direction {
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 'right' : 'left'
  return dy >= 0 ? 'down' : 'up'
}
