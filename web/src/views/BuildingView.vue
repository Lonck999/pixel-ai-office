<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { resumeQuota } from '@/api/agents'
import { agentsOf, allQuestions } from '@/building/buildingFeed'
import { asBuildingPack } from '@/building/buildingPack'
import { floorStatusText, floorSummary, orderFloors } from '@/building/floorState'
import type { FloorOrder, FloorSummary } from '@/building/floorState'
import { aggregateInbox } from '@/building/inbox'
import { computeBuildingLayout } from '@/building/layout'
import type { BuildingLayout } from '@/building/layout'
import { useBuildingFeed } from '@/building/useBuildingFeed'
import BuildingCanvas from '@/components/building/BuildingCanvas.vue'
import FloorList from '@/components/building/FloorList.vue'
import FloorTooltip from '@/components/building/FloorTooltip.vue'
import InboxPanel from '@/components/building/InboxPanel.vue'
import ModalDialog from '@/components/building/ModalDialog.vue'
import QuotaPanel from '@/components/building/QuotaPanel.vue'
import CompanyUpgradeDialog from '@/components/CompanyUpgradeDialog.vue'
import NightModePanel from '@/components/NightModePanel.vue'
import { loadAssetPack } from '@/office/sprites'
import type { LoadedPack } from '@/office/sprites'
import { useCompaniesStore } from '@/stores/companies'
import { useUpgradeStore } from '@/stores/upgrade'

// 大樓總覽（#67）：一層一家公司；窗戶亮燈 = 有人在忙，驚嘆號 = 在等你
const route = useRoute()
const router = useRouter()
const store = useCompaniesStore()
// 部門分工升級（#89）：有新版可升級的公司、升級過可以還原的公司
const upgrade = useUpgradeStore()
const upgradeTarget = ref<{ id: string; name: string } | null>(null)
const upgradable = computed(() =>
  store.companies.filter((c) => c.status !== 'archived' && upgrade.of(c.id)?.state === 'available'),
)
const rollbackable = computed(() =>
  store.companies.filter(
    (c) =>
      c.status !== 'archived' &&
      upgrade.of(c.id)?.state === 'current' &&
      upgrade.of(c.id)?.rollbackAvailable,
  ),
)
const packId = typeof route.query.pack === 'string' ? route.query.pack : null

const ORDER_KEY = 'pao.building.order'
const order = ref<FloorOrder>(
  (typeof localStorage !== 'undefined' && localStorage.getItem(ORDER_KEY) === 'priority'
    ? 'priority'
    : 'created') as FloorOrder,
)
watch(order, (o) => {
  try {
    localStorage.setItem(ORDER_KEY, o)
  } catch {
    // 無痕模式等存不了就算了
  }
})

const loaded = shallowRef<LoadedPack | null>(null)
const loadError = ref<string | null>(null)
const feed = useBuildingFeed({
  companyIds: () => store.companies.filter((c) => c.status !== 'archived').map((c) => c.id),
  // 別的分頁／API 開公司、暫停、恢復、改優先、封存 → 馬上換掉那一筆
  onCompany: (e) => {
    store.applyEvent(e)
    upgrade.onCompanyEvent(e)
  },
})
const now = ref(Date.now())
let clock: ReturnType<typeof setInterval> | null = null

const quotaPaused = computed(() => !!feed.state.value.quota?.paused)
const quotaHardLimit = computed(() => (feed.state.value.quota?.paused?.hardLimit?.length ?? 0) > 0)

/** 由下往上 */
const floorsBottomUp = computed<FloorSummary[]>(() => {
  const s = feed.state.value
  const cases = Object.values(s.cases)
  const gates = Object.values(s.gates)
  const questions = allQuestions(s)
  return orderFloors(store.companies, order.value).map((company, i) =>
    floorSummary({
      company,
      level: i + 1,
      agents: agentsOf(s, company.id),
      cases,
      questions,
      gates,
      quotaPaused: quotaPaused.value,
      quotaHardLimit: quotaHardLimit.value,
    }),
  )
})
const floorsTopDown = computed(() => [...floorsBottomUp.value].reverse())
const floorMap = computed(() => new Map(floorsBottomUp.value.map((f) => [f.companyId, f])))

