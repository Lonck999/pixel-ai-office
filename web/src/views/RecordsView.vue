<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { AgentEvent, WorkRecord } from '@pixel-ai-office/shared'
import * as api from '@/api/library'
import { useCompaniesStore } from '@/stores/companies'

// 工作紀錄（#69）：每個 agent 做了什麼（工作、時間軸、交接單），出錯查得到是哪一關
const companies = useCompaniesStore()
const f = ref({
  companyId: '',
  caseId: '',
  departmentId: '',
  agentId: '',
  type: '',
  q: '',
  from: '',
  to: '',
})
const records = ref<WorkRecord[]>([])
const total = ref(0)
const offset = ref(0)
const limit = 50
const retention = ref<number | null>(null)
const retentionInput = ref('')
const runEvents = ref<{ runId: string; events: AgentEvent[] } | null>(null)
const error = ref<string | null>(null)
const message = ref<string | null>(null)

const typeNames: Record<string, string> = { run: '工作', timeline: '時間軸', handoff: '交接單' }
const pages = computed(() => Math.max(1, Math.ceil(total.value / limit)))

function fail(err: unknown): void {
  error.value = err instanceof Error ? err.message : String(err)
}

async function search(reset = true): Promise<void> {
  error.value = null
  if (reset) offset.value = 0
  try {
    const r = await api.listRecords({ ...f.value, limit, offset: offset.value })
    records.value = r.records
    total.value = r.total
    retention.value = r.retention.days
  } catch (err) {
    fail(err)
  }
}

async function page(delta: number): Promise<void> {
  offset.value = Math.max(0, offset.value + delta * limit)
  await search(false)
}

async function showRun(runId: string): Promise<void> {
  try {
    const r = await api.getRunRecord(runId)
    runEvents.value = { runId, events: r.events }
  } catch (err) {
    fail(err)
  }
}

async function saveRetention(): Promise<void> {
  error.value = null
  const v = retentionInput.value.trim()
  try {
    const r = await api.updatePlatformSettings({ logRetentionDays: v === '' ? null : Number(v) })
    retention.value = r.settings.logRetentionDays
    message.value = `已設定：${r.settings.logRetentionDays === null ? '全部保留' : `保留 ${r.settings.logRetentionDays} 天`}（這次刪了 ${r.retention.deleted} 個舊紀錄檔）`
  } catch (err) {
    fail(err)
  }
}

function eventText(e: AgentEvent): string {
  switch (e.type) {
    case 'tool.started':
      return `${e.tool}：${e.detail}`
    case 'assistant.text':
      return e.text
    case 'usage':
      return `輸入 ${e.inputTokens ?? 0}、輸出 ${e.outputTokens ?? 0}、快取讀 ${e.cacheReadTokens ?? 0}、快取寫 ${e.cacheCreationTokens ?? 0}`
    case 'session.finished':
      return `${e.outcome}：${e.summary}`
    case 'deliverable':
      return `交付：${e.deliverable.decision}（${e.deliverable.formatId}）`
    case 'error':
      return e.message
    default:
      return ''
  }
}

onMounted(async () => {
  await companies.load().catch(() => undefined)
  await search()
})
</script>

