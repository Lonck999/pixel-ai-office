<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  CaseGate,
  CaseQuestion,
  CaseStatus,
  CaseSummary,
  FlowCase,
  Handoff,
  InboxResponse,
  QuestionChoice,
  RequirementVersion,
} from '@pixel-ai-office/shared'
import * as api from '@/api/cases'
import * as libApi from '@/api/library'
import { RouterLink, useRoute } from 'vue-router'
import CaseExportDialog from '@/components/CaseExportDialog.vue'
import CasePrPanel from '@/components/CasePrPanel.vue'
import { useCompaniesStore } from '@/stores/companies'

// 案件除錯頁（#64）：開案、即時看時間軸、回答問題、確認規劃、點頭結案。沒有像素畫面
const companies = useCompaniesStore()
// 測試裡沒有掛 router 時 useRoute() 是 undefined
const route = useRoute() as ReturnType<typeof useRoute> | undefined
const companyId = ref('')
const title = ref('')
const idea = ref('做一個記帳的小工具')
// #101 案件種類：一般（做功能、改東西）／優化（整個案件都是優化，要有現成的專案）
const kind = ref<'standard' | 'optimize'>('standard')
const goals = ref('')
const goalScopes = ref<string[]>([])
const SCOPES = [
  { id: 'performance', label: '效能' },
  { id: 'refactor', label: '重構' },
  { id: 'dependencies', label: '套件' },
  { id: 'tests', label: '補測試' },
]
const BASELINE_RESULT: Record<string, string> = {
  pass: '通過',
  fail: '失敗',
  'not-runnable': '這個環境跑不起來',
  'not-present': '專案沒有這個指令',
}
const BASELINE_STATUS: Record<string, string> = {
  running: '測試工程師正在跑（架構師與工作項目等它跑完）',
  done: '跑完了',
  skipped: '沒有跑',
  failed: '沒有跑出結果',
}
const cases = ref<CaseSummary[]>([])
const selected = ref<FlowCase | null>(null)
const inbox = ref<InboxResponse>({ questions: [], gates: [], late: [] })
const answers = ref<Record<string, string>>({})
const comments = ref<Record<string, string>>({})
const chosen = ref<Record<string, string>>({})
const change = ref('')
const changeReason = ref('')
const error = ref<string | null>(null)
const connected = ref(false)
/** 開著「匯出成品」對話框的案件（#93） */
const exporting = ref<{ id: string; title: string } | null>(null)
let source: EventSource | null = null
let timer: ReturnType<typeof setTimeout> | null = null

const statusText: Record<CaseStatus, string> = {
  active: '進行中',
  waiting_plan_approval: '等你確認規劃書',
  waiting_architecture_approval: '等你核准架構文件',
  waiting_close_approval: '等你點頭結案',
  closed: '已結案',
  cancelled: '已取消',
}

// #94 整體驗收
const ACCEPTANCE_STATUS: Record<FlowCase['acceptanceRounds'][number]['status'], string> = {
  running: '驗收中',
  passed: '通過',
  failed: '沒過（修正中）',
  accepted: '沒過，你決定照現在的結果結案',
  cancelled: '不算（中途有新工作）',
  superseded: '不算（之後又有新工作，要再驗一次）',
}
const ACCEPTANCE_RESULT = { pass: '通過', fail: '不過', 'not-verifiable': '無法驗證' } as const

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
    selected.value =
      kind.value === 'optimize'
        ? await api.createCase(companyId.value, title.value, '', {
            goals: goals.value,
            scopes: goalScopes.value,
          })
        : await api.createCase(companyId.value, title.value, idea.value)
  })
}