// 版面只在「有哪些樓層、每層幾扇窗」改變時重算（狀態改變只重畫）
let lastKey = ''
let lastLayout: BuildingLayout | null = null
const layout = computed<BuildingLayout | null>(() => {
  const pack = loaded.value?.pack
  if (!pack) return null
  const floors = floorsBottomUp.value.map((f) => ({
    companyId: f.companyId,
    windows: f.windows.length,
  }))
  const key = `${pack.id}|${floors.map((f) => `${f.companyId}:${f.windows}`).join(',')}`
  if (key === lastKey && lastLayout) return lastLayout
  lastKey = key
  lastLayout = computeBuildingLayout(floors, asBuildingPack(pack).building)
  return lastLayout
})

const inbox = computed(() => aggregateInbox(feed.state.value, store.companies))

const canvasLabel = computed(() => {
  const fs = floorsTopDown.value
  if (!fs.length) return '像素大樓，還沒有公司。'
  return (
    `像素大樓，共 ${fs.length} 層。` +
    fs.map((f) => `${f.level} 樓 ${f.name}：${floorStatusText(f)}`).join('；') +
    '。文字版與操作按鈕在下方清單。'
  )
})

/* ───────── 版面：手機不限制高度（整頁捲動），電腦限制在視窗高度內 ───────── */

const narrow = ref(false)
const viewH = ref(800)
let mq: MediaQueryList | null = null
function onViewport(): void {
  narrow.value = mq?.matches ?? false
  viewH.value = window.innerHeight
}
const canvasMaxHeight = computed(() => (narrow.value ? null : Math.max(320, viewH.value - 110)))

/* ───────── 滑過與點擊 ───────── */

const hover = ref<{ id: string | null; x: number; y: number }>({ id: null, x: 0, y: 0 })
const hoverFloor = computed(() => (hover.value.id ? floorMap.value.get(hover.value.id) : null))
function onHover(p: { companyId: string | null; clientX: number; clientY: number }): void {
  hover.value = { id: p.companyId, x: p.clientX, y: p.clientY }
}
function openOffice(companyId: string): void {
  void router.push(`/companies/${encodeURIComponent(companyId)}/office`)
}

/* ───────── 公司管理 ───────── */

const showNew = ref(false)
const newName = ref('')
const newPriority = ref(false)
const archiveTarget = ref<FloorSummary | null>(null)

function openNew(): void {
  newName.value = ''
  newPriority.value = false
  store.error = null
  showNew.value = true
}
async function submitNew(): Promise<void> {
  const name = newName.value.trim()
  if (!name) return
  const ok = await store.create({ name, priority: newPriority.value })
  if (ok) {
    showNew.value = false
    await feed.snapshot()
  }
}
async function act(id: string, action: 'pause' | 'resume'): Promise<void> {
  await store.act(id, action)
  await feed.snapshot()
}
async function prioritize(id: string, value: boolean): Promise<void> {
  await store.prioritize(id, value)
  await feed.snapshot()
}
async function confirmArchive(): Promise<void> {
  const f = archiveTarget.value
  if (!f) return
  await store.act(f.companyId, 'archive')
  archiveTarget.value = null
  await feed.snapshot()
}

/* ───────── 額度恢復 ───────── */

const resuming = ref(false)
const resumeError = ref<string | null>(null)
async function onResume(): Promise<void> {
  resuming.value = true
  resumeError.value = null
  try {
    await resumeQuota()
    await feed.snapshot()
  } catch (err) {
    resumeError.value = err instanceof Error ? err.message : String(err)
  } finally {
    resuming.value = false
  }
}

/* ───────── 報讀器：有新的「等你處理」時念出來 ───────── */

const announce = ref('')
watch(
  () => inbox.value.map((i) => i.id).join(','),
  (nowIds, before) => {
    const prev = new Set((before ?? '').split(',').filter(Boolean))
    const added = inbox.value.filter((i) => !prev.has(i.id))
    if (before !== undefined && added.length) {
      announce.value = added.map((i) => `${i.companyName}：${i.title}`).join('；')
    }
  },
)

// 收到不認得的公司（例如別的分頁剛開的公司）的事件 → 重抓公司清單
watch(
  () => feed.state.value.unknownCompanies.length,
  (n, before) => {
    if (n > (before ?? 0)) void store.load()
  },
)
// 重新連上後也重抓公司清單（斷線期間可能有公司被暫停或封存）
watch(
  () => feed.connected.value,
  (c) => {
    if (c) {
      void store.load()
      void upgrade.load()
    }
  },
)