<template>
  <main class="page">
    <h1>工作紀錄</h1>
    <p class="sub">
      從各公司的工作（run）、案件時間軸、交接單組出來；點工作 id 看那次工作的完整事件。
    </p>
    <p v-if="error" class="error" data-test="error">{{ error }}</p>
    <p v-if="message" class="ok">{{ message }}</p>
    <form class="row panel" data-test="filters" @submit.prevent="search()">
      <select v-model="f.companyId" data-test="f-company">
        <option value="">所有公司</option>
        <option v-for="c in companies.companies" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
      <input v-model="f.caseId" size="16" placeholder="案件 id" data-test="f-case" />
      <input v-model="f.departmentId" size="12" placeholder="部門 id" data-test="f-dept" />
      <input v-model="f.agentId" size="14" placeholder="agent id" />
      <select v-model="f.type" data-test="f-type">
        <option value="">全部種類</option>
        <option value="run">工作</option>
        <option value="timeline">時間軸</option>
        <option value="handoff">交接單</option>
      </select>
      <input v-model="f.q" size="14" placeholder="找文字" />
      <input v-model="f.from" type="date" title="從" />
      <input v-model="f.to" type="date" title="到" />
      <button type="submit" data-test="search">查詢</button>
    </form>
    <div class="row">
      <span data-test="total">共 {{ total }} 筆</span>
      <button type="button" :disabled="offset === 0" @click="page(-1)">上一頁</button>
      <span>第 {{ Math.floor(offset / limit) + 1 }} / {{ pages }} 頁</span>
      <button type="button" :disabled="offset + limit >= total" @click="page(1)">下一頁</button>
      <span class="sub">
        保留：{{ retention === null ? '全部保留' : `${retention} 天` }}
        <input v-model="retentionInput" size="5" placeholder="天數" data-test="retention" />
        <button type="button" data-test="save-retention" @click="saveRetention">
          設定（空白＝全部保留）
        </button>
      </span>
    </div>
    <table data-test="records">
      <thead>
        <tr>
          <th>時間</th>
          <th>種類</th>
          <th>公司</th>
          <th>案件</th>
          <th>部門／agent</th>
          <th>內容</th>
          <th>工作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(r, i) in records" :key="i" data-test="record-row" :class="`t-${r.type}`">
          <td>{{ r.at.slice(0, 19).replace('T', ' ') }}</td>
          <td>
            {{ typeNames[r.type] }}<span v-if="r.status" class="sub">（{{ r.status }}）</span>
          </td>
          <td>{{ r.companyId }}</td>
          <td>{{ r.caseId ?? '—' }}</td>
          <td>
            {{ r.departmentId ?? '—' }}<span v-if="r.toDepartmentId"> → {{ r.toDepartmentId }}</span
            ><span v-if="r.agentId" class="sub">／{{ r.agentId }}</span>
          </td>
          <td>
            {{ r.title }}
            <div v-if="r.detail" class="sub">{{ r.detail }}</div>
          </td>
          <td>
            <button v-if="r.runId" type="button" class="link" @click="showRun(r.runId)">
              {{ r.runId }}
            </button>
          </td>
        </tr>
      </tbody>
    </table>
    <section v-if="runEvents" class="panel" data-test="run-events">
      <h2>工作 {{ runEvents.runId }} 的事件（{{ runEvents.events.length }} 筆）</h2>
      <table>
        <tbody>
          <tr v-for="e in runEvents.events" :key="e.seq">
            <td>{{ e.seq }}</td>
            <td>{{ e.ts.slice(11, 19) }}</td>
            <td>{{ e.type }}</td>
            <td>{{ eventText(e) }}</td>
          </tr>
        </tbody>
      </table>
    </section>
  </main>
</template>

<style scoped>
.page {
  padding: 16px;
  max-width: 1400px;
}
.sub {
  color: #666;
  font-size: 12px;
}
.panel {
  border: 1px solid #ddd;
  padding: 8px;
  margin: 8px 0;
}
.row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
table {
  border-collapse: collapse;
  margin-top: 8px;
  width: 100%;
}
th,
td {
  border: 1px solid #ddd;
  padding: 3px 6px;
  text-align: left;
  font-size: 13px;
  vertical-align: top;
}
.t-run td:first-child {
  border-left: 3px solid #2f6fed;
}
.t-handoff td:first-child {
  border-left: 3px solid #1a7f37;
}
.link {
  background: none;
  border: none;
  color: #2f6fed;
  cursor: pointer;
  text-decoration: underline;
  padding: 0;
  font-size: 12px;
}
.error {
  color: #c00;
}
.ok {
  color: #1a7f37;
}
</style>
