<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import type { AgentState, OfficeLayoutResponse } from '@pixel-ai-office/shared'
import * as officeApi from '@/api/office'
import AgentList from '@/components/office/AgentList.vue'
import AgentPanel from '@/components/office/AgentPanel.vue'
import AgentTooltip from '@/components/office/AgentTooltip.vue'
import OfficeCanvas from '@/components/office/OfficeCanvas.vue'
import { STATE_LABEL } from '@/office/behavior'
import { makeDemoAgents, randomStatus } from '@/office/demo'
import { applySnapshot, currentWork, mergeRunEvents, openQuestionsFor } from '@/office/officeFeed'
import { departmentColor } from '@/office/palette'
import { buildScene } from '@/office/scene'
import type { Scene } from '@/office/scene'
import { loadAssetPack } from '@/office/sprites'
import type { LoadedPack } from '@/office/sprites'
import { useOfficeFeed } from '@/office/useOfficeFeed'
import { listItems, stateTextOf, tooltipInfo } from '@/office/viewModel'
import { seededRng } from '@/office/world'
import type { RosterAgent } from '@/office/world'

// 單層辦公室畫面（#66）：一家公司 = 一層樓。角色依 agent 即時狀態動作
const route = useRoute()
const companyId = String(route.params.id ?? '')
const demoCount = Math.min(60, Math.max(0, Number(route.query.demo ?? 0) || 0))
const showStats = route.query.stats === '1'
const packId = typeof route.query.pack === 'string' ? route.query.pack : null

const office = shallowRef<OfficeLayoutResponse | null>(null)
const scene = shallowRef<Scene | null>(null)
const loaded = shallowRef<LoadedPack | null>(null)
const loadError = ref<string | null>(null)
const selectedId = ref<string | null>(null)
const hover = ref<{ agentId: string | null; x: number; y: number }>({ agentId: null, x: 0, y: 0 })
const feed = useOfficeFeed(companyId, {
  onConfigChange: (change) => void reloadOffice(change),
})
/** 部門分工升級／還原後的提示（#89） */
const configNotice = ref<string | null>(null)

/** 部門分工換了：重抓格局與部門、清掉舊的 agent 狀態再抓快照（座位換成新的） */
async function reloadOffice(change: 'config-upgraded' | 'config-rolled-back'): Promise<void> {
  try {
    const o = await officeApi.getOffice(companyId)
    office.value = o
    scene.value = buildScene(o.layout)
    feed.reset()
    await feed.snapshot()
    const n = o.departments.reduce((sum, d) => sum + d.agents.length, 0)
    configNotice.value =
      change === 'config-upgraded'
        ? `部門分工已升級，座位重新載入（${n} 個 agent）`
        : `部門分工已還原成升級前的設定（${n} 個 agent）`
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err)
  }
}
let demoTimer: ReturnType<typeof setInterval> | null = null

/** 公司狀態（別的分頁暫停／封存時經 SSE 馬上更新） */
const companyStatus = computed(() => feed.company.value?.status ?? null)

const departmentOrder = computed(() => office.value?.departments.map((d) => d.id) ?? [])
const deptName = (id: string): string =>
  office.value?.departments.find((d) => d.id === id)?.name ?? id

const roster = computed<RosterAgent[]>(() =>
  Object.values(feed.state.value.agents).map((a) => ({
    status: a,
    name: a.agentName,
    departmentName: a.departmentName,
  })),
)

const items = computed(() =>
  listItems(feed.state.value, departmentOrder.value, deptName, feed.quotaPause.value),
)

const counts = computed(() => {
  const c: Partial<Record<AgentState, number>> = {}
  for (const a of Object.values(feed.state.value.agents)) c[a.state] = (c[a.state] ?? 0) + 1
  return (Object.keys(STATE_LABEL) as AgentState[])
    .filter((s) => c[s])
    .map((s) => ({ state: s, label: STATE_LABEL[s], n: c[s]! }))
})

const tooltip = computed(() =>
  hover.value.agentId
    ? tooltipInfo(feed.state.value, hover.value.agentId, deptName, feed.quotaPause.value)
    : null,
)

const selected = computed(() =>
  selectedId.value ? (feed.state.value.agents[selectedId.value] ?? null) : null,
)

