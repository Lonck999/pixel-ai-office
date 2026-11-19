// 產生預設素材包裡「自製」的像素圖（地板、牆、螢幕、貓、貓窩）。
// 全部是這支程式用文字點陣畫出來的原創圖，不取自任何素材包；授權同本專案。
// 用法：node web/scripts/generate-original-sprites.mjs
// 只用 Node 內建模組（zlib 壓 PNG），不需要額外套件。
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'assets', 'packs', 'default', 'original')

/* ───────── PNG 編碼 ───────── */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

/** pixels：Uint8Array（RGBA，長 w*h*4） */
function encodePng(w, h, pixels) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // 位元深度
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0
    Buffer.from(pixels.buffer, y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/* ───────── 點陣工具 ───────── */

function hex(c) {
  const n = parseInt(c.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255]
}

class Sheet {
  constructor(w, h) {
    this.w = w
    this.h = h
    this.px = new Uint8Array(w * h * 4)
  }
  set(x, y, rgba) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return
    this.px.set(rgba, (y * this.w + x) * 4)
  }
  rect(x, y, w, h, color) {
    const c = hex(color)
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) this.set(x + i, y + j, c)
  }
  /** rows：每行一個字串，'.' 表示透明，其他字元查 palette */
  draw(ox, oy, rows, palette, mirror = false) {
    rows.forEach((row, y) => {
      ;[...row].forEach((ch, x) => {
        if (ch === '.' || ch === ' ') return
        const color = palette[ch]
        if (!color) throw new Error(`palette 沒有「${ch}」`)
        this.set(mirror ? ox + row.length - 1 - x : ox + x, oy + y, hex(color))
      })
    })
  }
  save(name) {
    mkdirSync(OUT, { recursive: true })
    writeFileSync(join(OUT, name), encodePng(this.w, this.h, this.px))
    console.log(`寫入 ${name}（${this.w}×${this.h}）`)
  }
}

/* ───────── 地板與牆（一張 16 格寬的圖塊表，每格 16×16） ───────── */

const tiles = new Sheet(16 * 6, 16)
// 0：木地板（橫向木條，兩種深淺交錯）
for (let y = 0; y < 16; y++) {
  const plank = Math.floor(y / 4)
  const base = plank % 2 === 0 ? '#c99b6d' : '#bf9063'
  tiles.rect(0, y, 16, 1, y % 4 === 3 ? '#a87b52' : base)
}
tiles.rect(plank0Seam(0), 0, 1, 4, '#a87b52')
tiles.rect(plank0Seam(1), 4, 1, 4, '#a87b52')
tiles.rect(plank0Seam(2), 8, 1, 4, '#a87b52')
tiles.rect(plank0Seam(3), 12, 1, 4, '#a87b52')
function plank0Seam(i) {
  return [5, 12, 2, 9][i]
}
// 1：茶水間磁磚（淺色格子）
tiles.rect(16, 0, 16, 16, '#e8e4da')
tiles.rect(16, 0, 16, 1, '#cfc9bb')
tiles.rect(16, 0, 1, 16, '#cfc9bb')
tiles.rect(16 + 8, 0, 1, 16, '#d8d2c4')
tiles.rect(16, 8, 16, 1, '#d8d2c4')
// 2：地毯（會議區、貓窩；細點花紋）
tiles.rect(32, 0, 16, 16, '#7d8fa6')
for (let y = 1; y < 16; y += 4) for (let x = 1; x < 16; x += 4) tiles.set(32 + x + ((y >> 2) % 2) * 2, y, hex('#71829a'))
// 3：牆頂（俯視看到的牆厚度）
tiles.rect(48, 0, 16, 16, '#4a4e69')
tiles.rect(48, 0, 16, 2, '#5c6080')
tiles.rect(48, 14, 16, 2, '#3a3d55')
// 4：牆面（朝向畫面的那一面，上深下淺＋踢腳板）
tiles.rect(64, 0, 16, 16, '#d9d4c7')
tiles.rect(64, 0, 16, 3, '#4a4e69')
tiles.rect(64, 13, 16, 3, '#9a8f7b')
tiles.rect(64, 12, 16, 1, '#b8ad97')
// 5：走道地板（比木地板淡）
tiles.rect(80, 0, 16, 16, '#d6c3a5')
for (let y = 3; y < 16; y += 4) tiles.rect(80, y, 16, 1, '#c8b494')
tiles.save('tiles.png')

