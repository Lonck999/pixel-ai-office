import type { Direction, SpriteRect } from './assetPack'
import { characterAnimation, roleSprite } from './assetPack'
import { departmentColor } from './palette'
import type { Scene } from './scene'
import { CharacterSheetCache, makeCanvas } from './sprites'
import type { Ctx2D, ImageLike, LoadedPack } from './sprites'
import type { Cat, Character, OfficeWorld } from './world'

/**
 * Canvas 2D 繪圖。原則（參考 Pixel Agents）：
 * - 世界用「整數倍」放大（裝置像素），關掉 imageSmoothing → 像素銳利、HiDPI 也不糊
 * - 地板、牆、椅子這些不會動的先畫在一張離屏圖（靜態層），每格只貼一次
 * - 桌子、盆栽、角色、貓依 y 排序再畫（前面的蓋住後面的）
 * - 文字（名牌、區域名稱、泡泡裡的字）用裝置像素畫，字不會被放大成鋸齒
 */

export interface Viewport {
  /** 世界 1 像素 = 幾個裝置像素（整數） */
  zoom: number
  dpr: number
  /** canvas 實際像素 */
  deviceWidth: number
  deviceHeight: number
  /** canvas 的 CSS 尺寸 */
  cssWidth: number
  cssHeight: number
}

/**
 * 依可用寬高算整數倍放大（裝置像素）。最少「1 個世界像素 = 1 個 CSS 像素」，
 * 手機上放不下時容器會出現橫向捲軸，而不是把畫面縮到看不清楚。
 */
export function computeViewport(
  availCssWidth: number,
  availCssHeight: number,
  dpr: number,
  worldWidth: number,
  worldHeight: number,
): Viewport {
  const ratio = Math.max(1, dpr || 1)
  const availW = Math.max(1, availCssWidth) * ratio
  const availH = Math.max(1, availCssHeight) * ratio
  const fit = Math.floor(Math.min(availW / worldWidth, availH / worldHeight))
  const zoom = Math.max(1, Math.round(ratio), fit)
  const deviceWidth = worldWidth * zoom
  const deviceHeight = worldHeight * zoom
  return {
    zoom,
    dpr: ratio,
    deviceWidth,
    deviceHeight,
    cssWidth: deviceWidth / ratio,
    cssHeight: deviceHeight / ratio,
  }
}

function blit(ctx: Ctx2D, img: ImageLike, r: SpriteRect, dx: number, dy: number): void {
  ctx.drawImage(img, r.x, r.y, r.w, r.h, dx, dy, r.w, r.h)
}

/** 靜態層：地板（部門區加部門淡色）、牆、椅子、貓窩 */
export function buildStaticLayer(scene: Scene, loaded: LoadedPack): ImageLike {
  const ts = scene.tileSize
  const canvas = makeCanvas(scene.width * ts, scene.height * ts)
  const ctx = canvas.getContext('2d') as Ctx2D
  ctx.imageSmoothingEnabled = false
  const { pack, images } = loaded
  for (let y = 0; y < scene.height; y++) {
    for (let x = 0; x < scene.width; x++) {
      const i = y * scene.width + x
      if (scene.wall[i]) {
        // 最上排看到牆面，其他邊看到牆頂
        const below = y + 1 < scene.height && !scene.wall[i + scene.width]
        const r = roleSprite(pack, below && y === 0 ? 'wallFront' : 'wallTop')
        blit(ctx, images[r.image]!, r, x * ts, y * ts)
        continue
      }
      const role = scene.floor[i]
      if (role) {
        const r = roleSprite(pack, role, x + y)
        blit(ctx, images[r.image]!, r, x * ts, y * ts)
      }
    }
  }
  // 部門區：淡淡的部門顏色＋邊框
  for (const z of scene.zones) {
    if (z.kind !== 'department') continue
    ctx.globalAlpha = 0.14
    ctx.fillStyle = departmentColor(z.departmentId)
    ctx.fillRect(z.x * ts, z.y * ts, z.w * ts, z.h * ts)
    ctx.globalAlpha = 0.5
    ctx.strokeStyle = departmentColor(z.departmentId)
    ctx.lineWidth = 1
    ctx.strokeRect(z.x * ts + 0.5, z.y * ts + 0.5, z.w * ts - 1, z.h * ts - 1)
    ctx.globalAlpha = 1
  }
  for (const f of scene.furniture) {
    if (f.blocks) continue
    const r = roleSprite(pack, f.role, f.variant)
    blit(ctx, images[r.image]!, r, f.x * ts, f.y * ts)
  }
  return canvas as ImageLike
}

/** 效能統計（實機量測時從 window.__officeStats 讀） */
export interface OfficeStats {
  frames: number
  characters: number
  avgFrameMs: number
  p95FrameMs: number
  avgDrawMs: number
  maxDrawMs: number
  zoom: number
  dpr: number
}

