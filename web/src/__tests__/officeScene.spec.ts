import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { layoutFileSchema } from '@pixel-ai-office/shared'
import type { LayoutFile } from '@pixel-ai-office/shared'
import { findPath, reachable } from '../office/pathfinding'
import { assignSeats, buildScene, idx, isWalkable } from '../office/scene'
import type { Scene } from '../office/scene'

// 格局 → 場景、A* 尋路（#66）

function defaultLayout(): LayoutFile {
  const path = join(process.cwd(), '..', 'config', 'defaults', 'layout.json')
  return layoutFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

function grid(rows: string[]): { width: number; height: number; walkable: Uint8Array } {
  const width = rows[0]!.length
  const walkable = new Uint8Array(width * rows.length)
  rows.forEach((r, y) => [...r].forEach((ch, x) => (walkable[y * width + x] = ch === '#' ? 0 : 1)))
  return { width, height: rows.length, walkable }
}

describe('A* 尋路', () => {
  it('空地走最短路（曼哈頓距離），不含起點、含終點', () => {
    const g = grid(['.....', '.....', '.....'])
    const p = findPath(g, { x: 0, y: 0 }, { x: 4, y: 2 })!
    expect(p).toHaveLength(6)
    expect(p[p.length - 1]).toEqual({ x: 4, y: 2 })
    // 每步只走一格、上下左右
    let prev = { x: 0, y: 0 }
    for (const s of p) {
      expect(Math.abs(s.x - prev.x) + Math.abs(s.y - prev.y)).toBe(1)
      prev = s
    }
  })

  it('繞過牆，不會穿牆', () => {
    const g = grid(['..#..', '..#..', '.....'])
    const p = findPath(g, { x: 0, y: 0 }, { x: 4, y: 0 })!
    expect(p).not.toBeNull()
    for (const s of p) expect(g.walkable[s.y * g.width + s.x]).toBe(1)
    expect(p.some((s) => s.y === 2)).toBe(true)
  })

  it('走不到或終點是牆回傳 null；起點等於終點回傳空陣列', () => {
    const g = grid(['..#..', '..#..', '..#..'])
    expect(findPath(g, { x: 0, y: 0 }, { x: 4, y: 0 })).toBeNull()
    expect(findPath(g, { x: 0, y: 0 }, { x: 2, y: 0 })).toBeNull()
    expect(findPath(g, { x: 1, y: 1 }, { x: 1, y: 1 })).toEqual([])
    expect(findPath(g, { x: 0, y: 0 }, { x: 9, y: 9 })).toBeNull()
  })
})

describe('預設格局 → 場景', () => {
  const scene: Scene = buildScene(defaultLayout())

  it('大小、外牆、區域', () => {
    expect(scene.width).toBe(41)
    expect(scene.height).toBe(23)
    expect(scene.wall[idx(scene, 0, 0)]).toBe(true)
    expect(scene.wall[idx(scene, 40, 22)]).toBe(true)
    expect(scene.zones.filter((z) => z.kind === 'department')).toHaveLength(10)
    expect(scene.zones.map((z) => z.kind)).toEqual(
      expect.arrayContaining(['pantry', 'meeting', 'catBed']),
    )
    expect(scene.catBed).not.toBeNull()
  })

  it('每個座位都有桌子與螢幕，座位本身可以走', () => {
    expect(scene.seats).toHaveLength(31)
    for (const s of scene.seats) {
      expect(isWalkable(scene, s.x, s.y)).toBe(true)
      expect(
        scene.furniture.some((f) => f.blocks && f.x === s.monitor.x && f.y === s.monitor.y),
      ).toBe(true)
      expect(s.facing).toBe('up')
    }
    // layout.json 指定的 agent
    expect(scene.seats.find((s) => s.assignedAgent === 'tech-research')).toMatchObject({
      x: 28,
      y: 4,
    })
    // #92 優化工程師：開發部門同一排第 4 個座位（一樣面向上）
    expect(scene.seats.find((s) => s.assignedAgent === 'optimizer')).toMatchObject({
      x: 14,
      y: 11,
      facing: 'up',
    })
  })

  it('牆與擋路的家具都不能走', () => {
    const walkableWalls: string[] = []
    for (let y = 0; y < scene.height; y++) {
      for (let x = 0; x < scene.width; x++) {
        if (scene.wall[idx(scene, x, y)] && isWalkable(scene, x, y)) walkableWalls.push(`${x},${y}`)
      }
    }
    expect(walkableWalls).toEqual([])
    for (const f of scene.furniture) {
      expect(isWalkable(scene, f.x, f.y)).toBe(!f.blocks)
    }
  })

  it('從任何座位走得到每個座位、每個閒晃點與貓窩', () => {
    const first = scene.seats[0]!
    const seen = reachable(scene, first)
    for (const s of scene.seats) expect(seen[idx(scene, s.x, s.y)], `座位 ${s.x},${s.y}`).toBe(1)
    expect(scene.pois.length).toBeGreaterThanOrEqual(10)
    for (const p of scene.pois) expect(seen[idx(scene, p.x, p.y)], `閒晃點 ${p.x},${p.y}`).toBe(1)
    expect(seen[idx(scene, scene.catBed!.x, scene.catBed!.y)]).toBe(1)
    // 每種閒晃點都有
    expect(new Set(scene.pois.map((p) => p.kind))).toEqual(new Set(['pantry', 'meeting', 'catBed']))
  })

  it('實際走的路線不會經過牆或家具', () => {
    const targets = [...scene.seats, ...scene.pois]
    for (let i = 0; i < targets.length; i += 3) {
      const a = targets[i]!
      const b = targets[(i * 7 + 5) % targets.length]!
      const path = findPath(scene, a, b)
      expect(path, `${a.x},${a.y} → ${b.x},${b.y}`).not.toBeNull()
      for (const s of path!) expect(isWalkable(scene, s.x, s.y)).toBe(true)
    }
  })

  it('分配座位：layout 指定優先 → 同部門空位 → 任何空位', () => {
    const roster = [
      { agentId: 'pm-1', departmentId: 'pm' },
      { agentId: 'pm-2', departmentId: 'pm' },
      { agentId: 'tech-research', departmentId: 'research' },
      { agentId: 'new-dept-1', departmentId: 'security' },
    ]
    const seats = assignSeats(scene, roster)
    expect(seats.get('pm-1')).toMatchObject({ x: 2, y: 4 })
    expect(seats.get('pm-2')).toMatchObject({ departmentId: 'pm' })
    expect(seats.get('pm-2')!.index).not.toBe(seats.get('pm-1')!.index)
    expect(seats.get('tech-research')).toMatchObject({ x: 28, y: 4 })
    // 沒有自己部門的區：拿一個沒被 layout 指定的空位
    expect(seats.get('new-dept-1')!.assignedAgent).toBeNull()
  })

  it('30 個 agent 都有座位、不重複', () => {
    const depts = [
      'pm',
      'requirements',
      'planning',
      'research',
      'design',
      'skills',
      'development',
      'verification',
      'review',
      'documentation',
    ]
    const roster = Array.from({ length: 30 }, (_, i) => ({
      agentId: `a${i}`,
      departmentId: depts[i % depts.length]!,
    }))
    const seats = assignSeats(scene, roster)
    expect(seats.size).toBe(30)
    expect(new Set([...seats.values()].map((s) => s.index)).size).toBe(30)
  })

  it('自訂格局：區域貼在邊上、沒有座位也能組出場景', () => {
    const scene2 = buildScene(
      layoutFileSchema.parse({
        schemaVersion: 1,
        tileSize: 16,
        grid: { width: 12, height: 8 },
        zones: [
          {
            id: 'z1',
            name: '小部門',
            kind: 'department',
            department: 'pm',
            x: 0,
            y: 0,
            w: 6,
            h: 4,
            seats: [{ x: 1, y: 0, agent: 'pm-1' }],
          },
          { id: 'p', name: '茶水間', kind: 'pantry', x: 6, y: 0, w: 6, h: 8 },
        ],
      }),
    )
    // 座位在區域最上排：桌子放到下方、面向下
    expect(scene2.seats[0]).toMatchObject({ facing: 'down', monitor: { x: 1, y: 1 } })
    const seen = reachable(scene2, scene2.seats[0]!)
    for (const p of scene2.pois) expect(seen[idx(scene2, p.x, p.y)]).toBe(1)
  })
})
