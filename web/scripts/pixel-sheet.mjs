// 產生像素圖用的小工具：RGBA 點陣＋PNG 編碼（只用 Node 內建 zlib，不需要額外套件）。
// 大樓素材（generate-building-sprites.mjs）用；辦公室素材的產生程式（generate-original-sprites.mjs）維持原樣。
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
export function encodePng(w, h, pixels) {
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

/** '#rrggbb' 或 '#rrggbbaa' → [r, g, b, a] */
export function hex(c) {
  const s = c.slice(1)
  const n = parseInt(s.slice(0, 6), 16)
  const a = s.length === 8 ? parseInt(s.slice(6, 8), 16) : 255
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, a]
}

export class Sheet {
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
  draw(ox, oy, rows, palette) {
    rows.forEach((row, y) => {
      ;[...row].forEach((ch, x) => {
        if (ch === '.' || ch === ' ') return
        const color = palette[ch]
        if (!color) throw new Error(`palette 沒有「${ch}」`)
        this.set(ox + x, oy + y, hex(color))
      })
    })
  }
  save(dir, name) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), encodePng(this.w, this.h, this.px))
    console.log(`寫入 ${name}（${this.w}×${this.h}）`)
  }
}