const canvasLabel = computed(
  () =>
    `${office.value?.companyName ?? ''} 的像素辦公室，共 ${items.value.length} 位 agent。` +
    counts.value.map((c) => `${c.label} ${c.n} 位`).join('、') +
    '。詳細清單在畫面下方。',
)

/** 狀態改變時念給螢幕報讀器聽（只念等你回答，避免太吵） */
const announce = ref('')
watch(
  () =>
    Object.values(feed.state.value.agents)
      .filter((a) => a.state === 'waiting_user')
      .map((a) => a.agentId)
      .join(','),
  (now, before) => {
    const prev = new Set((before ?? '').split(',').filter(Boolean))
    const added = now.split(',').filter((id) => id && !prev.has(id))
    if (added.length) {
      announce.value = added
        .map((id) => `${feed.state.value.agents[id]?.agentName ?? id} 在等你回答`)
        .join('；')
    }
  },
)

function onHover(p: { agentId: string | null; clientX: number; clientY: number }): void {
  hover.value = { agentId: p.agentId, x: p.clientX, y: p.clientY }
}

function select(agentId: string | null): void {
  selectedId.value = agentId
}

// 打開面板：補抓這個 agent 目前 run 之前的事件（示範模式沒有）
watch(selectedId, async (id) => {
  if (!id || demoCount) return
  const runId = feed.state.value.agents[id]?.runId
  if (!runId) return
  try {
    const events = await officeApi.runEvents(runId)
    feed.state.value = mergeRunEvents(feed.state.value, id, runId, events)
  } catch (err) {
    // 抓不到就只顯示即時收到的
    console.warn('補抓事件失敗', err)
  }
})

function onKey(ev: KeyboardEvent): void {
  if (ev.key === 'Escape' && selectedId.value) selectedId.value = null
}

function startDemo(o: OfficeLayoutResponse): void {
  const rng = seededRng(66)
  const agents = makeDemoAgents(companyId, o.departments, demoCount, rng)
  feed.state.value = applySnapshot(feed.state.value, { agents: agents.map((a) => a.status) })
  // 每 3 秒隨機換 20% 的人的狀態
  demoTimer = setInterval(() => {
    const list = Object.values(feed.state.value.agents)
    const changed = list
      .filter(() => rng() < 0.2)
      .map((a) =>
        randomStatus(companyId, a.departmentId, a.departmentName, a.agentId, a.agentName, rng),
      )
    feed.state.value = applySnapshot(feed.state.value, { agents: changed })
  }, 3000)
}

onMounted(async () => {
  window.addEventListener('keydown', onKey)
  try {
    const [o, pack] = await Promise.all([officeApi.getOffice(companyId), loadAssetPack(packId)])
    office.value = o
    loaded.value = pack
    scene.value = buildScene(o.layout)
    if (demoCount) startDemo(o)
    else {
      await feed.snapshot()
      feed.connect()
    }
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err)
  }
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKey)
  if (demoTimer) clearInterval(demoTimer)
})
</script>