/* ───────── 電腦螢幕（3 格：關、開、開＋捲動） ───────── */

const monitor = new Sheet(16 * 3, 16)
const monRows = [
  '................',
  '................',
  '..kkkkkkkkkkkk..',
  '..kssssssssssk..',
  '..kssssssssssk..',
  '..kssssssssssk..',
  '..kssssssssssk..',
  '..kssssssssssk..',
  '..kssssssssssk..',
  '..kkkkkkkkkkkk..',
  '.......kk.......',
  '.....kkkkkk.....',
  '................',
  '................',
  '................',
  '................',
]
monitor.draw(0, 0, monRows, { k: '#2b2d3a', s: '#3d4152' })
monitor.draw(16, 0, monRows, { k: '#2b2d3a', s: '#4fa3d9' })
monitor.draw(32, 0, monRows, { k: '#2b2d3a', s: '#4fa3d9' })
// 開機畫面上的「程式碼行」
for (const [frame, offs] of [
  [1, [4, 6, 8]],
  [2, [5, 7]],
]) {
  for (const y of offs) monitor.rect(16 * frame + 4, y, 6 + (y % 3), 1, '#d6f0ff')
}
monitor.save('monitor.png')

/* ───────── 貓（16×16，一列 6 格：走 0、走 1、坐 0、坐 1、睡 0、睡 1；朝右，朝左由程式鏡像） ───────── */

const catPalette = { k: '#4a2c17', o: '#e59a4a', s: '#c4762e', e: '#1b1b1b', p: '#f2908f', w: '#fff3e0' }
const catTop = [
  '................',
  '................',
  '................',
  '................',
  '................',
  '................',
  '..........k...k.',
  '.........kok.kok',
  '.........koooook',
  'k........koeooek',
  'ko.......koowpok',
  'ko.kkkkkkkoooook',
  '.kkosossosookkk.',
  '..kooooooooook..',
]
const cat = new Sheet(16 * 6, 16)
cat.draw(0, 0, [...catTop, '..kokk...kkok...', '..kk.......kk...'], catPalette)
cat.draw(16, 0, [...catTop, '...kok...kok....', '...kk.....kk....'], catPalette)
const catSit = [
  '................',
  '................',
  '................',
  '................',
  '................',
  '.........k...k..',
  '........kok.kok.',
  '........koooook.',
  '........koeooek.',
  '........koowpok.',
  '.......kkoooook.',
  '.....kkooosokk..',
  '....kooososook..',
  '...kkooooooook..',
  '..ko.kooookook..',
  '..kkkkkkkkkkkk..',
]
cat.draw(32, 0, catSit, catPalette)
// 坐 1：尾巴擺動
cat.draw(48, 0, catSit.map((r, i) => (i === 14 ? '.ko..kooookook..' : i === 15 ? '.kkkkkkkkkkkkk..' : r)), catPalette)
const catSleep = [
  '................',
  '................',
  '................',
  '................',
  '................',
  '................',
  '................',
  '................',
  '................',
  '................',
  '......kkkkkk....',
  '....kkosossokk..',
  '...kooooooooook.',
  '..kokeekoooosok.',
  '..koooooooooook.',
  '...kkkkkkkkkkk..',
]
cat.draw(64, 0, catSleep, catPalette)
// 睡 1：呼吸（背部高一格）
cat.draw(80, 0, ['.'.repeat(16), ...catSleep.slice(0, 9), '......kkkkkk....', '....kkosossokk..', '...koososoooook.', '..kokeekoooosok.', '..koooooooooook.', '...kkkkkkkkkkk..'].slice(0, 16), catPalette)
cat.save('cat.png')

/* ───────── 貓窩（16×16 圓形軟墊） ───────── */

const bed = new Sheet(16, 16)
bed.draw(
  0,
  0,
  [
    '................',
    '................',
    '................',
    '................',
    '................',
    '................',
    '...kkkkkkkkkk...',
    '..krrrrrrrrrrk..',
    '.krrccccccccrrk.',
    '.krcccccccccccrk',
    '.krcccccccccccrk',
    '.krrccccccccrrk.',
    '..krrrrrrrrrrk..',
    '...kkkkkkkkkk...',
    '................',
    '................',
  ],
  { k: '#5b2b3b', r: '#b84a62', c: '#f3c6cf' },
)
bed.save('cat-bed.png')
