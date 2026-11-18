<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  CaseGate,
  CaseStatus,
  CaseSummary,
  FlowCase,
  Handoff,
  InboxResponse,
} from '@pixel-ai-office/shared'
import * as api from '@/api/cases'
import { useCompaniesStore } from '@/stores/companies'

// 案件除錯頁（#64）：開案、即時看時間軸、回答問題、確認規劃、點頭結案。沒有像素畫面
const companies = useCompaniesStore()
const companyId = ref('')
const title = ref('')
const idea = ref('做一個記帳的小工具')
const cases = ref<CaseSummary[]>([])
const selected = ref<FlowCase | null>(null)
const inbox = ref<InboxResponse>({ questions: [], gates: [] })
const answers = ref<Record<string, string>>({})
const comments = ref<Record<string, string>>({})
const chosen = ref<Record<string, string>>({})
const error = ref<string | null>(null)
const connected = ref(false)
let source: EventSource | null = null
let timer: ReturnType<typeof setTimeout> | null = null

const statusText: Record<CaseStatus, string> = {
  active: '進行中',
  waiting_plan_approval: '等你確認規劃書',
  waiting_close_approval: '等你點頭結案',
  closed: '已結案',
  cancelled: '已取消',
}

const activeCompanies = computed(() => companies.companies.filter((c) => c.status !== 'archived'))

function fail(err: unknown): void {
  error.value = err instanceof Error ? err.message : String(err)
}

async function refresh(): Promise<void> {
  try {
    inbox.value = await api.getInbox()
    if (companyId.value) cases.value = await api.listCases(companyId.value)
    if (selected.value) selected.value = await api.getCase(selected.value.id)
  } catch (err) {
    fail(err)
  }
}

/** 即時事件很多：合併成 150 毫秒一次重新整理 */
function scheduleRefresh(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    void refresh()
  }, 150)
}

async function act(fn: () => Promise<unknown>): Promise<void> {
  error.value = null
  try {
    await fn()
    await refresh()
  } catch (err) {
    fail(err)
  }
}

async function create(): Promise<void> {
  if (!companyId.value) return
  await act(async () => {
    selected.value = await api.createCase(companyId.value, title.value, idea.value)
  })
}

async function select(id: string): Promise<void> {
  await act(async () => {
    selected.value = await api.getCase(id)
  })
}

function party(p: Handoff['from']): string {
  if (p.kind === 'user') return '使用者'
  if (p.kind === 'platform') return '平台'
  return p.agentId ? `${p.departmentId}／${p.agentId}` : (p.departmentId ?? '?')
}

function gateLabel(g: CaseGate): string {
  return g.kind === 'plan' ? '規劃書等你確認' : '完成報告等你點頭結案'
}

function recommended(g: CaseGate): string {
  return g.options.find((o) => o.recommended)?.id ?? g.options[0]?.id ?? ''
}

watch(companyId, () => void refresh())

onMounted(async () => {
  await companies.load()
  companyId.value = activeCompanies.value[0]?.id ?? ''
  await refresh()
  if (typeof EventSource === 'undefined') return
  source = new EventSource(api.CASE_STREAM_URL)
  source.addEventListener('ready', () => {
    connected.value = true
    scheduleRefresh()
  })
  source.onerror = () => {
    connected.value = false
  }
  for (const t of api.CASE_EVENT_TYPES) source.addEventListener(t, scheduleRefresh)
})

onUnmounted(() => {
  source?.close()
  source = null
  if (timer) clearTimeout(timer)
})
</script>