onMounted(async () => {
  mq = window.matchMedia('(max-width: 899px)')
  onViewport()
  mq.addEventListener('change', onViewport)
  window.addEventListener('resize', onViewport)
  clock = setInterval(() => (now.value = Date.now()), 30_000)
  await store.load()
  void upgrade.load()
  feed.connect()
  void feed.snapshot()
  try {
    const l = await loadAssetPack(packId)
    asBuildingPack(l.pack)
    loaded.value = l
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err)
  }
})

onUnmounted(() => {
  mq?.removeEventListener('change', onViewport)
  window.removeEventListener('resize', onViewport)
  if (clock) clearInterval(clock)
})
</script>

<template>
  <main class="building-page">
    <div class="toolbar">
      <h1>大樓總覽</h1>
      <button type="button" class="primary" data-testid="open-new" @click="openNew">
        ＋ 開新公司
      </button>
      <label class="order">
        樓層順序
        <select v-model="order" name="order">
          <option value="created">開公司順序（先開的在下面）</option>
          <option value="priority">優先公司放最上面</option>
        </select>
      </label>
      <span class="conn" :class="{ on: feed.connected.value }" role="status">
        {{ feed.connected.value ? '即時更新中' : '連線中斷，重新連線中…' }}
      </span>
    </div>
    <p v-if="store.error" class="error" role="alert">{{ store.error }}</p>
    <p v-if="feed.error.value" class="error" role="alert">{{ feed.error.value }}</p>
    <section
      v-if="upgradable.length || rollbackable.length"
      class="upgrade-banner"
      aria-label="部門分工升級"
      data-testid="upgrade-banner"
    >
      <p v-if="upgradable.length">
        <b>有新版部門分工可升級</b>（架構師、排程規劃師，設計／開發／驗證照角色分工）：
        <span v-for="c in upgradable" :key="c.id" class="upgrade-item">
          {{ c.name }}
          <button type="button" @click="upgradeTarget = { id: c.id, name: c.name }">
            看差異並升級
          </button>
        </span>
      </p>
      <p v-if="rollbackable.length">
        已升級（可以還原成升級前的設定）：
        <span v-for="c in rollbackable" :key="c.id" class="upgrade-item">
          {{ c.name }}
          <button type="button" @click="upgradeTarget = { id: c.id, name: c.name }">還原…</button>
        </span>
      </p>
    </section>

    <div class="grid">
      <div class="building-col">
        <p v-if="loadError" class="error" role="alert">畫面素材載入失敗：{{ loadError }}</p>
        <BuildingCanvas
          v-else-if="loaded && layout"
          :layout="layout"
          :floors="floorMap"
          :loaded="loaded"
          :label="canvasLabel"
          title="像素辦公室大樓"
          :max-height="canvasMaxHeight"
          @hover="onHover"
          @select="openOffice"
        />
        <p v-else class="muted">大樓載入中…</p>
        <p class="legend">
          <span><i class="sw lit"></i>亮燈＝工作中／等你</span>
          <span><i class="sw soft"></i>半亮＝排隊、等別的部門</span>
          <span><i class="sw off"></i>暗＝閒置</span>
          <span><i class="sw blinds"></i>百葉窗＝暫停</span>
          <span><b class="bang">!</b>＝等你處理</span>
          <span>⭐＝優先公司</span>
        </p>
      </div>

      <aside class="side">
        <InboxPanel :items="inbox" :now="now" />
        <QuotaPanel
          :quota="feed.state.value.quota"
          :slots="feed.state.value.slots"
          :resuming="resuming"
          :resume-error="resumeError"
          @resume="onResume"
        />
        <NightModePanel compact :pause-at-percent="feed.state.value.quota?.pauseAtPercent ?? 20" />
        <nav class="quick" aria-label="其他頁面">
          <RouterLink to="/skills">技能庫</RouterLink>
          <RouterLink to="/docs">文件</RouterLink>
          <RouterLink to="/records">工作紀錄</RouterLink>
          <RouterLink to="/usage">用量與費用</RouterLink>
          <RouterLink to="/companies">公司清單</RouterLink>
        </nav>
      </aside>
    </div>

    <FloorList
      :floors="floorsTopDown"
      :busy-id="store.busyId"
      @pause="(id) => act(id, 'pause')"
      @resume="(id) => act(id, 'resume')"
      @priority="prioritize"
      @archive="(f) => (archiveTarget = f)"
    />

    <FloorTooltip v-if="hoverFloor" :floor="hoverFloor" :x="hover.x" :y="hover.y" />

    <ModalDialog
      v-if="showNew"
      title="開新公司（加一層）"
      label-id="new-company-title"
      @close="showNew = false"
    >
      <form class="new-form" @submit.prevent="submitNew">
        <label>
          公司名稱
          <input
            v-model="newName"
            name="name"
            maxlength="60"
            required
            placeholder="例如：零用金系統"
          />
        </label>
        <label class="check">
          <input v-model="newPriority" type="checkbox" name="priority" />
          優先（排隊時插隊到最前面）
        </label>
        <p class="hint">會從預設範本建立 10 個部門與一個公司容器；新的一層會加在大樓最上面。</p>
        <p v-if="store.error" class="error" role="alert">{{ store.error }}</p>
        <div class="buttons">
          <button type="button" @click="showNew = false">取消</button>
          <button
            type="submit"
            class="primary"
            :disabled="!newName.trim() || store.busyId !== null"
          >
            {{ store.busyId === '__new__' ? '開公司中…' : '開公司' }}
          </button>
        </div>
      </form>
    </ModalDialog>

    <ModalDialog
      v-if="archiveTarget"
      title="結束公司？"
      label-id="archive-title"
      @close="archiveTarget = null"
    >
      <p>
        確定要結束「<strong>{{ archiveTarget.name }}</strong
        >」嗎？
      </p>
      <ul class="hint">
        <li>正在跑和排隊的工作會取消，容器會刪除</li>
        <li>資料（案件、工作紀錄、工作區）保留，之後在公司清單勾「顯示已封存」還看得到</li>
        <li>這一層會從大樓拿掉</li>
      </ul>
      <div class="buttons">
        <button type="button" @click="archiveTarget = null">取消</button>
        <button
          type="button"
          class="danger-solid"
          :disabled="store.busyId !== null"
          @click="confirmArchive"
        >
          {{ store.busyId === archiveTarget.companyId ? '結束中…' : '確定結束' }}
        </button>
      </div>
    </ModalDialog>

    <CompanyUpgradeDialog
      v-if="upgradeTarget"
      :company-id="upgradeTarget.id"
      :company-name="upgradeTarget.name"
      @changed="upgrade.load()"
      @close="upgradeTarget = null"
    />

    <p class="sr-only" aria-live="polite">{{ announce }}</p>
  </main>
