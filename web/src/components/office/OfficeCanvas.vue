<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { computeViewport, OfficeRenderer } from '@/office/renderer'
import type { OfficeStats, Viewport } from '@/office/renderer'
import type { Scene } from '@/office/scene'
import type { LoadedPack } from '@/office/sprites'
import { OfficeWorld } from '@/office/world'
import type { RosterAgent } from '@/office/world'

/**
 * 辦公室的 Canvas：requestAnimationFrame 迴圈、分頁切走時暫停、依容器大小整數倍放大、
 * 滑鼠滑過／點擊角色。遊戲狀態（OfficeWorld）不放進 Vue 的 reactive，避免每格觸發更新。
 */
const props = defineProps<{
  scene: Scene
  loaded: LoadedPack
  roster: RosterAgent[]
  selectedId: string | null
  departmentOrder: string[]
  showStats?: boolean
  label: string
}>()

const emit = defineEmits<{
  hover: [payload: { agentId: string | null; clientX: number; clientY: number }]
  select: [agentId: string | null]
}>()

const wrap = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
let world = new OfficeWorld(props.scene, {
  departmentOrder: props.departmentOrder,
  layerVariants: props.loaded.pack.characters.layers.map((l) => l.variants.length),
})
let renderer = new OfficeRenderer(props.loaded)
let vp: Viewport | null = null
let raf = 0
let last = 0
let hoverId: string | null = null
const frameTimes: number[] = []
const drawTimes: number[] = []
let frames = 0
let lastStats = { fps: 0, frameMs: 0, drawMs: 0 }
let resizeObs: ResizeObserver | null = null

function resize(): void {
  const el = wrap.value
  const cv = canvas.value
  if (!el || !cv) return
  const ts = props.scene.tileSize
  // 寬度看容器，高度最多用到視窗的 82%（整層樓一眼看完）
  vp = computeViewport(
    el.clientWidth,
    Math.max(200, window.innerHeight * 0.82),
    window.devicePixelRatio || 1,
    props.scene.width * ts,
    props.scene.height * ts,
  )
  cv.width = vp.deviceWidth
  cv.height = vp.deviceHeight
  cv.style.width = `${vp.cssWidth}px`
  cv.style.height = `${vp.cssHeight}px`
}

function publishStats(): void {
  const n = frameTimes.length
  if (!n) return
  const sorted = [...frameTimes].sort((a, b) => a - b)
  const avg = frameTimes.reduce((s, v) => s + v, 0) / n
  const avgDraw = drawTimes.reduce((s, v) => s + v, 0) / drawTimes.length
  lastStats = { fps: 1000 / avg, frameMs: avg, drawMs: avgDraw }
  const stats: OfficeStats = {
    frames,
    characters: world.characters.size,
    avgFrameMs: avg,
    p95FrameMs: sorted[Math.floor(n * 0.95)] ?? avg,
    avgDrawMs: avgDraw,
    maxDrawMs: Math.max(...drawTimes),
    zoom: vp?.zoom ?? 0,
    dpr: vp?.dpr ?? 0,
  }
  ;(window as unknown as { __officeStats?: OfficeStats }).__officeStats = stats
}

function frame(now: number): void {
  raf = requestAnimationFrame(frame)
  const dtMs = last ? now - last : 16.7
  last = now
  if ((window.devicePixelRatio || 1) !== vp?.dpr) resize()
  world.update(dtMs / 1000)
  const ctx = canvas.value?.getContext('2d')
  if (!ctx || !vp) return
  const t0 = performance.now()
  renderer.draw(ctx, world, vp, {
    hoverId,
    selectedId: props.selectedId,
    stats: props.showStats ? lastStats : null,
  })
  const drawMs = performance.now() - t0
  frames++
  frameTimes.push(dtMs)
  drawTimes.push(drawMs)
  if (frameTimes.length > 300) frameTimes.shift()
  if (drawTimes.length > 300) drawTimes.shift()
  if (frames % 30 === 0) publishStats()
}

function start(): void {
  if (raf) return
  last = 0
  raf = requestAnimationFrame(frame)
}

function stop(): void {
  if (raf) cancelAnimationFrame(raf)
  raf = 0
}

/** 分頁看不到時停下來（省電）；回來時從現在接著算，不會一次跳一大段 */
function onVisibility(): void {
  if (document.hidden) stop()
  else start()
}

function toWorldTile(ev: MouseEvent): { tx: number; ty: number } | null {
  const cv = canvas.value
  if (!cv || !vp) return null
  const rect = cv.getBoundingClientRect()
  const ts = props.scene.tileSize
  const wx = ((ev.clientX - rect.left) * vp.dpr) / vp.zoom
  const wy = ((ev.clientY - rect.top) * vp.dpr) / vp.zoom
  return { tx: wx / ts, ty: wy / ts }
}

function onMove(ev: MouseEvent): void {
  const p = toWorldTile(ev)
  const hit = p ? world.hitTest(p.tx, p.ty) : null
  hoverId = hit?.agentId ?? null
  if (canvas.value) canvas.value.style.cursor = hit ? 'pointer' : 'default'
  emit('hover', { agentId: hoverId, clientX: ev.clientX, clientY: ev.clientY })
}

function onLeave(): void {
  hoverId = null
  emit('hover', { agentId: null, clientX: 0, clientY: 0 })
}

function onClick(ev: MouseEvent): void {
  const p = toWorldTile(ev)
  const hit = p ? world.hitTest(p.tx, p.ty) : null
  emit('select', hit?.agentId ?? null)
}

watch(
  () => props.roster,
  (r) => world.sync(r),
  { immediate: true },
)

watch(
  () => [props.scene, props.loaded] as const,
  () => {
    world = new OfficeWorld(props.scene, {
      departmentOrder: props.departmentOrder,
      layerVariants: props.loaded.pack.characters.layers.map((l) => l.variants.length),
    })
    world.sync(props.roster)
    renderer = new OfficeRenderer(props.loaded)
    resize()
  },
)

onMounted(() => {
  resize()
  resizeObs = new ResizeObserver(() => resize())
  if (wrap.value) resizeObs.observe(wrap.value)
  document.addEventListener('visibilitychange', onVisibility)
  if (!document.hidden) start()
})

onUnmounted(() => {
  stop()
  resizeObs?.disconnect()
  document.removeEventListener('visibilitychange', onVisibility)
})

defineExpose({ world: () => world })
</script>

<template>
  <div ref="wrap" class="office-canvas">
    <canvas
      ref="canvas"
      role="img"
      :aria-label="label"
      @mousemove="onMove"
      @mouseleave="onLeave"
      @click="onClick"
    ></canvas>
  </div>
</template>

<style scoped>
.office-canvas {
  width: 100%;
  min-height: 200px;
  overflow: auto;
  background: #23252f;
  display: flex;
  align-items: flex-start;
  justify-content: center;
}
canvas {
  display: block;
  image-rendering: pixelated;
  flex: none;
}
</style>
