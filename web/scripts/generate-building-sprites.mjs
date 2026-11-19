// 產生大樓總覽（#67）用的像素圖：外牆、窗戶（暗／亮兩格／半亮／拉下百葉窗）、樓層招牌、屋頂、
// 一樓大廳、人行道與馬路、驚嘆號泡泡、暫停圖示、優先星星、雲。
// 全部是這支程式用矩形與文字點陣畫出來的原創圖，不取自任何素材包；授權同本專案。
// 用法：node web/scripts/generate-building-sprites.mjs
// 圖的座標對應寫在 web/public/assets/packs/default/pack.json 的 sprites（building.*）。
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Sheet, hex } from './pixel-sheet.mjs'

const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'public',
  'assets',
  'packs',
  'default',
  'original',
)

// 一張 8 欄的圖：A 列（y=0，高 24）外牆與窗戶；B 列（y=24，高 24）大廳與招牌；
// C 列（y=48，高 16）屋頂與地面；D 列（y=64，高 16）圖示
const S = new Sheet(16 * 8, 80)
const A = 0
const B = 24
const C = 48
const D = 64

/* ───────── 外牆（一層樓一格 16×24：上緣樓板、紅磚、下緣窗台線） ───────── */

function brick(ox, oy) {
  S.rect(ox, oy, 16, 2, '#9c99a8') // 樓板
  S.rect(ox, oy + 1, 16, 1, '#86839a')
  for (let y = 2; y < 22; y++) {
    const row = Math.floor((y - 2) / 4)
    const mortarRow = (y - 2) % 4 === 3
    for (let x = 0; x < 16; x++) {
      const seam = (x + (row % 2) * 4) % 8 === 0
      let c = '#b5654a'
      if (mortarRow || seam) c = '#8f4a36'
      else if ((y - 2) % 4 === 0) c = '#c47658'
      S.set(ox + x, oy + y, hex(c))
    }
  }
  S.rect(ox, oy + 22, 16, 2, '#6f6c7e') // 窗台線
  S.rect(ox, oy + 22, 16, 1, '#85829a')
}

function pillar(ox, oy, side) {
  S.rect(ox, oy, 16, 24, '#d7d0c0')
  S.rect(ox, oy, 16, 2, '#9c99a8')
  S.rect(ox, oy + 22, 16, 2, '#6f6c7e')
  // 陰影在靠大樓內側
  if (side === 'left') S.rect(ox + 13, oy + 2, 3, 20, '#bfb7a5')
  else S.rect(ox, oy + 2, 3, 20, '#bfb7a5')
  for (let y = 6; y < 22; y += 6) S.rect(ox + (side === 'left' ? 2 : 4), oy + y, 10, 1, '#c5bdab')
}

brick(0, A)
pillar(16, A, 'left')
pillar(32, A, 'right')

/* ───────── 窗戶（畫在一格外牆上） ───────── */

function windowFrame(ox, oy) {
  brick(ox, oy)
  S.rect(ox + 3, oy + 5, 10, 14, '#e8e2d0') // 窗框
  S.rect(ox + 2, oy + 18, 12, 2, '#d9d2bf') // 窗台
  S.rect(ox + 2, oy + 19, 12, 1, '#b8b09c')
}

function glass(ox, oy, base, top) {
  S.rect(ox + 4, oy + 6, 8, 11, base)
  if (top) S.rect(ox + 4, oy + 6, 8, 3, top)
}

function mullions(ox, oy) {
  S.rect(ox + 7, oy + 6, 2, 11, '#e8e2d0')
  S.rect(ox + 4, oy + 11, 8, 1, '#e8e2d0')
}

// 3：暗（閒置）—— 深藍玻璃＋斜反光
windowFrame(48, A)
glass(48, A, '#2a3352')
for (let i = 0; i < 4; i++) S.set(48 + 5 + i, A + 9 - i, hex('#46527c'))
mullions(48, A)

// 4、5：亮（工作中）—— 暖黃燈光＋人影（兩格人影位置不同，輪流播放像有人在動）
for (const [col, px] of [
  [4, 5],
  [5, 10],
]) {
  const ox = col * 16
  windowFrame(ox, A)
  glass(ox, A, '#ffcf5c', '#ffe9a8')
  // 人影（頭＋肩膀）
  S.rect(ox + px, A + 12, 2, 2, '#b8862e')
  S.rect(ox + px - 1, A + 14, 4, 3, '#b8862e')
  mullions(ox, A)
}

