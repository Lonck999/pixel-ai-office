import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REQUIRED_ROLES, validateAssetPack } from '../office/assetPack'

// 素材包格式驗證（#66）：預設素材包本身、圖檔範圍、錯誤訊息

const publicDir = join(process.cwd(), 'public') + '/'

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(publicDir + rel, 'utf8')) as Record<string, unknown>
}

/** 讀 PNG 檔頭的寬高（不用解碼整張圖） */
function pngSize(file: string): { width: number; height: number } {
  const buf = readFileSync(file)
  expect(buf.subarray(1, 4).toString('ascii')).toBe('PNG')
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

function defaultPack(): Record<string, unknown> {
  return readJson('assets/packs/default/pack.json')
}

describe('素材包', () => {
  it('素材包清單指到存在的預設素材包', () => {
    const index = readJson('assets/packs/index.json') as {
      default: string
      packs: Array<{ id: string; path: string }>
    }
    const entry = index.packs.find((p) => p.id === index.default)
    expect(entry).toBeDefined()
    expect(readJson(`assets/packs/${entry!.path}`).id).toBe(index.default)
  })

  it('預設素材包格式正確，所有圖檔存在且 sprite／動畫格都在圖檔範圍內', () => {
    const pack = defaultPack()
    const images = pack.images as Record<string, string>
    const sizes = Object.fromEntries(
      Object.entries(images).map(([k, p]) => [k, pngSize(`${publicDir}assets/packs/default/${p}`)]),
    )
    expect(validateAssetPack(pack, sizes)).toEqual([])
    // 每個畫面角色都有對應
    const roles = pack.roles as Record<string, string[]>
    expect(REQUIRED_ROLES.filter((r) => !roles[r]?.length)).toEqual([])
  })

  it('每張外來圖都有記錄在 CREDITS.md，授權檔存在', () => {
    const credits = readFileSync(`${publicDir}assets/CREDITS.md`, 'utf8')
    const folders = Object.values(defaultPack().images as Record<string, string>).map(
      (p) => `packs/default/${p.split('/')[0]}/`,
    )
    expect(folders.filter((f) => !credits.includes(f))).toEqual([])
    for (const f of [
      'MetroCity-LICENSE.txt',
      'CC0-1.0-legalcode.txt',
      'kenney-roguelike-indoors-License.txt',
    ]) {
      expect(readFileSync(`${publicDir}assets/licenses/${f}`, 'utf8').length).toBeGreaterThan(100)
    }
  })

  it('缺角色、指到不存在的 sprite／圖、路徑不安全都會報中文錯誤', () => {
    const pack = defaultPack()
    const roles = { ...(pack.roles as Record<string, string[]>) }
    delete roles.deskMid
    roles.plant = ['沒有這個']
    const issues = validateAssetPack({
      ...pack,
      roles,
      images: { ...(pack.images as object), evil: '../../secret.png' },
      sprites: { ...(pack.sprites as object), bad: { image: 'nope', x: 0, y: 0, w: 16, h: 16 } },
    })
    const paths = issues.map((i) => i.path)
    expect(paths).toContain('roles.deskMid')
    expect(paths).toContain('roles.plant[0]')
    expect(paths).toContain('images.evil')
    expect(paths).toContain('sprites.bad.image')
    expect(issues.every((i) => /[\u4e00-\u9fff]/.test(i.message))).toBe(true)
  })

  it('sprite 超出圖檔範圍、動畫格超出寬度都抓得到', () => {
    const pack = defaultPack()
    const issues = validateAssetPack(pack, {
      body: { width: 64, height: 32 },
      tiles: { width: 16, height: 16 },
    })
    expect(issues.some((i) => i.path.startsWith('sprites.floor.tile'))).toBe(true)
    expect(issues.some((i) => i.path.startsWith('characters.animations.walk'))).toBe(true)
    expect(issues.some((i) => i.path.startsWith('characters.layers[0].variants[2]'))).toBe(true)
  })

  it('不是物件、版本不對、少了角色或貓', () => {
    expect(validateAssetPack(null)[0]!.path).toBe('（根）')
    const issues = validateAssetPack({ schemaVersion: 2, id: 'X Y', name: '', tileSize: 0 })
    const paths = issues.map((i) => i.path)
    expect(paths).toEqual(
      expect.arrayContaining(['schemaVersion', 'id', 'name', 'tileSize', 'characters', 'cat']),
    )
  })
})