export interface RenderOptions {
  hoverId: string | null
  selectedId: string | null
  /** 顯示幀時間（除錯） */
  stats?: { fps: number; frameMs: number; drawMs: number } | null
}

interface Drawable {
  y: number
  draw: () => void
}

const BUBBLE_COLORS = {
  alert: { bg: '#fff4c2', border: '#3a2a10', fg: '#d62d20' },
  waiting: { bg: '#ffffff', border: '#2b2d3a', fg: '#2b2d3a' },
  sleep: { bg: '#e2e6ff', border: '#2b2d3a', fg: '#4b55a8' },
} as const

export class OfficeRenderer {
  private readonly loaded: LoadedPack
  private readonly sheets: CharacterSheetCache
  private staticLayer: ImageLike | null = null
  private staticScene: Scene | null = null

  constructor(loaded: LoadedPack) {
    this.loaded = loaded
    this.sheets = new CharacterSheetCache(loaded)
  }

  draw(ctx: CanvasRenderingContext2D, world: OfficeWorld, vp: Viewport, opts: RenderOptions): void {
    const scene = world.scene
    if (this.staticScene !== scene) {
      this.staticLayer = buildStaticLayer(scene, this.loaded)
      this.staticScene = scene
    }
    const ts = scene.tileSize
    const { pack, images } = this.loaded
    const z = vp.zoom
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.imageSmoothingEnabled = false
    ctx.clearRect(0, 0, vp.deviceWidth, vp.deviceHeight)
    ctx.setTransform(z, 0, 0, z, 0, 0)
    ctx.drawImage(this.staticLayer!, 0, 0)

    // 依 y 排序：擋路的家具、螢幕、角色、貓
    const list: Drawable[] = []
    for (const f of scene.furniture) {
      if (!f.blocks) continue
      const r = roleSprite(pack, f.role, f.variant)
      list.push({ y: f.y, draw: () => blit(ctx, images[r.image]!, r, f.x * ts, f.y * ts) })
    }
    const seatOwner = new Map<number, Character>()
    for (const c of world.characters.values()) if (c.seat) seatOwner.set(c.seat.index, c)
    for (const s of scene.seats) {
      const owner = seatOwner.get(s.index)
      const on = !!owner && owner.behavior.screenOn
      const r = on
        ? roleSprite(pack, 'monitorOn', Math.floor(world.time * 3))
        : roleSprite(pack, 'monitorOff')
      // 螢幕放在桌子後緣（往上移半格），坐著的人頭才不會擋住
      list.push({
        y: s.monitor.y + 0.01,
        draw: () => blit(ctx, images[r.image]!, r, s.monitor.x * ts, s.monitor.y * ts - ts / 2),
      })
    }
    for (const c of world.characters.values()) {
      list.push({ y: c.y + 0.1, draw: () => this.drawCharacter(ctx, c, ts, world.time, opts) })
    }
    const cat = world.cat
    if (cat) list.push({ y: cat.y + 0.05, draw: () => this.drawCat(ctx, cat, ts) })
    list.sort((a, b) => a.y - b.y)
    for (const d of list) d.draw()

    // 泡泡（世界座標，像素風）
    for (const c of world.characters.values()) this.drawBubble(ctx, c, ts, world.time)

    // 文字層（裝置像素）
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    this.drawZoneLabels(ctx, scene, vp)
    for (const c of world.characters.values()) this.drawNameTag(ctx, c, ts, vp, opts)
    for (const c of world.characters.values()) this.drawBubbleText(ctx, c, ts, vp)
    if (opts.stats) {
      const s = opts.stats
      const text = `${s.fps.toFixed(0)} fps｜每格 ${s.frameMs.toFixed(1)} ms｜繪圖 ${s.drawMs.toFixed(2)} ms`
      ctx.font = `${Math.round(11 * vp.dpr)}px system-ui, sans-serif`
      const w = ctx.measureText(text).width + 8 * vp.dpr
      ctx.fillStyle = 'rgba(0,0,0,0.6)'
      ctx.fillRect(vp.deviceWidth - w - 4, 4, w, 18 * vp.dpr)
      ctx.fillStyle = '#fff'
      ctx.textBaseline = 'top'
      ctx.fillText(text, vp.deviceWidth - w, 7 * vp.dpr)
    }
  }

  /** 角色腳底在世界像素的位置 */
  static footOf(c: { x: number; y: number }, ts: number): { fx: number; fy: number } {
    return { fx: Math.round(c.x * ts + ts / 2), fy: Math.round(c.y * ts + ts - 2) }
  }

