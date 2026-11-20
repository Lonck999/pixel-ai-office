import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { layoutFileSchema } from '@pixel-ai-office/shared'
import type { AgentStatus } from '@pixel-ai-office/shared'
import { computeViewport } from '../office/renderer'
import { buildScene, isWalkable } from '../office/scene'
import { OfficeWorld, seededRng } from '../office/world'
import type { RosterAgent } from '../office/world'

// 角色模擬（#66）：依狀態走到座位、轉椅子、閒晃、狀態中途改變不瞬移、貓

const scene = buildScene(
  layoutFileSchema.parse(
    JSON.parse(
      readFileSync(join(process.cwd(), '..', 'config', 'defaults', 'layout.json'), 'utf8'),
    ),
  ),
)

function st(agentId: string, departmentId: string, over: Partial<AgentStatus> = {}): AgentStatus {
  return {
    companyId: 'acme',
    departmentId,
    agentId,
    departmentName: departmentId,
    agentName: agentId,
    toolProfile: null,
    promptFile: null,
    sdkTools: [],
    state: 'idle',
    queuePosition: null,
    runId: null,
    activity: null,
    question: null,
    waitingFor: null,
    pausedReason: null,
    lastOutcome: null,
    updatedAt: '2026-11-19T00:00:00.000Z',
    ...over,
  }
}

const r = (s: AgentStatus): RosterAgent => ({
  status: s,
  name: s.agentName,
  departmentName: s.departmentName,
})

function run(world: OfficeWorld, seconds: number, onStep?: () => void): void {
  for (let t = 0; t < seconds; t += 1 / 60) {
    world.update(1 / 60)
    onStep?.()
  }
}

