<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { buildingZoom, hitTestFloor } from '@/building/layout'
import type { BuildingLayout } from '@/building/layout'
import type { FloorSummary } from '@/building/floorState'
import { BuildingRenderer } from '@/building/renderer'
import type { LoadedPack } from '@/office/sprites'

/**
 * 大樓的 Canvas：requestAnimationFrame 迴圈（窗戶燈光、驚嘆號跳動）、分頁切走時暫停、
 * 依容器大小整數倍放大（樓層太多就上下捲動）、滑過與點擊樓層。
 */
const props = defineProps<{
  layout: BuildingLayout
  floors: Map<string, FloorSummary>
  loaded: LoadedPack
  label: string
  title: string
  /** 容器最多多高（CSS 像素）；手機上不限制，整頁捲動 */
  maxHeight: number | null
}>()

const emit = defineEmits<{
  hover: [payload: { companyId: string | null; clientX: number; clientY: number }]
  select: [companyId: string]
}>()

const wrap = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
let renderer = new BuildingRenderer(props.loaded)
let zoom = 1
let dpr = 1
let raf = 0
let start0 = 0
let hoverId: string | null = null
let resizeObs: ResizeObserver | null = null

function resize(): void {
  const el = wrap.value
  const cv = canvas.value
  if (!el || !cv) return
  dpr = window.devicePixelRatio || 1
  const availH = props.maxHeight ?? Number.POSITIVE_INFINITY
  zoom = buildingZoom(
    el.clientWidth,
    Number.isFinite(availH) ? availH : 1e6,
    dpr,
    props.layout,
    2,
    props.maxHeight === null ? 3 : 4,
  )
  cv.width = props.layout.width * zoom
  cv.height = props.layout.height * zoom
  cv.style.width = `${cv.width / dpr}px`
  cv.style.height = `${cv.height / dpr}px`
}

function frame(now: number): void {
  raf = requestAnimationFrame(frame)
  if (!start0) start0 = now
  if ((window.devicePixelRatio || 1) !== dpr) resize()
  const ctx = canvas.value?.getContext('2d')
  if (!ctx) return
  renderer.draw(ctx, props.layout, props.floors, zoom, {
    time: (now - start0) / 1000,
    hoverId,
    title: props.title,
  })
}

function startLoop(): void {
  if (raf) return
  raf = requestAnimationFrame(frame)
}

function stopLoop(): void {
  if (raf) cancelAnimationFrame(raf)
  raf = 0
}

function onVisibility(): void {
  if (document.hidden) stopLoop()
  else startLoop()
}

function floorAt(ev: MouseEvent): string | null {
  const cv = canvas.value
  if (!cv) return null
  const rect = cv.getBoundingClientRect()
  const wx = ((ev.clientX - rect.left) * dpr) / zoom
  const wy = ((ev.clientY - rect.top) * dpr) / zoom
  return hitTestFloor(props.layout, wx, wy)?.companyId ?? null
}

function onMove(ev: MouseEvent): void {
  hoverId = floorAt(ev)
  if (canvas.value) canvas.value.style.cursor = hoverId ? 'pointer' : 'default'
  emit('hover', { companyId: hoverId, clientX: ev.clientX, clientY: ev.clientY })
}

function onLeave(): void {
  hoverId = null
  emit('hover', { companyId: null, clientX: 0, clientY: 0 })
}

function onClick(ev: MouseEvent): void {
  const id = floorAt(ev)
  if (id) emit('select', id)
}

watch(
  () => props.layout,
  () => resize(),
)
watch(
  () => props.loaded,
  (l) => {
    renderer = new BuildingRenderer(l)
  },
)
watch(
  () => props.maxHeight,
  () => resize(),
)

onMounted(() => {
  resize()
  resizeObs = new ResizeObserver(() => resize())
  if (wrap.value) resizeObs.observe(wrap.value)
  document.addEventListener('visibilitychange', onVisibility)
  if (!document.hidden) startLoop()
})

onUnmounted(() => {
  stopLoop()
  resizeObs?.disconnect()
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<template>
  <div
    ref="wrap"
    class="building-canvas"
    :style="maxHeight === null ? {} : { maxHeight: `${maxHeight}px` }"
  >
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
.building-canvas {
  width: 100%;
  overflow: auto;
  background: #cfe6f5;
  border-radius: 6px;
}
/* 置中用 margin:auto（不用 flex 置中：畫面比容器寬時左邊會被切掉、捲不到） */
canvas {
  display: block;
  margin: 0 auto;
  image-rendering: pixelated;
}
</style>
