import type { SpriteRect } from '@/office/assetPack'
import { makeCanvas } from '@/office/sprites'
import type { Ctx2D, ImageLike, LoadedPack } from '@/office/sprites'
import { buildingSprite } from './buildingPack'
import type { BuildingPack, BuildingRole } from './buildingPack'
import type { FloorSummary, WindowState } from './floorState'
import type { BuildingLayout, FloorRect } from './layout'

/**
 * 大樓的 Canvas 2D 繪圖，跟辦公室畫面（#66）同一套做法：
 * - 整數倍放大、關掉 imageSmoothing → 像素銳利、HiDPI 不糊
 * - 不會動的（天空、外牆、招牌底、屋頂、大廳、地面）先畫在離屏圖（靜態層），每格只貼一次
 * - 會動的（窗戶燈光、驚嘆號跳動、暫停、滑過的那層）每格重畫
 * - 字（公司名、樓層、排隊數）用裝置像素畫，不會被放大成鋸齒
 */

export interface DrawOptions {
  /** 秒（動畫用） */
  time: number
  hoverId: string | null
  /** 整棟大樓的名字（畫在屋頂） */
  title: string
}

const WINDOW_ROLE: Record<WindowState, BuildingRole> = {
  lit: 'windowLit',
  soft: 'windowSoft',
  off: 'windowOff',
  blinds: 'windowBlinds',
}

function blit(ctx: Ctx2D, img: ImageLike, r: SpriteRect, dx: number, dy: number): void {
  ctx.drawImage(img, r.x, r.y, r.w, r.h, dx, dy, r.w, r.h)
}

/** 依公司 id 算一個穩定的小整數（窗戶閃爍錯開、屋頂擺設） */
export function hashId(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return h
}

/** 靜態層：天空、雲、屋頂、每層外牆與柱子與招牌底、大廳、人行道、馬路 */
export function buildBuildingStatic(layout: BuildingLayout, loaded: LoadedPack): ImageLike {
  const pack = loaded.pack as BuildingPack
  const { images } = loaded
  const canvas = makeCanvas(layout.width, layout.height)
  const ctx = canvas.getContext('2d') as Ctx2D
  ctx.imageSmoothingEnabled = false
  const put = (role: BuildingRole, x: number, y: number, v = 0): void => {
    const r = buildingSprite(pack, role, v)
    blit(ctx, images[r.image]!, r, x, y)
  }
  const cell = layout.cell
  const cells = layout.buildingW / cell

  // 天空（上深下淺）
  const sky = ctx.createLinearGradient(0, 0, 0, layout.sidewalkY)
  sky.addColorStop(0, '#7fb6e6')
  sky.addColorStop(1, '#cfe6f5')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, layout.width, layout.sidewalkY)
  // 雲：一朵在屋頂上方，樓層多時中間再一朵（在大樓後面）
  put('cloud', layout.width - 40, 4)
  if (layout.floors.length >= 4) put('cloud', 2, layout.floorsTop + layout.floorHeight * 2)

  // 屋頂（矮牆）＋擺設
  for (let i = 0; i < cells; i++) {
    const role = i === 0 ? 'roofLeft' : i === cells - 1 ? 'roofRight' : 'roofMid'
    put(role, layout.buildingX + i * cell, layout.roofY)
  }
  put('roofProps', layout.buildingX + cell * 2, layout.roofY - 6, 0)
  put('roofProps', layout.buildingX + layout.buildingW - cell * 3, layout.roofY - 6, 1)

  // 每層：柱子、外牆、招牌底
  for (const f of layout.floors) {
    put('pillarLeft', f.x, f.y)
    for (let i = 1; i < cells - 1; i++) put('facade', f.x + i * cell, f.y)
    put('pillarRight', f.x + f.w - cell, f.y)
    for (let i = 0; i < layout.plateCells; i++) {
      const role = i === 0 ? 'signLeft' : i === layout.plateCells - 1 ? 'signRight' : 'signMid'
      put(role, f.plateX + i * cell, f.y)
    }
  }

  // 一樓大廳：大門在中間
  const door = Math.floor(cells / 2)
  for (let i = 0; i < cells; i++) {
    const role =
      i === 0
        ? 'lobbyPillarLeft'
        : i === cells - 1
          ? 'lobbyPillarRight'
          : i === door
            ? 'lobbyDoor'
            : 'lobby'
    put(role, layout.buildingX + i * cell, layout.lobbyY)
  }

  // 人行道、馬路
  for (let x = 0; x < layout.width; x += cell) {
    put('sidewalk', x, layout.sidewalkY)
    put((x / cell) % 3 === 1 ? 'streetLine' : 'street', x, layout.streetY)
  }
  // 人行道上的盆栽（Kenney，CC0）
  put('streetProps', 0, layout.sidewalkY - 10, 0)
  put('streetProps', layout.width - cell, layout.sidewalkY - 10, 1)
  return canvas as ImageLike
}

export class BuildingRenderer {
  private readonly loaded: LoadedPack
  private readonly pack: BuildingPack
  private staticLayer: ImageLike | null = null
  private staticFor: BuildingLayout | null = null

  constructor(loaded: LoadedPack) {
    this.loaded = loaded
    this.pack = loaded.pack as BuildingPack
  }

  private sprite(role: BuildingRole, v = 0): { img: ImageLike; r: SpriteRect } {
    const r = buildingSprite(this.pack, role, v)
    return { img: this.loaded.images[r.image]!, r }
  }