<template>
  <main class="page">
    <h1>案件（流程引擎除錯頁）</h1>
    <p class="sub">
      即時連線：<span :class="connected ? 'ok' : 'error'">{{
        connected ? '已連線' : '未連線'
      }}</span>
    </p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <section class="panel" data-test="inbox">
      <h2>待你處理（所有公司）</h2>
      <p v-if="inbox.questions.length === 0 && inbox.gates.length === 0">目前沒有</p>
      <div v-for="q in inbox.questions" :key="q.id" class="item" data-test="question">
        <div>
          <strong>{{ q.companyName }}・{{ q.caseTitle }}</strong
          >：{{ q.askedBy.departmentId }}
          <span v-if="q.via">（由 {{ q.via.departmentId }} 轉）</span>問：
        </div>
        <div class="text">{{ q.text }}</div>
        <form
          class="row"
          @submit.prevent="act(() => api.answerQuestion(q.id, answers[q.id] ?? ''))"
        >
          <input
            v-model="answers[q.id]"
            name="answer"
            size="40"
            placeholder="你的回答（一次一題）"
          />
          <button type="submit">回答</button>
        </form>
      </div>
      <div v-for="g in inbox.gates" :key="g.id" class="item" data-test="gate">
        <div>
          <strong>{{ g.companyName }}・{{ g.caseTitle }}</strong
          >：{{ gateLabel(g) }}
        </div>
        <template v-if="g.kind === 'plan'">
          <label v-for="o in g.options" :key="o.id" class="option">
            <input
              type="radio"
              :name="`opt-${g.id}`"
              :value="o.id"
              :checked="(chosen[g.id] ?? recommended(g)) === o.id"
              @change="chosen[g.id] = o.id"
            />
            {{ o.title }}<span v-if="o.recommended">（建議）</span>：{{ o.summary }}
          </label>
          <div class="row">
            <button
              type="button"
              data-test="approve-plan"
              @click="act(() => api.approvePlan(g.caseId, chosen[g.id] ?? recommended(g)))"
            >
              確認這個方案
            </button>
            <input v-model="comments[g.id]" size="30" placeholder="要改的地方" />
            <button
              type="button"
              @click="act(() => api.returnPlan(g.caseId, comments[g.id] ?? ''))"
            >
              退回規劃
            </button>
          </div>
        </template>
        <div v-else class="row">
          <button
            type="button"
            data-test="approve-close"
            @click="act(() => api.approveClose(g.caseId))"
          >
            點頭結案
          </button>
          <input v-model="comments[g.id]" size="30" placeholder="試用發現的問題" />
          <button type="button" @click="act(() => api.returnClose(g.caseId, comments[g.id] ?? ''))">
            還不結案
          </button>
        </div>
      </div>
    </section>

    <section class="panel">
      <h2>開案</h2>
      <form class="row" @submit.prevent="create">
        <label>
          公司
          <select v-model="companyId" name="company">
            <option v-for="c in activeCompanies" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </label>
        <label>標題 <input v-model="title" name="title" size="16" /></label>
        <label>想法 <input v-model="idea" name="idea" size="40" /></label>
        <button type="submit" :disabled="!companyId">提出</button>
      </form>
      <table v-if="cases.length > 0">
        <thead>
          <tr>
            <th>案件</th>
            <th>狀態</th>
            <th>流程</th>
            <th>問題</th>
            <th>工作項目</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="c in cases"
            :key="c.id"
            :class="{ sel: selected?.id === c.id }"
            data-test="case-row"
            @click="select(c.id)"
          >
            <td>{{ c.title }}</td>
            <td>{{ statusText[c.status] }}</td>
            <td>{{ c.flowId }}</td>
            <td>{{ c.openQuestions + c.openGates }}</td>
            <td>{{ c.workItems.done }} / {{ c.workItems.total }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section v-if="selected" class="panel" data-test="case">
      <h2>{{ selected.title }}（{{ statusText[selected.status] }}）</h2>
      <p>
        {{ selected.id }}・目前流程 {{ selected.flowId }}・要畫面：{{
          selected.needsUi ? '是' : '否'
        }}
        <button
          v-if="selected.status !== 'closed' && selected.status !== 'cancelled'"
          type="button"
          @click="act(() => api.cancelCase(selected!.id))"
        >
          取消案件
        </button>
      </p>
      <ul v-if="selected.workItems.length > 0">
        <li v-for="w in selected.workItems" :key="w.id">
          {{ w.id }} {{ w.title }}：{{ w.status }}（退件 {{ w.rejects }} 次）
        </li>
      </ul>
      <h3>時間軸</h3>
      <ol class="timeline" data-test="timeline">
        <li v-for="(t, i) in selected.timeline" :key="i">
          <small>{{ t.at.slice(11, 19) }}</small> {{ t.message }}
        </li>
      </ol>
      <h3>交接單（{{ selected.handoffs.length }}）</h3>
      <table>
        <thead>
          <tr>
            <th>種類</th>
            <th>從 → 到</th>
            <th>工作項目</th>
            <th>結論</th>
            <th>做了什麼／退件原因／問題</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="h in selected.handoffs.filter((x) => x.kind !== 'copy')" :key="h.id">
            <td>{{ h.kind }}</td>
            <td>{{ party(h.from) }} → {{ party(h.to) }}</td>
            <td>{{ h.workItemId ?? '' }}</td>
            <td>{{ h.decision }}</td>
            <td>{{ h.rejectReason ?? h.question ?? h.answer ?? h.done }}</td>
          </tr>
        </tbody>
      </table>
    </section>
  </main>
</template>

<style scoped>
.page {
  padding: 16px;
  max-width: 1200px;
}
.sub {
  color: #666;
}
.panel {
  border: 1px solid #ddd;
  padding: 12px;
  margin: 12px 0;
}
.row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.item {
  border-top: 1px dashed #ddd;
  padding: 8px 0;
}
.text {
  margin: 4px 0;
  font-weight: bold;
}
.option {
  display: block;
}
table {
  border-collapse: collapse;
  margin-top: 8px;
  width: 100%;
}
th,
td {
  border: 1px solid #ddd;
  padding: 4px 6px;
  text-align: left;
  font-size: 13px;
}
tr.sel {
  background: #eef;
}
tbody tr[data-test='case-row'] {
  cursor: pointer;
}
.timeline {
  font-size: 13px;
  max-height: 300px;
  overflow: auto;
}
.ok {
  color: green;
}
.error {
  color: #b00;
}
</style>