// 6：半亮（排隊、等別的部門）—— 只開檯燈
windowFrame(96, A)
glass(96, A, '#7f7a5c')
S.rect(96 + 4, A + 13, 8, 4, '#c9b46a')
S.rect(96 + 5, A + 12, 2, 1, '#e9d58b')
mullions(96, A)

// 7：拉下百葉窗（暫停）
windowFrame(112, A)
for (let y = 6; y < 17; y++) S.rect(112 + 4, A + y, 8, 1, y % 2 === 0 ? '#a9b0c0' : '#737b8e')
S.rect(112 + 7, A + 6, 1, 11, '#5e6578') // 拉繩

/* ───────── 一樓大廳 ───────── */

function lobbyBase(ox, oy) {
  S.rect(ox, oy, 16, 24, '#7fb2c9')
  S.rect(ox, oy, 16, 4, '#4a4e69') // 雨遮
  S.rect(ox, oy + 3, 16, 1, '#3a3d55')
  S.rect(ox, oy + 22, 16, 2, '#5a5d70')
  S.rect(ox, oy + 4, 1, 18, '#3a3d55')
  S.rect(ox + 8, oy + 4, 1, 18, '#3a3d55')
  for (let i = 0; i < 5; i++) S.set(ox + 2 + i, oy + 12 - i, hex('#b7d8e6'))
}
lobbyBase(0, B) // 0：落地窗
// 1：大門
S.rect(16, B, 16, 24, '#5d93ad')
S.rect(16, B, 16, 4, '#4a4e69')
S.rect(16, B + 3, 16, 1, '#3a3d55')
S.rect(16, B + 22, 16, 2, '#5a5d70')
S.rect(16 + 1, B + 5, 14, 17, '#3a3d55')
S.rect(16 + 2, B + 6, 5, 16, '#86bcd3')
S.rect(16 + 9, B + 6, 5, 16, '#86bcd3')
S.rect(16 + 6, B + 13, 1, 3, '#e8e2d0')
S.rect(16 + 9, B + 13, 1, 3, '#e8e2d0')
// 2、3：大廳兩側柱子
for (const [col, side] of [
  [2, 'left'],
  [3, 'right'],
]) {
  const ox = col * 16
  S.rect(ox, B, 16, 24, '#cfc7b5')
  S.rect(ox, B, 16, 4, '#4a4e69')
  S.rect(ox, B + 22, 16, 2, '#5a5d70')
  if (side === 'left') S.rect(ox + 13, B + 4, 3, 18, '#b5ad99')
  else S.rect(ox, B + 4, 3, 18, '#b5ad99')
}

/* ───────── 樓層招牌（透明底，疊在外牆上；字由程式畫） ───────── */

function plaque(ox, oy, part) {
  S.rect(ox, oy + 5, 16, 14, '#263252')
  S.rect(ox, oy + 5, 16, 1, '#c9a74a')
  S.rect(ox, oy + 18, 16, 1, '#c9a74a')
  S.rect(ox, oy + 6, 16, 1, '#33416a')
  if (part === 'left') {
    S.rect(ox, oy + 5, 1, 14, '#c9a74a')
    S.set(ox + 2, oy + 8, hex('#c9a74a'))
    S.set(ox + 2, oy + 15, hex('#c9a74a'))
  }
  if (part === 'right') {
    S.rect(ox + 15, oy + 5, 1, 14, '#c9a74a')
    S.set(ox + 13, oy + 8, hex('#c9a74a'))
    S.set(ox + 13, oy + 15, hex('#c9a74a'))
  }
}
plaque(64, B, 'left')
plaque(80, B, 'mid')
plaque(96, B, 'right')

/* ───────── 屋頂與地面（16×16） ───────── */