/** 選到的案件那家公司匯入的來源（不是匯入的公司 = null，沒有「推回 GitHub」） */
const selectedSource = computed(
  () => companies.companies.find((c) => c.id === selected.value?.companyId)?.source ?? null,
)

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
  if (g.kind === 'change') return '需求變更等你決定（看過影響評估才改）'
  if (g.kind === 'skill') return `外來技能「${g.skillId ?? ''}」等你點頭才放進共用技能庫`
  if (g.kind === 'architecture') return '架構文件等你核准（核准後排程直接派工，不用再問你）'
  return g.kind === 'plan' ? '規劃書等你確認' : '完成報告等你點頭結案'
}

const priorityText: Record<string, string> = { must: '必要', important: '重要', nice: '加分' }

/** #92 優化工作項目：從哪來、優化前後數據、有沒有改善 */
const optimizationTrigger: Record<string, string> = {
  schedule: '排程排的優化',
  verification: '驗證提出的優化',
  review: '審查提出的優化',
  holistic: '整體優化',
}
function optimizationText(w: FlowCase['workItems'][number]): string {
  const o = w.optimization
  if (!o) return ''
  const metrics = o.metrics.map((m) => `${m.name} ${m.before}→${m.after} ${m.unit}`).join('；')
  const verdict = o.improved === null ? '還沒交數據' : o.improved ? '有改善' : '沒有改善'
  return `${optimizationTrigger[o.trigger] ?? o.trigger}：${o.target}（${verdict}${metrics ? `：${metrics}` : ''}）`
}

const versionStatus: Record<RequirementVersion['status'], string> = {
  current: '現行',
  superseded: '已被取代',
  proposed: '草稿（等你決定）',
  declined: '不採用',
}

async function submitChange(): Promise<void> {
  if (!selected.value || !change.value.trim()) return
  const id = selected.value.id
  await act(async () => {
    selected.value = await api.submitChangeRequest(id, change.value, changeReason.value)
    change.value = ''
    changeReason.value = ''
  })
}

function answerWith(q: CaseQuestion, choice?: QuestionChoice): Promise<void> {
  return act(() => api.answerQuestion(q.id, answers.value[q.id] ?? '', choice?.id, choice?.agentId))
}

function recommended(g: CaseGate): string {
  return g.options.find((o) => o.recommended)?.id ?? g.options[0]?.id ?? ''
}

watch(companyId, () => void refresh())