</template>

<style scoped>
.building-page {
  max-width: 1280px;
  margin: 0 auto;
  padding: 12px 16px 32px;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-bottom: 10px;
}
.toolbar h1 {
  font-size: 22px;
  margin: 0 8px 0 0;
}
.order {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
}
.conn {
  font-size: 12px;
  color: #b00020;
}
.conn.on {
  color: #2f7d4f;
}
.grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 340px;
  gap: 16px;
  align-items: start;
  margin-bottom: 16px;
}
.side {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
@media (max-width: 899px) {
  .grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
.quick {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 14px;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  font-size: 12px;
  color: #555;
  margin: 6px 0 0;
}
.sw {
  display: inline-block;
  width: 10px;
  height: 12px;
  margin-right: 4px;
  vertical-align: -2px;
  border: 1px solid #e8e2d0;
}
.sw.lit {
  background: #ffcf5c;
}
.sw.soft {
  background: #a99a62;
}
.sw.off {
  background: #2a3352;
}
.sw.blinds {
  background: repeating-linear-gradient(#a9b0c0 0 1px, #737b8e 1px 2px);
}
.bang {
  color: #e5343d;
  margin-right: 2px;
}
.primary {
  background: #4a4e69;
  color: #fff;
  border: 0;
  border-radius: 4px;
  padding: 6px 12px;
  cursor: pointer;
}
.primary:disabled {
  opacity: 0.5;
}
.danger-solid {
  background: #c4202a;
  color: #fff;
  border: 0;
  border-radius: 4px;
  padding: 6px 12px;
}
.new-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.new-form label {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.new-form label.check {
  flex-direction: row;
  align-items: center;
}
.new-form input[name='name'] {
  padding: 6px 8px;
  font-size: 15px;
}
.buttons {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
.hint {
  font-size: 12px;
  color: #555;
  margin: 0;
}
ul.hint {
  padding-left: 18px;
}
.error {
  color: #b00020;
}
.muted {
  color: #666;
}
.upgrade-banner {
  background: #fff4d6;
  border: 1px solid #e6c36a;
  color: #4d3600;
  border-radius: 6px;
  padding: 6px 12px;
  margin-bottom: 10px;
  font-size: 14px;
}
.upgrade-banner p {
  margin: 4px 0;
}
.upgrade-item {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  margin-right: 12px;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