function parapet(ox, oy, end) {
  S.rect(ox, oy + 10, 16, 2, '#a29fb0')
  S.rect(ox, oy + 12, 16, 4, '#7b788a')
  S.rect(ox, oy + 15, 16, 1, '#66637a')
  if (end === 'left') S.rect(ox, oy + 9, 3, 1, '#a29fb0')
  if (end === 'right') S.rect(ox + 13, oy + 9, 3, 1, '#a29fb0')
}
parapet(0, C, 'left')
parapet(16, C, 'mid')
parapet(32, C, 'right')
// 3：天線（站在屋頂上；最上面的紅燈）
S.rect(48 + 8, C + 2, 1, 8, '#55566a')
S.rect(48 + 5, C + 5, 7, 1, '#55566a')
S.rect(48 + 6, C + 9, 5, 1, '#55566a')
S.rect(48 + 7, C + 0, 3, 2, '#ff4d4d')
S.set(48 + 8, C + 0, hex('#ffb3b3'))
// 4：水塔
S.rect(64 + 3, C + 2, 10, 6, '#8fa3b3')
S.rect(64 + 3, C + 2, 10, 1, '#b4c4d0')
S.rect(64 + 3, C + 7, 10, 1, '#6f8291')
S.rect(64 + 4, C + 8, 1, 2, '#55566a')
S.rect(64 + 11, C + 8, 1, 2, '#55566a')
// 5：人行道（下緣是路緣石）
S.rect(80, C, 16, 16, '#bdb8ad')
S.rect(80, C, 16, 1, '#a39e93')
S.rect(80, C + 6, 16, 1, '#a39e93')
S.rect(80 + 7, C, 1, 6, '#a39e93')
S.rect(80 + 1, C + 6, 1, 7, '#a39e93')
S.rect(80, C + 13, 16, 3, '#8d887d')
S.rect(80, C + 13, 16, 1, '#a39e93')
// 6：馬路；7：馬路＋中線
S.rect(96, C, 16, 16, '#3e4049')
S.set(96 + 4, C + 3, hex('#474a54'))
S.set(96 + 11, C + 11, hex('#474a54'))
S.rect(112, C, 16, 16, '#3e4049')
S.rect(112 + 2, C + 7, 8, 2, '#e8c547')

/* ───────── 圖示 ───────── */

const bubble = [
  '..kkkkkkkk..',
  '.kwwwwwwwwk.',
  'kwwwwrrwwwwk',
  'kwwwwrrwwwwk',
  'kwwwwrrwwwwk',
  'kwwwwrrwwwwk',
  'kwwwwrrwwwwk',
  'kwwwwwwwwwwk',
  'kwwwwrrwwwwk',
  'kwwwwrrwwwwk',
  '.kwwwwwwwwk.',
  '..kkkwwkkk..',
  '.....kwk....',
  '......k.....',
]
// 0、1：驚嘆號泡泡（兩格：白底／黃底，輪流閃）
S.draw(2, D + 1, bubble, { k: '#2b2d3a', w: '#ffffff', r: '#e5343d' })
S.draw(18, D + 1, bubble, { k: '#2b2d3a', w: '#ffe36b', r: '#d12a33' })
// 2：暫停（藍底兩條白線）
S.draw(32 + 2, D + 2, [
  '.kkkkkkkkkk.',
  'kbbbbbbbbbbk',
  'kbbwwbbwwbbk',
  'kbbwwbbwwbbk',
  'kbbwwbbwwbbk',
  'kbbwwbbwwbbk',
  'kbbwwbbwwbbk',
  'kbbwwbbwwbbk',
  'kbbbbbbbbbbk',
  '.kkkkkkkkkk.',
], { k: '#1f3c6e', b: '#3d6fb6', w: '#ffffff' })
// 3：優先星星
S.draw(48 + 3, D + 3, [
  '....k....',
  '...kyk...',
  'kkkkyykkk',
  'kyyyyyyyk',
  '.kyyyyyk.',
  '.kyykyyk.',
  'kyyk.kyyk',
  'kkk...kkk',
], { k: '#a87a12', y: '#f2c23a' })
// 4～5：雲（32×12）
S.draw(64, D + 2, [
  '..........wwwwww................',
  '........wwwwwwwwww..............',
  '...wwwwwwwwwwwwwwwww.wwwwww.....',
  '.wwwwwwwwwwwwwwwwwwwwwwwwwwwww..',
  'wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww',
  'wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww',
  'ssssssssssssssssssssssssssssssss',
  '.ssssssssssssssssssssssssssssss.',
], { w: '#ffffff', s: '#dfe9f3' })
// 6：沙漏（排隊）
S.draw(96 + 3, D + 2, [
  'kkkkkkkkk',
  '.kyyyyyk.',
  '..kyyyk..',
  '...kyk...',
  '....k....',
  '...k.k...',
  '..k.y.k..',
  '.kyyyyyk.',
  'kkkkkkkkk',
], { k: '#5b4a2b', y: '#f0c869' })

S.save(OUT, 'building.png')
