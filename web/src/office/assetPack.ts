/**
 * 素材包（asset pack）格式與驗證。
 *
 * 畫面程式只認「角色（roles）」名稱，例如 deskMid、chairFacingUp、monitorOn；
 * 素材包把角色對應到自己圖檔上的哪一塊（sprites），所以換一套素材（例如之後買 LimeZu）
 * 只要放一個新的 pack.json 與圖檔，不用改程式。格式說明見 docs/07_辦公室畫面說明.md。
 */

export const ASSET_PACK_SCHEMA_VERSION = 1

/** 畫面會用到的角色；素材包每個都要有（可以多個 sprite：變化款或動畫格） */
export const REQUIRED_ROLES = [
  'floorDepartment',
  'floorPantry',
  'floorMeeting',
  'floorCatBed',
  'floorCorridor',
  'wallTop',
  'wallFront',
  'deskLeft',
  'deskMid',
  'deskRight',
  'deskSingle',
  'tableTopLeft',
  'tableTopMid',
  'tableTopRight',
  'tableBottomLeft',
  'tableBottomMid',
  'tableBottomRight',
  'chairFacingUp',
  'chairFacingDown',
  'monitorOff',
  'monitorOn',
  'counter',
  'counterSink',
  'counterItems',
  'stove',
  'plant',
  'catBed',
] as const
export type Role = (typeof REQUIRED_ROLES)[number]

/** 角色會用到的動畫；walk 與 stand 一定要有，其他沒有時退回 stand */
export const CHARACTER_ANIMATIONS = ['walk', 'stand', 'sit', 'type', 'read'] as const
export type CharacterAnimName = (typeof CHARACTER_ANIMATIONS)[number]
export const REQUIRED_CHARACTER_ANIMATIONS: readonly CharacterAnimName[] = ['walk', 'stand']

export const DIRECTIONS = ['down', 'right', 'up', 'left'] as const
export type Direction = (typeof DIRECTIONS)[number]

export const CAT_ANIMATIONS = ['walk', 'sit', 'sleep'] as const
export type CatAnimName = (typeof CAT_ANIMATIONS)[number]

export interface SpriteRect {
  image: string
  x: number
  y: number
  w: number
  h: number
}

/** 一個方向的動畫：從第 col 欄開始連續 count 格，列 = 變化款的 row + 這裡的 row */
export interface FrameStrip {
  col: number
  row: number
  count: number
}

export interface CharacterAnimation {
  fps: number
  /** 整個角色往上（負）或往下移幾個像素（例如坐著） */
  offsetY?: number
  /** 上下晃動幾個像素（打字、看資料時的小動作） */
  bob?: number
  directions: Record<Direction, FrameStrip>
}

export interface LayerVariant {
  image: string
  row: number
}

export interface CharacterLayer {
  id: string
  variants: LayerVariant[]
}

export interface CharacterSpec {
  frameWidth: number
  frameHeight: number
  /** 腳底在一格裡的位置（像素） */
  anchor: { x: number; y: number }
  shadow?: SpriteRect
  /** 由下往上疊：身體、衣服、頭髮……；每個角色每層挑一個變化款 */
  layers: CharacterLayer[]
  animations: Partial<Record<CharacterAnimName, CharacterAnimation>>
}

export interface CatAnimation {
  fps: number
  row: number
  col: number
  count: number
}

export interface CatSpec {
  image: string
  frameWidth: number
  frameHeight: number
  anchor: { x: number; y: number }
  /** 圖上的貓朝哪邊；另一邊由程式鏡像 */
  facing: 'left' | 'right'
  animations: Record<CatAnimName, CatAnimation>
}

export interface AssetPack {
  schemaVersion: number
  id: string
  name: string
  tileSize: number
  credits?: string
  /** 圖檔 key → 相對於 pack.json 的路徑 */
  images: Record<string, string>
  sprites: Record<string, SpriteRect>
  roles: Record<Role, string[]>
  characters: CharacterSpec
  cat: CatSpec
}

export interface PackIssue {
  path: string
  message: string
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
function isInt(v: unknown, min = 0): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min
}

/**
 * 檢查素材包內容（不讀圖檔）。回傳問題清單（中文）；空陣列表示沒問題。
 * imageSizes 有給的話，順便檢查每塊 sprite 與動畫格有沒有超出圖檔範圍。
 */