  private drawCharacter(
    ctx: CanvasRenderingContext2D,
    c: Character,
    ts: number,
    time: number,
    opts: RenderOptions,
  ): void {
    const spec = this.loaded.pack.characters
    const { fx, fy } = OfficeRenderer.footOf(c, ts)
    const seated = c.activity === 'seated'
    const animName = c.path.length
      ? 'walk'
      : seated
        ? c.behavior.spin
          ? 'sit'
          : c.behavior.seatedAnim
        : 'stand'
    const anim = characterAnimation(this.loaded.pack, animName)
    const strip = anim.directions[c.dir as Direction]
    const frame = Math.floor(c.t * anim.fps) % strip.count
    let dy = seated ? (anim.offsetY ?? 0) : 0
    if (anim.bob && Math.floor(c.t * anim.fps) % 2 === 1) dy -= anim.bob
    if (c.activity === 'petting' && Math.floor(time * 4) % 2 === 1) dy -= 1
    const x = fx - spec.anchor.x
    const y = fy - spec.anchor.y + dy

    // 選取／滑過：腳下的圈
    if (opts.selectedId === c.agentId || opts.hoverId === c.agentId) {
      ctx.fillStyle =
        opts.selectedId === c.agentId ? 'rgba(255,215,64,0.85)' : 'rgba(255,255,255,0.7)'
      ctx.fillRect(fx - 7, fy - 1, 14, 3)
      ctx.fillRect(fx - 5, fy - 2, 10, 5)
    }
    if (spec.shadow && !seated) {
      const s = spec.shadow
      blit(ctx, this.loaded.images[s.image]!, s, x, fy - spec.anchor.y)
    }
    const sheet = this.sheets.get(c.look, c.behavior.dim)
    ctx.drawImage(
      sheet,
      (strip.col + frame) * spec.frameWidth,
      strip.row * spec.frameHeight,
      spec.frameWidth,
      spec.frameHeight,
      x,
      y,
      spec.frameWidth,
      spec.frameHeight,
    )
    // 逗完貓的愛心
    if (time < c.heartUntil)
      heart(ctx, fx + 4, y + 2 - Math.floor((1.5 - (c.heartUntil - time)) * 6))
  }

  private drawCat(ctx: CanvasRenderingContext2D, cat: Cat, ts: number): void {
    const spec = this.loaded.pack.cat
    const a = spec.animations[cat.mode]
    const frame = Math.floor(cat.t * a.fps) % a.count
    const fx = Math.round(cat.x * ts + ts / 2)
    const fy = Math.round(cat.y * ts + ts - 2)
    const img = this.loaded.images[spec.image]!
    const sx = (a.col + frame) * spec.frameWidth
    const sy = a.row * spec.frameHeight
    const mirror = cat.facing !== spec.facing
    ctx.save()
    ctx.translate(fx, fy - spec.anchor.y)
    if (mirror) ctx.scale(-1, 1)
    ctx.drawImage(
      img,
      sx,
      sy,
      spec.frameWidth,
      spec.frameHeight,
      -spec.anchor.x,
      0,
      spec.frameWidth,
      spec.frameHeight,
    )
    ctx.restore()
    if (cat.mode === 'sleep') {
      // 小小的 z
      const k = Math.floor(cat.t * 1.5) % 3
      ctx.fillStyle = '#4b55a8'
      ctx.fillRect(fx + 5 + k, fy - 14 - k * 2, 3, 1)
      ctx.fillRect(fx + 6 + k, fy - 13 - k * 2, 1, 1)
      ctx.fillRect(fx + 5 + k, fy - 12 - k * 2, 3, 1)
    }
  }

  /** 頭上的泡泡位置（世界像素，泡泡左上角） */
  private bubbleBox(c: Character, ts: number): { bx: number; by: number; w: number; h: number } {
    const { fx, fy } = OfficeRenderer.footOf(c, ts)
    const spec = this.loaded.pack.characters
    const top = fy - spec.anchor.y + (c.activity === 'seated' ? -3 : 0)
    return { bx: fx - 5, by: top - 6, w: 11, h: 10 }
  }