describe('OfficeWorld', () => {
  it('running 的人坐在自己的座位、面向桌子', () => {
    const w = new OfficeWorld(scene, { rng: seededRng(1) })
    w.sync([r(st('pm-1', 'pm', { state: 'running' }))])
    run(w, 1)
    const c = w.characters.get('pm-1')!
    expect(c.activity).toBe('seated')
    expect({ x: c.x, y: c.y }).toEqual({ x: 2, y: 4 })
    expect(c.dir).toBe('up')
  })

  it('#88／#92 預設 17 個 agent 都在格局指定給自己的座位工作，不會兩個人搶同一個位子', () => {
    const layout = JSON.parse(
      readFileSync(join(process.cwd(), '..', 'config', 'defaults', 'layout.json'), 'utf8'),
    ) as {
      zones: Array<{ department?: string; seats?: Array<{ x: number; y: number; agent?: string }> }>
    }
    const departments = JSON.parse(
      readFileSync(join(process.cwd(), '..', 'config', 'defaults', 'departments.json'), 'utf8'),
    ) as { departments: Array<{ id: string; agents: Array<{ id: string }> }> }
    const all = departments.departments.flatMap((d) => d.agents.map((a) => ({ d: d.id, a: a.id })))
    expect(all).toHaveLength(17)
    const reserved = new Map<string, { x: number; y: number }>()
    for (const z of layout.zones) {
      for (const s of z.seats ?? []) if (s.agent) reserved.set(s.agent, { x: s.x, y: s.y })
    }
    const w = new OfficeWorld(scene, { rng: seededRng(9) })
    w.sync(all.map(({ d, a }) => r(st(a, d, { state: 'running' }))))
    run(w, 1)
    const spots = new Set<string>()
    for (const { a } of all) {
      const c = w.characters.get(a)!
      expect({ a, activity: c.activity, x: c.x, y: c.y }).toEqual({
        a,
        activity: 'seated',
        ...reserved.get(a),
      })
      spots.add(`${c.x},${c.y}`)
    }
    expect(spots.size).toBe(17)
  })

  it('waiting_handoff 坐在椅子上轉圈：一段時間內四個方向都出現', () => {
    const w = new OfficeWorld(scene, { rng: seededRng(2) })
    w.sync([r(st('pm-1', 'pm', { state: 'waiting_handoff', waitingFor: 'planning' }))])
    const dirs = new Set<string>()
    run(w, 2, () => dirs.add(w.characters.get('pm-1')!.dir))
    expect(dirs).toEqual(new Set(['up', 'down', 'left', 'right']))
    expect(w.characters.get('pm-1')!.activity).toBe('seated')
  })

  it('idle 會離開座位去閒晃，只走可以走的格子', () => {
    const w = new OfficeWorld(scene, { rng: seededRng(3) })
    w.sync([r(st('pm-1', 'pm', { state: 'running' }))])
    run(w, 0.5)
    w.sync([r(st('pm-1', 'pm', { state: 'idle', updatedAt: '2026-11-19T00:00:01.000Z' }))])
    let left = false
    run(w, 25, () => {
      const c = w.characters.get('pm-1')!
      if (Math.abs(c.x - 2) + Math.abs(c.y - 4) > 3) left = true
      // 走在格子之間時，前後兩格都要能走
      expect(isWalkable(scene, Math.floor(c.x), Math.floor(c.y))).toBe(true)
      expect(isWalkable(scene, Math.ceil(c.x), Math.ceil(c.y))).toBe(true)
    })
    expect(left).toBe(true)
  })

  it('走到一半狀態改變：從目前位置接著走回座位，不會瞬移', () => {
    const w = new OfficeWorld(scene, { rng: seededRng(4) })
    w.sync([r(st('ui-ux-designer', 'design', { state: 'idle' }))])
    // 等它開始走
    run(w, 12)
    const c = w.characters.get('ui-ux-designer')!
    let guard = 0
    while (c.path.length < 3 && guard++ < 2000) w.update(1 / 60)
    expect(c.path.length).toBeGreaterThan(0)
    const before = { x: c.x, y: c.y }
    w.sync([
      r(
        st('ui-ux-designer', 'design', {
          state: 'running',
          updatedAt: '2026-11-19T00:01:00.000Z',
        }),
      ),
    ])
    expect({ x: c.x, y: c.y }).toEqual(before)
    let prev = { ...before }
    run(w, 15, () => {
      // 每格（1/60 秒）最多移動 3.2/60 格
      expect(Math.abs(c.x - prev.x) + Math.abs(c.y - prev.y)).toBeLessThanOrEqual(3.2 / 60 + 1e-6)
      prev = { x: c.x, y: c.y }
    })
    expect({ x: c.x, y: c.y, activity: c.activity }).toEqual({ x: 34, y: 4, activity: 'seated' })
  })

  it('agent 被移除時角色也消失；30 個 agent 跑得動', () => {
    const w = new OfficeWorld(scene, { rng: seededRng(5) })
    const states = [
      'running',
      'idle',
      'waiting_handoff',
      'waiting_user',
      'queued',
      'paused',
    ] as const
    const roster = Array.from({ length: 30 }, (_, i) =>
      r(st(`a${i}`, ['pm', 'design', 'review'][i % 3]!, { state: states[i % states.length] })),
    )
    w.sync(roster)
    expect(w.characters.size).toBe(30)
    const t0 = performance.now()
    run(w, 10)
    // 30 個角色模擬 600 格，應該遠低於 1 秒（只測模擬，不含繪圖）
    expect(performance.now() - t0).toBeLessThan(1000)
    w.sync(roster.slice(0, 10))
    expect(w.characters.size).toBe(10)
  })

  it('貓：會睡、會起來走動', () => {
    const w = new OfficeWorld(scene, { rng: seededRng(6) })
    const modes = new Set<string>()
    run(w, 90, () => modes.add(w.cat!.mode))
    expect(modes).toEqual(new Set(['sleep', 'walk', 'sit']))
  })

  it('閒置的人有時會去逗貓', () => {
    const w = new OfficeWorld(scene, { rng: seededRng(7) })
    w.sync(Array.from({ length: 6 }, (_, i) => r(st(`idle${i}`, 'pm', { state: 'idle' }))))
    let petting = false
    run(w, 240, () => {
      for (const c of w.characters.values()) if (c.activity === 'petting') petting = true
    })
    expect(petting).toBe(true)
  })

  it('點擊判定：點在角色身上選到它', () => {
    const w = new OfficeWorld(scene, { rng: seededRng(8) })
    w.sync([r(st('pm-1', 'pm', { state: 'running' }))])
    run(w, 0.5)
    expect(w.hitTest(2.5, 4.5)?.agentId).toBe('pm-1')
    expect(w.hitTest(2.5, 3.4)?.agentId).toBe('pm-1')
    expect(w.hitTest(10.5, 10.5)).toBeNull()
  })
})

describe('整數倍放大', () => {
  it('依容器寬高取整數倍；HiDPI 用裝置像素', () => {
    expect(computeViewport(1400, 800, 1, 656, 368)).toMatchObject({ zoom: 2, cssWidth: 1312 })
    const hidpi = computeViewport(1400, 800, 2, 656, 368)
    expect(hidpi.zoom).toBe(4)
    expect(hidpi.deviceWidth).toBe(2624)
    expect(hidpi.cssWidth).toBe(1312)
  })
  it('手機太窄：至少 1 個世界像素 = 1 個 CSS 像素（出現捲軸）', () => {
    const vp = computeViewport(390, 700, 3, 656, 368)
    expect(vp.zoom).toBe(3)
    expect(vp.cssWidth).toBe(656)
  })
})