  draw(
    ctx: CanvasRenderingContext2D,
    layout: BuildingLayout,
    floors: Map<string, FloorSummary>,
    zoom: number,
    o: DrawOptions,
  ): void {
    if (this.staticFor !== layout) {
      this.staticLayer = buildBuildingStatic(layout, this.loaded)
      this.staticFor = layout
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.imageSmoothingEnabled = false
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
    ctx.setTransform(zoom, 0, 0, zoom, 0, 0)
    ctx.drawImage(this.staticLayer!, 0, 0)

    for (const rect of layout.floors) {
      const f = floors.get(rect.companyId)
      if (f) this.drawFloor(ctx, rect, f, o)
    }

    // 字：用裝置像素畫
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    this.drawTexts(ctx, layout, floors, zoom, o)
  }

  private drawFloor(ctx: Ctx2D, rect: FloorRect, f: FloorSummary, o: DrawOptions): void {
    const seed = hashId(f.companyId)
    // 窗戶：亮燈的每 0.6～1 秒換一格（人影動），各扇錯開
    rect.windowXs.forEach((x, i) => {
      const state = f.windows[i]?.state ?? 'off'
      const frame = state === 'lit' ? Math.floor(o.time * 1.4 + ((seed >> i) & 3) * 0.37) : 0
      const { img, r } = this.sprite(WINDOW_ROLE[state], frame)
      blit(ctx, img, r, x, rect.y)
    })
    // 暫停：整層蓋一層暗色
    if (f.pause) {
      ctx.fillStyle = f.pause === 'company' ? 'rgba(20, 24, 48, 0.45)' : 'rgba(20, 24, 48, 0.3)'
      ctx.fillRect(rect.x + 1, rect.y + 2, rect.w - 2, rect.h - 4)
    }
    // 滑過：亮框
    if (o.hoverId === f.companyId) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.18)'
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h)
      ctx.strokeStyle = '#ffe36b'
      ctx.lineWidth = 1
      ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1)
    }
    // 優先：招牌最左邊一顆星星（公司名往右讓位）
    if (f.priority) {
      const { img, r } = this.sprite('priorityIcon')
      blit(ctx, img, r, rect.plateX - 1, rect.y + 4)
    }
    // 右邊標示區：驚嘆號（跳動）、暫停、排隊沙漏
    let ix = rect.indicatorX + 1
    if (f.alert) {
      const bounce = Math.round(Math.abs(Math.sin(o.time * 5 + (seed % 7))) * 4)
      const { img, r } = this.sprite('alert', Math.floor(o.time * 2))
      blit(ctx, img, r, ix, rect.y + 6 - bounce)
      ix += 13
    }
    if (f.pause) {
      const { img, r } = this.sprite('pauseIcon')
      blit(ctx, img, r, ix, rect.y + 4)
      ix += 13
    }
    if (f.queued > 0 && !f.pause) {
      const { img, r } = this.sprite('queueIcon')
      blit(ctx, img, r, ix, rect.y + 4)
    }
  }

  private drawTexts(
    ctx: CanvasRenderingContext2D,
    layout: BuildingLayout,
    floors: Map<string, FloorSummary>,
    zoom: number,
    o: DrawOptions,
  ): void {
    const font = (px: number, bold = false): string =>
      `${bold ? 'bold ' : ''}${Math.max(9, Math.round(px))}px "Noto Sans TC", "Microsoft JhengHei", system-ui, sans-serif`
    ctx.textBaseline = 'middle'
    // 屋頂上的大樓名稱
    ctx.font = font(6 * zoom, true)
    ctx.textAlign = 'center'
    ctx.fillStyle = '#2b2d3a'
    ctx.fillText(
      o.title,
      (layout.buildingX + layout.buildingW / 2) * zoom,
      (layout.roofY + 6) * zoom,
      layout.buildingW * zoom * 0.5,
    )
    for (const rect of layout.floors) {
      const f = floors.get(rect.companyId)
      if (!f) continue
      const cy = (rect.y + 12) * zoom
      // 樓層號（左柱子上）
      ctx.font = font(5 * zoom, true)
      ctx.textAlign = 'center'
      ctx.fillStyle = '#4a4e69'
      ctx.fillText(`${rect.level}F`, (rect.x + layout.cell / 2) * zoom, cy, layout.cell * zoom - 2)
      // 公司名（招牌上；太長就截斷加…）
      ctx.font = font(5.5 * zoom, true)
      ctx.textAlign = 'left'
      ctx.fillStyle = f.priority ? '#ffe08a' : '#f4f1e8'
      const left = f.priority ? 12 : 3
      const maxW = (rect.plateW - left - 3) * zoom
      ctx.fillText(fitText(ctx, f.name, maxW), (rect.plateX + left) * zoom, cy)
      // 排隊人數（沙漏旁）
      if (f.queued > 0 && !f.pause) {
        const offset = (f.alert ? 13 : 0) + 12
        ctx.font = font(5 * zoom, true)
        ctx.fillStyle = '#2b2d3a'
        ctx.fillText(`${f.queued}`, (rect.indicatorX + 1 + offset) * zoom, cy)
      }
    }
    if (layout.floors.length === 0) {
      ctx.font = font(6 * zoom)
      ctx.textAlign = 'center'
      ctx.fillStyle = '#2b2d3a'
      ctx.fillText(
        '還沒有公司：按「開新公司」蓋第一層',
        (layout.width / 2) * zoom,
        (layout.floorsTop - 22) * zoom,
      )
    }
  }
}

/** 文字放不下就截斷加「…」 */
export function fitText(
  ctx: Pick<CanvasRenderingContext2D, 'measureText'>,
  text: string,
  maxWidth: number,
): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  let s = text
  while (s.length > 1 && ctx.measureText(`${s}…`).width > maxWidth) s = s.slice(0, -1)
  return `${s}…`
}