  private drawBubble(ctx: CanvasRenderingContext2D, c: Character, ts: number, time: number): void {
    const kind = c.behavior.bubble
    if (!kind) return
    const col = BUBBLE_COLORS[kind]
    const { bx, by: by0, w, h } = this.bubbleBox(c, ts)
    // 驚嘆號會跳動，比較醒目
    const by = kind === 'alert' ? by0 - (Math.floor(time * 3) % 2) : by0
    ctx.fillStyle = col.border
    ctx.fillRect(bx + 1, by, w - 2, h)
    ctx.fillRect(bx, by + 1, w, h - 2)
    ctx.fillRect(bx + 4, by + h, 3, 1)
    ctx.fillRect(bx + 5, by + h + 1, 1, 1)
    ctx.fillStyle = col.bg
    ctx.fillRect(bx + 1, by + 1, w - 2, h - 2)
    ctx.fillStyle = col.fg
    if (kind === 'alert') {
      ctx.fillRect(bx + 5, by + 2, 1, 4)
      ctx.fillRect(bx + 4, by + 2, 3, 3)
      ctx.fillRect(bx + 5, by + 7, 1, 1)
    } else if (kind === 'waiting') {
      const n = Math.floor(time * 2) % 4
      for (let i = 0; i < 3; i++) if (i < n || n === 0) ctx.fillRect(bx + 2 + i * 3, by + 6, 1, 1)
    } else {
      // Z
      ctx.fillRect(bx + 3, by + 2, 5, 1)
      ctx.fillRect(bx + 6, by + 3, 1, 1)
      ctx.fillRect(bx + 5, by + 4, 1, 1)
      ctx.fillRect(bx + 4, by + 5, 1, 1)
      ctx.fillRect(bx + 3, by + 6, 5, 1)
    }
  }

  private drawBubbleText(
    ctx: CanvasRenderingContext2D,
    c: Character,
    ts: number,
    vp: Viewport,
  ): void {
    const text = c.behavior.bubbleText
    if (!text || !c.behavior.bubble) return
    const { bx, by, w } = this.bubbleBox(c, ts)
    const px = Math.max(9 * vp.dpr, 4 * vp.zoom)
    ctx.font = `bold ${Math.round(px)}px system-ui, sans-serif`
    ctx.textBaseline = 'middle'
    const x = (bx + w + 1) * vp.zoom
    const y = (by + 4) * vp.zoom
    const tw = ctx.measureText(text).width
    ctx.fillStyle = 'rgba(255,255,255,0.9)'
    ctx.fillRect(x - 2, y - px / 2 - 1, tw + 4, px + 2)
    ctx.fillStyle = '#2b2d3a'
    ctx.fillText(text, x, y)
  }

  private drawNameTag(
    ctx: CanvasRenderingContext2D,
    c: Character,
    ts: number,
    vp: Viewport,
    opts: RenderOptions,
  ): void {
    const { fx, fy } = OfficeRenderer.footOf(c, ts)
    const px = Math.max(9 * vp.dpr, Math.round(3.6 * vp.zoom))
    ctx.font = `${Math.round(px)}px system-ui, "Microsoft JhengHei", "Noto Sans TC", sans-serif`
    ctx.textBaseline = 'top'
    const text = c.name
    const tw = ctx.measureText(text).width
    const pad = Math.round(2 * vp.dpr)
    const x = Math.round(fx * vp.zoom - tw / 2 - pad)
    const y = Math.round((fy + 2) * vp.zoom)
    const color = departmentColor(c.departmentId)
    const strong = opts.hoverId === c.agentId || opts.selectedId === c.agentId
    ctx.globalAlpha = c.behavior.dim && !strong ? 0.7 : 1
    ctx.fillStyle = 'rgba(20,22,35,0.78)'
    ctx.fillRect(x, y, tw + pad * 2, px + pad * 2)
    ctx.fillStyle = color
    ctx.fillRect(x, y, Math.max(2, Math.round(vp.dpr * 2)), px + pad * 2)
    ctx.fillStyle = '#ffffff'
    ctx.fillText(text, x + pad + 1, y + pad)
    ctx.globalAlpha = 1
  }

  private drawZoneLabels(ctx: CanvasRenderingContext2D, scene: Scene, vp: Viewport): void {
    const ts = scene.tileSize
    const px = Math.max(10 * vp.dpr, Math.round(4.2 * vp.zoom))
    ctx.font = `bold ${Math.round(px)}px system-ui, "Microsoft JhengHei", "Noto Sans TC", sans-serif`
    ctx.textBaseline = 'top'
    for (const z of scene.zones) {
      const pad = Math.round(3 * vp.dpr)
      const x = z.x * ts * vp.zoom + pad
      const y = z.y * ts * vp.zoom + pad
      const tw = ctx.measureText(z.name).width
      ctx.fillStyle =
        z.kind === 'department' ? departmentColor(z.departmentId) : 'rgba(43,45,58,0.85)'
      ctx.globalAlpha = 0.92
      ctx.fillRect(x, y, tw + pad * 2, px + pad * 1.5)
      ctx.globalAlpha = 1
      ctx.fillStyle = '#ffffff'
      ctx.fillText(z.name, x + pad, y + pad * 0.75)
    }
  }
}

function heart(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.fillStyle = '#e84a6f'
  ctx.fillRect(x, y, 2, 2)
  ctx.fillRect(x + 3, y, 2, 2)
  ctx.fillRect(x, y + 1, 5, 2)
  ctx.fillRect(x + 1, y + 3, 3, 1)
  ctx.fillRect(x + 2, y + 4, 1, 1)
}