onMounted(async () => {
  await companies.load()
  // 辦公室畫面（#66）點「去回答」會帶 ?company=<公司 id>&case=<案件 id>
  const query = route?.query ?? {}
  const qCompany = typeof query.company === 'string' ? query.company : ''
  const qCase = typeof query.case === 'string' ? query.case : ''
  companyId.value = activeCompanies.value.some((c) => c.id === qCompany)
    ? qCompany
    : (activeCompanies.value[0]?.id ?? '')
  await refresh()
  if (qCase) await select(qCase)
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
      <div v-if="(inbox.late ?? []).length > 0" class="late" data-test="late" role="status">
        <strong>進度落後（專案經理通知，不用回答）</strong>
        <ul>
          <li v-for="l in inbox.late" :key="`${l.caseId}-${l.workItemId}`">
            {{ l.companyName }}・{{ l.caseTitle }}：工作項目「{{ l.title }}」<span v-if="l.role"
              >（{{ l.role }}）</span
            >預計 {{ l.dueAt.slice(0, 16).replace('T', ' ') }} 前完成，還沒做完
          </li>
        </ul>
      </div>
      <div v-for="q in inbox.questions" :key="q.id" class="item" data-test="question">
        <div>
          <strong>{{ q.companyName }}・{{ q.caseTitle }}</strong
          >：{{ q.askedBy.departmentId }}
          <span v-if="q.via">（由 {{ q.via.departmentId }} 轉）</span>問：
        </div>
        <div class="text">{{ q.text }}</div>
        <div v-if="q.choices.length > 0" class="row" data-test="choices">
          <button
            v-for="ch in q.choices.filter((x) => x.id !== 'instruct')"
            :key="`${ch.id}-${ch.agentId ?? ''}`"
            type="button"
            :data-test="`choice-${ch.id}`"
            @click="answerWith(q, ch)"
          >
            {{ ch.label }}
          </button>
        </div>
        <form class="row" @submit.prevent="answerWith(q)">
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
        <template v-else-if="g.kind === 'architecture'">
          <pre class="detail" data-test="architecture-detail">{{ g.detail }}</pre>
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
              data-test="approve-architecture"
              @click="
                act(() =>
                  api.approveArchitecture(g.caseId, {
                    optionId: g.options.length > 0 ? (chosen[g.id] ?? recommended(g)) : undefined,
                    comment: comments[g.id] ?? '',
                  }),
                )
              "
            >
              核准架構
            </button>
            <input v-model="comments[g.id]" size="30" placeholder="意見（要求修改時一定要寫）" />
            <button
              type="button"
              data-test="return-architecture"
              :disabled="!(comments[g.id] ?? '').trim()"
              @click="act(() => api.returnArchitecture(g.caseId, comments[g.id] ?? ''))"
            >
              要求修改
            </button>
          </div>
        </template>
        <template v-else-if="g.kind === 'change'">
          <pre class="detail" data-test="change-detail">{{ g.detail }}</pre>
          <div class="row">
            <button
              type="button"
              data-test="approve-change"
              @click="act(() => api.approveChange(g.changeRequestId ?? ''))"
            >
              同意，照新的需求改
            </button>
            <input v-model="comments[g.id]" size="30" placeholder="不同意的原因（可不寫）" />
            <button
              type="button"
              data-test="decline-change"
              @click="act(() => api.declineChange(g.changeRequestId ?? '', comments[g.id] ?? ''))"
            >
              不同意，維持原本的需求
            </button>
          </div>
        </template>
        <template v-else-if="g.kind === 'skill'">
          <pre class="detail" data-test="skill-detail">{{ g.detail }}</pre>
          <div class="row">
            <button
              type="button"
              data-test="approve-skill"
              @click="act(() => libApi.approveSkill(g.skillId ?? '', comments[g.id] ?? ''))"
            >
              同意，放進技能庫
            </button>
            <input v-model="comments[g.id]" size="30" placeholder="意見（可不寫）" />
            <button
              type="button"
              data-test="reject-skill"
              @click="act(() => libApi.rejectSkill(g.skillId ?? '', comments[g.id] ?? ''))"
            >
              不同意
            </button>
            <RouterLink to="/skills">到技能庫看</RouterLink>
          </div>
        </template>
        <template v-else>
          <!-- #94：結案確認附整體驗收的結果（幾項通過、無法驗證的項目） -->
          <pre v-if="g.detail" class="detail" data-test="close-detail">{{ g.detail }}</pre>
          <div class="row">
            <button
              type="button"
              data-test="approve-close"
              @click="act(() => api.approveClose(g.caseId))"
            >
              點頭結案
            </button>
            <input v-model="comments[g.id]" size="30" placeholder="試用發現的問題" />
            <button
              type="button"
              @click="act(() => api.returnClose(g.caseId, comments[g.id] ?? ''))"
            >
              還不結案
            </button>
          </div>
        </template>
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
        <label>
          種類
          <select v-model="kind" name="kind" data-test="case-kind">
            <option value="standard">一般（做功能、改東西）</option>
            <option value="optimize">優化（現有的東西變快、變乾淨、補測試）</option>
          </select>
        </label>
        <label>標題 <input v-model="title" name="title" size="16" /></label>
        <label v-if="kind === 'standard'"
          >想法 <input v-model="idea" name="idea" size="40"
        /></label>
        <template v-else>
          <label
            >優化目標
            <input
              v-model="goals"
              name="goals"
              size="40"
              data-test="case-goals"
              placeholder="例如：報表產生時間減半、打包大小少 30%"
          /></label>
          <span class="scopes" data-test="case-scopes">
            <label v-for="s in SCOPES" :key="s.id" class="check">
              <input v-model="goalScopes" type="checkbox" :value="s.id" />{{ s.label }}
            </label>
          </span>
        </template>
        <button
          type="submit"
          :disabled="!companyId || (kind === 'optimize' ? !goals.trim() : !idea.trim())"
        >
          提出
        </button>
      </form>
      <p v-if="kind === 'optimize'" class="sub" data-test="optimize-hint">
        優化案件要有現成的專案（工作區是空的會開不成）：需求分析把目標變成可以量的驗收條件 →
        架構師寫現況分析與優化計畫給你核准 → 以優化工程師為主，每一項都要交優化前後的數據。
      </p>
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
            <td>
              {{ c.title }}
              <span v-if="c.kind === 'optimize'" class="tag" data-test="kind-tag">優化</span>
              <span v-if="c.pullRequestUrl" class="tag pr-tag" data-test="pr-tag">PR</span>
            </td>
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
        <!-- #93：任何狀態都能匯出 main 現在的內容；還沒結案的在對話框裡標成「還沒完成的版本」 -->
        <button
          type="button"
          data-test="export-open"
          @click="exporting = { id: selected.id, title: selected.title }"
        >
          匯出成品
        </button>
      </p>
      <p v-if="selected.kind === 'optimize'" data-test="case-goals-view">
        <span class="tag">優化案件</span> 目標：{{ selected.goals?.text }}
        <span v-if="(selected.goals?.scopes ?? []).length > 0" class="sub"
          >（範圍：{{
            (selected.goals?.scopes ?? [])
              .map((x) => SCOPES.find((s) => s.id === x)?.label ?? x)
              .join('、')
          }}）</span
        >
      </p>
      <!-- #101 基準：接手現有專案時，開工前在 main 上跑專案既有的安裝、測試、建置、檢查 -->
      <section v-if="selected.baseline" class="baseline" data-test="baseline">
        <h3>
          基準（開工前在原本的程式上跑的結果）：{{
            BASELINE_STATUS[selected.baseline.status] ?? selected.baseline.status
          }}
          <span v-if="selected.baseline.commit" class="sub"
            >main {{ selected.baseline.commit.slice(0, 7) }}</span
          >
        </h3>
        <p v-if="selected.baseline.note" class="sub">{{ selected.baseline.note }}</p>
        <table v-if="selected.baseline.commands.length > 0" data-test="baseline-commands">
          <thead>
            <tr>
              <th>種類</th>
              <th>指令</th>
              <th>結果</th>
              <th>花多久</th>
              <th>摘要</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(b, i) in selected.baseline.commands" :key="i">
              <td>{{ b.kind }}</td>
              <td>
                <code>{{ b.command || '—' }}</code>
              </td>
              <td :class="b.result === 'fail' || b.result === 'not-runnable' ? 'error' : ''">
                {{ BASELINE_RESULT[b.result] ?? b.result }}
              </td>
              <td>{{ b.durationSeconds > 0 ? `${Math.round(b.durationSeconds)} 秒` : '—' }}</td>
              <td>{{ b.summary }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="selected.baseline.status === 'done'" data-test="baseline-failing">
          <template v-if="selected.baseline.failingTests.length > 0">
            基準就已經失敗的測試（{{ selected.baseline.failingTests.length }}
            個，<strong>不算在這個案件上</strong>；之後只有新的失敗才算）：
            <ul>
              <li v-for="t in selected.baseline.failingTests" :key="t">{{ t }}</li>
            </ul>
          </template>
          <template v-else>基準沒有失敗的測試：之後任何測試沒過都算這個案件造成的。</template>
        </p>
        <div
          v-if="selected.baseline.notVerifiable.length > 0"
          class="late"
          data-test="baseline-not-verifiable"
        >
          <strong>這個環境沒辦法驗證的（要你自己確認）</strong>
          <ul>
            <li v-for="t in selected.baseline.notVerifiable" :key="t">{{ t }}</li>
          </ul>
        </div>
      </section>
      <!-- #100 推回 GitHub：只有從 GitHub 匯入的公司才有；要你按才會推 -->
      <CasePrPanel
        v-if="selectedSource"
        :case-id="selected.id"
        :source="selectedSource"
        :pull-request="selected.pullRequest ?? null"
        @changed="refresh"
      />
      <table v-if="selected.workItems.length > 0" data-test="work-items">
        <thead>
          <tr>
            <th>工作項目</th>
            <th>角色</th>
            <th>優先</th>
            <th>依賴</th>
            <th>預計完成</th>
            <th>狀態</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="w in selected.workItems" :key="w.id" data-test="work-item-row">
            <td>
              {{ w.id }} {{ w.title }}
              <span v-if="w.scaffold" data-test="work-item-scaffold">（專案骨架）</span>
              <div v-if="w.covers && w.covers.length > 0" data-test="work-item-covers">
                驗收條件：{{ w.covers.join('、') }}
              </div>
            </td>
            <td>{{ w.role ?? '' }}</td>
            <td>{{ w.priority ? priorityText[w.priority] : '' }}</td>
            <td>{{ w.dependsOn.join('、') }}</td>
            <td>
              {{ w.dueAt ? w.dueAt.slice(0, 16).replace('T', ' ') : '' }}
              <span v-if="w.estimateMinutes">（估 {{ w.estimateMinutes }} 分鐘）</span>
              <span v-if="w.lateNotifiedAt && w.status === 'open'" class="error">（落後）</span>
            </td>
            <td>
              {{ w.status }}（退件 {{ w.rejects }} 次<span v-if="w.redoCount"
                >、需求變更重做 {{ w.redoCount }} 次</span
              ><span v-if="w.source === 'mismatch'">、文件對不上而開的</span
              ><span v-if="w.skipReason">、{{ w.skipReason }}</span
              >）
              <div v-if="w.mergeConflict" class="error" data-test="work-item-conflict">
                合併有衝突，工程師處理中：{{ w.mergeConflict.files.join('、') }}
              </div>
              <div v-if="w.optimization" data-test="work-item-optimization">
                {{ optimizationText(w) }}
              </div>
            </td>
          </tr>
        </tbody>
      </table>

      <h3>需求文件版本</h3>
      <p v-if="selected.requirementVersions.length === 0">還沒有需求文件</p>
      <table v-else data-test="versions">
        <thead>
          <tr>
            <th>版本</th>
            <th>狀態</th>
            <th>日期</th>
            <th>為什麼改</th>
            <th>誰改</th>
            <th>改了什麼</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="v in selected.requirementVersions" :key="v.version" data-test="version-row">
            <td>v{{ v.version }}</td>
            <td>{{ versionStatus[v.status] }}</td>
            <td>{{ v.createdAt.slice(0, 16).replace('T', ' ') }}</td>
            <td>{{ v.reason }}</td>
            <td>
              {{ v.departmentId }}<span v-if="v.agentId">／{{ v.agentId }}</span>
            </td>
            <td>{{ v.diffSummary }}</td>
          </tr>
        </tbody>
      </table>
      <form
        v-if="selected.status !== 'closed' && selected.status !== 'cancelled'"
        class="row"
        data-test="change-form"
        @submit.prevent="submitChange"
      >
        <label>需求要改什麼 <input v-model="change" name="change" size="36" /></label>
        <label>為什麼 <input v-model="changeReason" name="changeReason" size="20" /></label>
        <button type="submit" :disabled="!change.trim()">提出需求變更</button>
      </form>
      <ul v-if="selected.changeRequests.length > 0" data-test="change-requests">
        <li v-for="cr in selected.changeRequests" :key="cr.id">
          {{ cr.id }}「{{ cr.change }}」：{{ cr.status }}
          <span v-if="cr.impact"
            >（{{ cr.impact.summary }}；多 {{ cr.impact.extraHours }} 小時、{{
              cr.impact.extraCost
            }}
            {{ cr.impact.currency }}）</span
          >
        </li>
      </ul>

      <template v-if="selected.reassignments.length > 0">
        <h3>改派</h3>
        <ul data-test="reassignments">
          <li v-for="r in selected.reassignments" :key="r.id">
            {{ r.at.slice(11, 19) }} {{ r.departmentId }} {{ r.workItemId ?? '' }}：{{
              r.fromAgentId ?? '?'
            }}
            → {{ r.toAgentId }}（{{ r.trigger }}）{{ r.reason }}
          </li>
        </ul>
      </template>

      <template v-if="selected.mismatches.length > 0">
        <h3>文件與實際對不上</h3>
        <ul data-test="mismatches">
          <li v-for="m in selected.mismatches" :key="m.id">
            {{ m.document }}：文件寫「{{ m.says }}」，實際「{{ m.reality }}」→
            {{ m.classification ?? '判斷中' }}／{{ m.status }}
          </li>
        </ul>
      </template>
      <!-- #94 整體驗收：每一輪逐項的結果 -->
      <template v-if="(selected.acceptanceRounds ?? []).length > 0">
        <h3>整體驗收</h3>
        <div
          v-for="r in selected.acceptanceRounds"
          :key="r.round"
          class="acceptance-round"
          data-test="acceptance-round"
        >
          <p>
            第 {{ r.round }} 輪：{{ ACCEPTANCE_STATUS[r.status] }}
            <span v-if="r.requirementVersion">（照需求文件 v{{ r.requirementVersion }}）</span>
            <span v-if="r.fixWorkItemIds.length > 0">
              ；修正工作項目 {{ r.fixWorkItemIds.join('、') }}
            </span>
          </p>
          <table v-if="r.results.length > 0">
            <thead>
              <tr>
                <th>編號</th>
                <th>驗收條件</th>
                <th>結果</th>
                <th>怎麼驗的／證據</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="x in r.results" :key="x.id" :data-result="x.result">
                <td>{{ x.id }}</td>
                <td>{{ x.text }}</td>
                <td>
                  {{ ACCEPTANCE_RESULT[x.result] }}
                  <span v-if="x.result === 'fail' && x.fixRole">（交給 {{ x.fixRole }}）</span>
                </td>
                <td>{{ x.howVerified }}{{ x.evidence ? `｜${x.evidence}` : '' }}</td>
              </tr>
            </tbody>
          </table>
          <ul v-if="r.fullTests.length > 0">
            <li v-for="t in r.fullTests" :key="t.agentId">
              完整測試（{{ t.agentId }}）：{{ t.command }} → {{ t.passed ? '通過' : '沒過' }}
              {{ t.summary }}
            </li>
          </ul>
        </div>
      </template>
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
    <CaseExportDialog
      v-if="exporting"
      :case-id="exporting.id"
      :case-title="exporting.title"
      @close="exporting = null"
    />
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
.detail {
  white-space: pre-wrap;
  background: #f7f7f7;
  padding: 6px;
  margin: 4px 0;
  font-size: 13px;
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
.tag {
  font-size: 12px;
  background: #dbeafe;
  color: #1e3a8a;
  border-radius: 4px;
  padding: 0 4px;
}
.pr-tag {
  background: #dcfce7;
  color: #166534;
}
.scopes {
  display: flex;
  gap: 8px;
}
.check {
  display: flex;
  align-items: center;
  gap: 2px;
}
.baseline {
  margin: 8px 0;
  padding: 8px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #f8fafc;
}
.baseline h3 {
  margin: 0 0 4px;
  font-size: 15px;
}
.baseline ul {
  margin: 4px 0;
  padding-left: 18px;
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
.late {
  background: #fff4e0;
  border: 1px solid #f0c060;
  padding: 6px 8px;
  margin: 6px 0;
}
.error {
  color: #b00;
}
</style>
