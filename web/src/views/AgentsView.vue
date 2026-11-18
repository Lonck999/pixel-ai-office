<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { AgentStatus, FakeOutcome } from '@pixel-ai-office/shared'
import { useAgentsStore } from '@/stores/agents'
import { useCompaniesStore } from '@/stores/companies'

// agent 狀態除錯頁（#63）：看每個部門的 agent 即時狀態、派假工作。像素畫面是 #67
const store = useAgentsStore()
const companies = useCompaniesStore()
const prompt = ref('寫一份交付說明（假工作）')
const outcome = ref<FakeOutcome>('success')
const fiveHour = ref(100)
const weekly = ref(100)

const stateText: Record<AgentStatus['state'], string> = {
  idle: '閒置',
  queued: '排隊中',
  running: '工作中',
  waiting_user: '等你回答',
  waiting_handoff: '等別的部門',
  paused: '暫停',
}

const outcomeText: Record<FakeOutcome, string> = {
  success: '成功',
  fail: '失敗',
  'needs-user-input': '需要使用者回答',
}

const groups = computed(() => {
  const byCompany = new Map<string, AgentStatus[]>()
  for (const a of store.agents) {
    const list = byCompany.get(a.companyId) ?? []
    list.push(a)
    byCompany.set(a.companyId, list)
  }
  return [...byCompany.entries()].map(([id, agents]) => ({
    id,
    name: companies.companies.find((c) => c.id === id)?.name ?? id,
    agents,
  }))
})

function detail(a: AgentStatus): string {
  if (a.state === 'queued') return `第 ${a.queuePosition ?? '?'} 位`
  if (a.state === 'running' && a.activity)
    return `${a.activity.tool}（${a.activity.kind}）${a.activity.detail ? `：${a.activity.detail}` : ''}`
  if (a.state === 'waiting_user') return a.question ?? ''
  if (a.state === 'waiting_handoff') return a.waitingFor ? `等 ${a.waitingFor}` : ''
  if (a.state === 'paused') return a.pausedReason === 'quota' ? '額度不足' : '公司暫停'
  return a.lastOutcome ? `上次：${a.lastOutcome}` : ''
}

function canStart(a: AgentStatus): boolean {
  return a.state === 'idle' || a.state === 'waiting_user' || a.state === 'waiting_handoff'
}

function canCancel(a: AgentStatus): boolean {
  return a.runId !== null && ['queued', 'running', 'paused', 'waiting_user'].includes(a.state)
}

async function applyQuota(): Promise<void> {
  await store.setQuota(Number(fiveHour.value), Number(weekly.value))
}

onMounted(async () => {
  void companies.load()
  store.connect()
  await store.load()
  // 設定欄位先填目前的假額度
  fiveHour.value = store.quota?.snapshot?.fiveHour?.remainingPercent ?? 100
  weekly.value = store.quota?.snapshot?.weekly?.remainingPercent ?? 100
})

onUnmounted(() => {
  store.disconnect()
})
</script>

