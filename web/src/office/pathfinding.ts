/**
 * 格子上的 A* 尋路（上下左右四個方向，每步成本 1）。
 * 參考 Pixel Agents 的作法：角色只走在格子上，家具與牆是不能走的格子。
 */

export interface Grid {
  width: number
  height: number
  /** 1 = 可以走 */
  walkable: Uint8Array
}

export interface Point {
  x: number
  y: number
}

/** 最小堆積（依 f 值） */
class MinHeap {
  private readonly items: number[] = []
  private readonly score: Float64Array
  constructor(size: number) {
    this.score = new Float64Array(size)
  }
  get size(): number {
    return this.items.length
  }
  push(node: number, f: number): void {
    this.score[node] = f
    const a = this.items
    a.push(node)
    let i = a.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.score[a[p]!]! <= this.score[a[i]!]!) break
      ;[a[p], a[i]] = [a[i]!, a[p]!]
      i = p
    }
  }
  pop(): number {
    const a = this.items
    const top = a[0]!
    const last = a.pop()!
    if (a.length > 0) {
      a[0] = last
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let m = i
        if (l < a.length && this.score[a[l]!]! < this.score[a[m]!]!) m = l
        if (r < a.length && this.score[a[r]!]! < this.score[a[m]!]!) m = r
        if (m === i) break
        ;[a[m], a[i]] = [a[i]!, a[m]!]
        i = m
      }
    }
    return top
  }
}

const DIRS: ReadonlyArray<readonly [number, number]> = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
]

/**
 * 從 start 走到 goal 的路線（不含起點，含終點）；走不到回傳 null。
 * 起點本身不能走也沒關係（例如角色剛好站在被擋住的格子上），終點一定要能走。
 */
export function findPath(grid: Grid, start: Point, goal: Point): Point[] | null {
  const { width, height, walkable } = grid
  const inside = (p: Point): boolean => p.x >= 0 && p.y >= 0 && p.x < width && p.y < height
  if (!inside(start) || !inside(goal)) return null
  const s = start.y * width + start.x
  const g = goal.y * width + goal.x
  if (s === g) return []
  if (walkable[g] !== 1) return null

  const n = width * height
  const gScore = new Float64Array(n).fill(Infinity)
  const came = new Int32Array(n).fill(-1)
  const closed = new Uint8Array(n)
  const heap = new MinHeap(n)
  const h = (i: number): number =>
    Math.abs((i % width) - goal.x) + Math.abs(Math.floor(i / width) - goal.y)
  gScore[s] = 0
  heap.push(s, h(s))
  while (heap.size > 0) {
    const cur = heap.pop()
    if (cur === g) break
    if (closed[cur]) continue
    closed[cur] = 1
    const cx = cur % width
    const cy = (cur - cx) / width
    for (const [dx, dy] of DIRS) {
      const nx = cx + dx
      const ny = cy + dy
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
      const ni = ny * width + nx
      if (walkable[ni] !== 1 || closed[ni]) continue
      const tentative = gScore[cur]! + 1
      if (tentative < gScore[ni]!) {
        gScore[ni] = tentative
        came[ni] = cur
        heap.push(ni, tentative + h(ni))
      }
    }
  }
  if (came[g] === -1) return null
  const path: Point[] = []
  for (let i = g; i !== s; i = came[i]!) path.push({ x: i % width, y: Math.floor(i / width) })
  return path.reverse()
}

/** 從 start 走得到的所有格子（測試與找閒晃點用） */
export function reachable(grid: Grid, start: Point): Uint8Array {
  const { width, height, walkable } = grid
  const seen = new Uint8Array(width * height)
  const queue = [start.y * width + start.x]
  seen[queue[0]!] = 1
  while (queue.length) {
    const cur = queue.pop()!
    const cx = cur % width
    const cy = (cur - cx) / width
    for (const [dx, dy] of DIRS) {
      const nx = cx + dx
      const ny = cy + dy
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
      const ni = ny * width + nx
      if (walkable[ni] !== 1 || seen[ni]) continue
      seen[ni] = 1
      queue.push(ni)
    }
  }
  return seen
}