<template>
  <main class="office-view">
    <div class="bar">
      <h1>{{ office?.companyName ?? companyId }} <small>辦公室</small></h1>
      <span v-if="demoCount" class="badge demo">示範模式（{{ demoCount }} 個假 agent）</span>
      <span v-else class="badge" :class="feed.connected.value ? 'on' : 'off'">
        {{ feed.connected.value ? '即時連線中' : '未連線' }}
      </span>
      <ul class="counts" aria-label="各狀態人數">
        <li v-for="c in counts" :key="c.state" :class="`c-${c.state}`">{{ c.label }} {{ c.n }}</li>
      </ul>
      <RouterLink :to="{ path: '/cases', query: { company: companyId } }" class="cases-link">
        案件頁 →
      </RouterLink>
    </div>
    <p v-if="loadError" class="error" role="alert">{{ loadError }}</p>
    <p v-else-if="feed.error.value" class="error" role="alert">{{ feed.error.value }}</p>
    <p
      v-if="configNotice"
      class="company-banner upgraded"
      role="status"
      data-testid="config-notice"
    >
      {{ configNotice }}
      <button type="button" @click="configNotice = null">知道了</button>
    </p>
    <p
      v-if="companyStatus === 'archived'"
      class="company-banner archived"
      role="status"
      data-testid="company-banner"
    >
      這家公司已結束（封存）：工作都取消了、容器已刪除，資料保留。
      <RouterLink to="/">回大樓總覽</RouterLink>
    </p>
    <p
      v-else-if="companyStatus === 'paused'"
      class="company-banner paused"
      role="status"
      data-testid="company-banner"
    >
      這家公司暫停中：agent 都停下來了，到大樓總覽按「恢復」才會繼續。
      <RouterLink to="/">回大樓總覽</RouterLink>
    </p>

    <div v-if="scene && loaded" class="stage" :class="{ 'with-panel': !!selected }">
      <OfficeCanvas
        class="canvas"
        :scene="scene"
        :loaded="loaded"
        :roster="roster"
        :selected-id="selectedId"
        :department-order="departmentOrder"
        :show-stats="showStats"
        :label="canvasLabel"
        @hover="onHover"
        @select="select"
      />
      <AgentPanel
        v-if="selected"
        class="panel"
        :agent="selected"
        :state-text="stateTextOf(selected, deptName, feed.quotaPause.value)"
        :color="departmentColor(selected.departmentId)"
        :work="currentWork(feed.state.value, selected.agentId)"
        :events="feed.state.value.events[selected.agentId] ?? []"
        :questions="openQuestionsFor(feed.state.value, selected.agentId)"
        :company-id="companyId"
        @close="select(null)"
      />
    </div>
    <p v-else-if="!loadError" class="loading">載入辦公室…</p>

    <AgentTooltip v-if="tooltip" :info="tooltip" :x="hover.x" :y="hover.y" />

    <AgentList class="list" :items="items" :selected-id="selectedId" @select="select" />
    <div class="sr-only" aria-live="polite">{{ announce }}</div>
    <p class="credits">
      素材：MetroCity（JIK-A-4，CC0）、Kenney Roguelike Indoors（CC0）、自製圖（地板、螢幕、貓）。
      <a href="/assets/CREDITS.md" target="_blank" rel="noopener">來源與授權</a>
    </p>
  </main>
</template>

<style scoped>
.office-view {
  padding: 10px 16px 24px;
}
.bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  align-items: center;
  margin-bottom: 8px;
}
h1 {
  font-size: 20px;
  margin: 0;
}
h1 small {
  font-size: 14px;
  color: #666;
}
.badge {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 10px;
  background: #eee;
}
.badge.on {
  background: #dff5e3;
  color: #1d7a34;
}
.badge.off {
  background: #fde2e1;
  color: #a12a22;
}
.badge.demo {
  background: #e8e4ff;
  color: #4b3fa8;
}
.counts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: 13px;
}
.counts li {
  padding: 1px 8px;
  border-radius: 4px;
  background: #f1f1f4;
}
.counts .c-waiting_user {
  background: #ffe1dc;
  color: #b0231a;
  font-weight: bold;
}
.cases-link {
  margin-left: auto;
}
/* 面板疊在畫面右側，不擠壓畫面（避免放大倍數跳動） */
.stage {
  position: relative;
}
.canvas {
  border-radius: 6px;
  overflow: hidden;
}
.panel {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 320px;
  max-height: calc(100% - 16px);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
}
.list {
  margin-top: 12px;
}
.error {
  color: #b00020;
  white-space: pre-wrap;
}
.company-banner {
  margin: 0.5rem 0;
  padding: 0.5rem 0.75rem;
  border-radius: 6px;
  font-weight: 600;
}
.company-banner.paused {
  background: #fff4d6;
  color: #6b4b00;
  border: 1px solid #e6c36a;
}
.company-banner.upgraded {
  background: #dff5e3;
  color: #1d5a2c;
  border: 1px solid #9fd3aa;
}
.company-banner.archived {
  background: #f1e3e3;
  color: #6b1f1f;
  border: 1px solid #d29a9a;
}
.loading {
  color: #666;
}
.credits {
  margin-top: 14px;
  font-size: 12px;
  color: #777;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
@media (max-width: 760px) {
  .office-view {
    padding: 8px;
  }
  .panel {
    position: static;
    width: auto;
    margin-top: 8px;
    box-shadow: none;
    max-height: 60vh;
  }
  .cases-link {
    margin-left: 0;
  }
}
</style>