<template>
  <main class="page">
    <h1>agent 狀態（除錯頁）</h1>
    <p class="sub">
      登入方式：{{ store.auth }}（none = 沒有登入 Claude，只能跑假 agent）・即時連線：
      <span :class="store.connected ? 'ok' : 'error'">{{
        store.connected ? '已連線' : '未連線'
      }}</span>
    </p>

    <section class="panel">
      <div>
        名額：<strong data-test="slots">{{ store.slots.used }} / {{ store.slots.max }}</strong>
        在跑・排隊 {{ store.slots.queued }} 件
      </div>
      <div v-if="store.quota?.snapshot" data-test="quota">
        額度（{{ store.quota.snapshot.source }}）：5 小時剩
        {{ store.quota.snapshot.fiveHour?.remainingPercent ?? '?' }}%、每週剩
        {{ store.quota.snapshot.weekly?.remainingPercent ?? '?' }}%（{{
          store.quota.pauseAtPercent
        }}% 以下全部暫停）
      </div>
      <form class="row" @submit.prevent="applyQuota">
        <label>5 小時 % <input v-model.number="fiveHour" type="number" min="0" max="100" /></label>
        <label>每週 % <input v-model.number="weekly" type="number" min="0" max="100" /></label>
        <button type="submit">設定假額度</button>
      </form>
      <p v-if="store.quota?.paused" class="error" role="status" data-test="quota-paused">
        {{ store.quota.paused.reason }}
        <button type="button" @click="store.resumeQuota()">恢復</button>
      </p>
    </section>

    <section class="panel row">
      <label>工作內容 <input v-model="prompt" name="prompt" size="40" /></label>
      <label>
        假 agent 結果
        <select v-model="outcome" name="outcome">
          <option v-for="(text, key) in outcomeText" :key="key" :value="key">{{ text }}</option>
        </select>
      </label>
    </section>

    <p v-if="store.error" class="error" role="alert">{{ store.error }}</p>
    <p v-if="store.loading && store.agents.length === 0">載入中…</p>
    <p v-else-if="store.agents.length === 0" class="empty">還沒有公司，先到公司清單開一家。</p>

    <section v-for="g in groups" :key="g.id" class="company">
      <h2>
        {{ g.name }} <span class="sub">{{ g.id }}</span>
      </h2>
      <table class="list">
        <thead>
          <tr>
            <th>部門</th>
            <th>agent</th>
            <th>工具與工作說明</th>
            <th>狀態</th>
            <th>說明</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="a in g.agents"
            :key="`${a.departmentId}/${a.agentId}`"
            :data-agent="`${a.companyId}/${a.departmentId}/${a.agentId}`"
          >
            <td>{{ a.departmentName }}</td>
            <td>{{ a.agentName }}</td>
            <td class="sub tools">
              <div>{{ a.sdkTools.length > 0 ? a.sdkTools.join('、') : '（沒有工具）' }}</div>
              <div v-if="a.promptFile" class="prompt-file">{{ a.promptFile }}</div>
            </td>
            <td>
              <span class="state" :class="a.state">{{ stateText[a.state] }}</span>
            </td>
            <td class="sub">{{ detail(a) }}</td>
            <td class="actions">
              <button
                v-if="canStart(a)"
                type="button"
                :disabled="!prompt.trim()"
                @click="store.startFake(a, prompt, outcome)"
              >
                開始假工作
              </button>
              <button
                v-if="canCancel(a) && a.runId"
                type="button"
                class="danger"
                @click="store.cancel(a.runId)"
              >
                取消
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="panel">
      <h2>最近事件</h2>
      <ol class="events">
        <li v-for="line in store.recent" :key="line.id">{{ line.text }}</li>
      </ol>
    </section>
  </main>
</template>

<style scoped>
.page {
  max-width: 1100px;
  margin: 0 auto;
  padding: 24px 16px;
}
.panel {
  border: 1px solid #ddd;
  border-radius: 6px;
  padding: 12px;
  margin-bottom: 12px;
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: end;
}
.list {
  width: 100%;
  border-collapse: collapse;
}
.list th,
.list td {
  border-bottom: 1px solid #ddd;
  padding: 6px 8px;
  text-align: left;
  vertical-align: top;
}
.actions {
  display: flex;
  gap: 6px;
}
.state {
  border-radius: 4px;
  padding: 0 6px;
  background: #eee;
}
.state.running {
  background: #b7e4c7;
}
.state.queued {
  background: #ffe08a;
}
.state.waiting_user {
  background: #ffb4a2;
}
.state.waiting_handoff {
  background: #cdb4db;
}
.state.paused {
  background: #ced4da;
}
.prompt-file {
  font-family: monospace;
  font-size: 0.85em;
  opacity: 0.8;
}
.sub {
  font-size: 12px;
  color: #666;
  word-break: break-all;
}
.error {
  color: #b00020;
}
.ok {
  color: #2d6a4f;
}
.danger {
  color: #b00020;
}
.empty {
  color: #666;
}
.events {
  max-height: 300px;
  overflow: auto;
  font-size: 13px;
}
</style>