export function validateAssetPack(
  input: unknown,
  imageSizes?: Record<string, { width: number; height: number }>,
): PackIssue[] {
  const issues: PackIssue[] = []
  const bad = (path: string, message: string): void => {
    issues.push({ path, message })
  }
  if (!isObj(input)) return [{ path: '（根）', message: '素材包要是一個 JSON 物件' }]
  const p = input
  if (p.schemaVersion !== ASSET_PACK_SCHEMA_VERSION) {
    bad('schemaVersion', `只支援第 ${ASSET_PACK_SCHEMA_VERSION} 版`)
  }
  if (typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(p.id)) {
    bad('id', 'id 只能用小寫英文、數字、減號')
  }
  if (typeof p.name !== 'string' || !p.name.trim()) bad('name', '要有名稱')
  if (!isInt(p.tileSize, 4)) bad('tileSize', '一格的像素要是正整數')

  const images = isObj(p.images) ? p.images : {}
  if (!isObj(p.images) || Object.keys(images).length === 0) bad('images', '至少要有一張圖')
  for (const [k, v] of Object.entries(images)) {
    if (
      typeof v !== 'string' ||
      !v ||
      v.includes('..') ||
      /^[a-z]+:/i.test(v) ||
      v.startsWith('/')
    ) {
      bad(`images.${k}`, '路徑要是素材包資料夾裡的相對路徑（不能有 ..、不能是網址）')
    }
  }
  const hasImage = (key: unknown): boolean => typeof key === 'string' && key in images

  const checkRect = (path: string, r: unknown): void => {
    if (!isObj(r)) return bad(path, '要是 { image, x, y, w, h }')
    if (!hasImage(r.image)) bad(`${path}.image`, `沒有這張圖「${String(r.image)}」`)
    if (!isInt(r.x) || !isInt(r.y) || !isInt(r.w, 1) || !isInt(r.h, 1)) {
      return bad(path, 'x、y 要是 0 以上的整數，w、h 要是正整數')
    }
    const size = imageSizes?.[r.image as string]
    if (size && (r.x + r.w > size.width || r.y + r.h > size.height)) {
      bad(path, `超出圖檔範圍（圖是 ${size.width}×${size.height}）`)
    }
  }

  const sprites = isObj(p.sprites) ? p.sprites : {}
  if (!isObj(p.sprites)) bad('sprites', '要有 sprites')
  for (const [k, v] of Object.entries(sprites)) checkRect(`sprites.${k}`, v)

  const roles = isObj(p.roles) ? p.roles : {}
  if (!isObj(p.roles)) bad('roles', '要有 roles')
  for (const role of REQUIRED_ROLES) {
    const list = roles[role]
    if (!Array.isArray(list) || list.length === 0) {
      bad(`roles.${role}`, '缺少這個角色（至少要對應一個 sprite）')
      continue
    }
    list.forEach((s, i) => {
      if (typeof s !== 'string' || !(s in sprites)) {
        bad(`roles.${role}[${i}]`, `沒有這個 sprite「${String(s)}」`)
      }
    })
  }

  // 角色
  const c = p.characters
  if (!isObj(c)) {
    bad('characters', '要有 characters')
  } else {
    if (!isInt(c.frameWidth, 1) || !isInt(c.frameHeight, 1)) {
      bad('characters', 'frameWidth、frameHeight 要是正整數')
    }
    const fw = Number(c.frameWidth)
    const fh = Number(c.frameHeight)
    if (!isObj(c.anchor) || !isInt(c.anchor.x) || !isInt(c.anchor.y)) {
      bad('characters.anchor', '要是 { x, y }')
    }
    if (c.shadow !== undefined) checkRect('characters.shadow', c.shadow)
    const layers = Array.isArray(c.layers) ? c.layers : []
    if (layers.length === 0) bad('characters.layers', '至少要有一層')
    let maxRow = 0
    layers.forEach((l: unknown, i) => {
      if (
        !isObj(l) ||
        typeof l.id !== 'string' ||
        !Array.isArray(l.variants) ||
        !l.variants.length
      ) {
        return bad(`characters.layers[${i}]`, '要是 { id, variants: [...] }，至少一個變化款')
      }
      l.variants.forEach((v: unknown, j) => {
        const path = `characters.layers[${i}].variants[${j}]`
        if (!isObj(v) || !hasImage(v.image) || !isInt(v.row)) {
          return bad(path, '要是 { image, row }，image 要在 images 裡')
        }
        maxRow = Math.max(maxRow, v.row)
        const size = imageSizes?.[v.image as string]
        if (size && (v.row + 1) * fh > size.height) {
          bad(path, `第 ${v.row} 列超出圖檔高度（${size.height}）`)
        }
      })
    })
    const anims = isObj(c.animations) ? c.animations : {}
    for (const name of REQUIRED_CHARACTER_ANIMATIONS) {
      if (!(name in anims)) bad(`characters.animations.${name}`, '缺少這個動畫')
    }
    for (const [name, a] of Object.entries(anims)) {
      const path = `characters.animations.${name}`
      if (!(CHARACTER_ANIMATIONS as readonly string[]).includes(name)) {
        bad(path, `不認得的動畫（可用：${CHARACTER_ANIMATIONS.join('、')}）`)
        continue
      }
      if (!isObj(a) || typeof a.fps !== 'number' || a.fps <= 0 || !isObj(a.directions)) {
        bad(path, '要是 { fps, directions }，fps 大於 0')
        continue
      }
      for (const d of DIRECTIONS) {
        const s = a.directions[d]
        if (!isObj(s) || !isInt(s.col) || !isInt(s.row) || !isInt(s.count, 1)) {
          bad(`${path}.directions.${d}`, '要是 { col, row, count }')
          continue
        }
        // 每層用到的圖都要放得下這段動畫
        for (const l of layers) {
          if (!isObj(l) || !Array.isArray(l.variants)) continue
          for (const v of l.variants) {
            if (!isObj(v)) continue
            const size = imageSizes?.[v.image as string]
            if (size && (s.col + s.count) * fw > size.width) {
              bad(`${path}.directions.${d}`, `超出圖「${String(v.image)}」的寬度`)
            }
          }
        }
      }
    }
    void maxRow
  }

  // 貓
  const cat = p.cat
  if (!isObj(cat)) {
    bad('cat', '要有 cat')
  } else {
    if (!hasImage(cat.image)) bad('cat.image', `沒有這張圖「${String(cat.image)}」`)
    if (!isInt(cat.frameWidth, 1) || !isInt(cat.frameHeight, 1)) {
      bad('cat', 'frameWidth、frameHeight 要是正整數')
    }
    if (cat.facing !== 'left' && cat.facing !== 'right') bad('cat.facing', '只能是 left 或 right')
    const anims = isObj(cat.animations) ? cat.animations : {}
    for (const name of CAT_ANIMATIONS) {
      const a = anims[name]
      if (!isObj(a) || !isInt(a.row) || !isInt(a.col) || !isInt(a.count, 1)) {
        bad(`cat.animations.${name}`, '要是 { fps, row, col, count }')
        continue
      }
      const size = imageSizes?.[cat.image as string]
      const fw = Number(cat.frameWidth)
      const fh = Number(cat.frameHeight)
      if (size && ((a.col + a.count) * fw > size.width || (a.row + 1) * fh > size.height)) {
        bad(`cat.animations.${name}`, '超出圖檔範圍')
      }
    }
  }
  return issues
}

/** 驗證過就當成 AssetPack；有問題丟出中文錯誤 */
export function parseAssetPack(input: unknown): AssetPack {
  const issues = validateAssetPack(input)
  if (issues.length) {
    throw new Error(
      `素材包格式有 ${issues.length} 個問題：\n` +
        issues.map((i) => `- ${i.path}：${i.message}`).join('\n'),
    )
  }
  return input as AssetPack
}

/** 某個角色要用第幾個 sprite（variant 會取餘數，所以任何整數都可以） */
export function roleSprite(pack: AssetPack, role: Role, variant = 0): SpriteRect {
  const list = pack.roles[role]
  const key = list[((variant % list.length) + list.length) % list.length]!
  return pack.sprites[key]!
}

/** 動畫不存在時退回 stand */
export function characterAnimation(pack: AssetPack, name: CharacterAnimName): CharacterAnimation {
  return pack.characters.animations[name] ?? pack.characters.animations.stand!
}
