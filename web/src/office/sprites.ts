import type { AssetPack, CharacterSpec } from './assetPack'
import { parseAssetPack, validateAssetPack } from './assetPack'

/**
 * 讀素材包（pack.json＋圖檔），以及把角色的各層（身體、衣服、頭髮）疊成一張圖快取起來。
 * 疊好的圖每種外觀只做一次，之後每格畫面只是 drawImage。
 */

export type ImageLike = CanvasImageSource & { width: number; height: number }

export interface LoadedPack {
  pack: AssetPack
  baseUrl: string
  images: Record<string, ImageLike>
}

/** 素材包清單（public/assets/packs/index.json） */
export interface PackIndex {
  default: string
  packs: Array<{ id: string; name: string; path: string }>
}

export const PACK_INDEX_URL = '/assets/packs/index.json'

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`圖檔讀不到：${url}`))
    img.src = url
  })
}

/** 讀素材包：先讀清單挑 id（沒指定用預設），再讀 pack.json 與所有圖檔，並檢查圖檔範圍 */
export async function loadAssetPack(packId?: string | null): Promise<LoadedPack> {
  const indexRes = await fetch(PACK_INDEX_URL)
  if (!indexRes.ok) throw new Error(`素材包清單讀不到（HTTP ${indexRes.status}）`)
  const index = (await indexRes.json()) as PackIndex
  const entry =
    index.packs.find((p) => p.id === packId) ?? index.packs.find((p) => p.id === index.default)
  if (!entry) throw new Error('素材包清單裡沒有預設素材包')
  const packUrl = new URL(entry.path, new URL(PACK_INDEX_URL, location.origin)).toString()
  const res = await fetch(packUrl)
  if (!res.ok) throw new Error(`素材包讀不到：${entry.path}（HTTP ${res.status}）`)
  const pack = parseAssetPack(await res.json())
  const baseUrl = packUrl.slice(0, packUrl.lastIndexOf('/') + 1)
  const entries = await Promise.all(
    Object.entries(pack.images).map(
      async ([k, path]) => [k, await loadImage(baseUrl + path)] as const,
    ),
  )
  const images = Object.fromEntries(entries) as Record<string, ImageLike>
  const sizes = Object.fromEntries(
    entries.map(([k, img]) => [k, { width: img.naturalWidth, height: img.naturalHeight }]),
  )
  const issues = validateAssetPack(pack, sizes)
  if (issues.length) {
    throw new Error(
      `素材包「${pack.id}」的圖檔範圍不對：\n` +
        issues.map((i) => `- ${i.path}：${i.message}`).join('\n'),
    )
  }
  return { pack, baseUrl, images }
}

function makeCanvas(w: number, h: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h)
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

/** 角色外觀快取：look（每層第幾款）→ 疊好的整張動畫圖（正常與變暗兩種） */
export class CharacterSheetCache {
  private readonly cache = new Map<string, ImageLike>()
  private readonly spec: CharacterSpec
  private readonly images: Record<string, ImageLike>
  private readonly rows: number
  private readonly cols: number

  constructor(loaded: LoadedPack) {
    this.spec = loaded.pack.characters
    this.images = loaded.images
    let rows = 1
    let cols = 1
    for (const a of Object.values(this.spec.animations)) {
      if (!a) continue
      for (const s of Object.values(a.directions)) {
        rows = Math.max(rows, s.row + 1)
        cols = Math.max(cols, s.col + s.count)
      }
    }
    this.rows = rows
    this.cols = cols
  }

  get(look: number[], dim = false): ImageLike {
    const key = `${look.join('.')}${dim ? ':dim' : ''}`
    const hit = this.cache.get(key)
    if (hit) return hit
    const { frameWidth: fw, frameHeight: fh } = this.spec
    const canvas = makeCanvas(this.cols * fw, this.rows * fh)
    const ctx = canvas.getContext('2d') as Ctx2D
    ctx.imageSmoothingEnabled = false
    this.spec.layers.forEach((layer, i) => {
      const v = layer.variants[(look[i] ?? 0) % layer.variants.length]!
      const img = this.images[v.image]!
      for (let r = 0; r < this.rows; r++) {
        const sy = (v.row + r) * fh
        if (sy + fh > img.height) continue
        const w = Math.min(img.width, this.cols * fw)
        ctx.drawImage(img, 0, sy, w, fh, 0, r * fh, w, fh)
      }
    })
    if (dim) {
      // 變暗：只蓋在有像素的地方
      ctx.globalCompositeOperation = 'source-atop'
      ctx.fillStyle = 'rgba(30, 30, 60, 0.55)'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.globalCompositeOperation = 'source-over'
    }
    this.cache.set(key, canvas as ImageLike)
    return canvas as ImageLike
  }
}

export { makeCanvas }
export type { Ctx2D }
