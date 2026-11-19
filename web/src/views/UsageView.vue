<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { BillingMode, UsageResponse } from '@pixel-ai-office/shared'
import * as api from '@/api/library'
import { useCompaniesStore } from '@/stores/companies'

// 用量與費用（#69）：看得到每家公司、每個部門花了多少。金額一律是「估算」；訂閱模式只看用量
const companies = useCompaniesStore()
const groupBy = ref('company')
const companyId = ref('')
const from = ref('')
const to = ref('')
const data = ref<UsageResponse | null>(null)
const error = ref<string | null>(null)

const groups: Array<[string, string]> = [
  ['company', '公司'],
  ['department', '部門'],
  ['agent', 'agent'],
  ['case', '案件'],
  ['run', '每次工作'],
  ['day', '日期'],
]
const money = computed(() => data.value?.billingMode === 'api')

function fail(err: unknown): void {
  error.value = err instanceof Error ? err.message : String(err)
}

async function load(): Promise<void> {
  error.value = null
  try {
    data.value = await api.getUsage({
      groupBy: groupBy.value,
      companyId: companyId.value || undefined,
      from: from.value || undefined,
      to: to.value || undefined,
    })
  } catch (err) {
    fail(err)
  }
}

async function setMode(mode: BillingMode): Promise<void> {
  try {
    await api.updatePlatformSettings({ billingMode: mode })
    await load()
  } catch (err) {
    fail(err)
  }
}

const n = (x: number) => x.toLocaleString('zh-TW')
const usd = (x: number | null) => (x === null ? '—' : `US$ ${x.toFixed(4)}`)
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} 秒`

onMounted(async () => {
  await companies.load().catch(() => undefined)
  await load()
})
</script>

<template>
  <main class="page">
    <h1>用量與費用</h1>
    <p class="sub">
      依 runner 回報的用量（token：輸入、輸出、快取讀、快取寫）與花的時間加總。
      <strong>金額是估算</strong>（照價格表算，不是帳單）；用 Claude
      訂閱時是額度制，只看用量、不顯示金額。
    </p>
    <p v-if="error" class="error" data-test="error">{{ error }}</p>
    <form class="row panel" @submit.prevent="load">
      <label
        >分組
        <select v-model="groupBy" data-test="group-by" @change="load">
          <option v-for="[k, label] in groups" :key="k" :value="k">{{ label }}</option>
        </select>
      </label>
      <select v-model="companyId" data-test="u-company" @change="load">
        <option value="">所有公司</option>
        <option v-for="c in companies.companies" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
      <input v-model="from" type="date" title="從" />
      <input v-model="to" type="date" title="到" />
      <button type="submit">查詢</button>
      <span class="mode">
        計費方式：
        <button
          type="button"
          data-test="mode-subscription"
          :class="{ on: data?.billingMode === 'subscription' }"
          @click="setMode('subscription')"
        >
          訂閱（只看用量）
        </button>
        <button
          type="button"
          data-test="mode-api"
          :class="{ on: data?.billingMode === 'api' }"
          @click="setMode('api')"
        >
          API（看估算金額）
        </button>
      </span>
    </form>
    <template v-if="data">
      <div class="cards" data-test="totals">
        <div><span>工作</span>{{ n(data.totals.runs) }} 件</div>
        <div><span>輸入 token</span>{{ n(data.totals.inputTokens) }}</div>
        <div><span>輸出 token</span>{{ n(data.totals.outputTokens) }}</div>
        <div>
          <span>快取讀／寫</span>{{ n(data.totals.cacheReadTokens) }}／{{
            n(data.totals.cacheCreationTokens)
          }}
        </div>
        <div><span>時間</span>{{ secs(data.totals.durationMs) }}</div>
        <div v-if="money" class="est">
          <span>估算費用</span>{{ usd(data.totals.estimatedCostUsd) }}
        </div>
        <div v-else class="est"><span>費用</span>訂閱制，不按用量計費</div>
      </div>
      <table data-test="usage">
        <thead>
          <tr>
            <th>{{ groups.find((g) => g[0] === data!.groupBy)?.[1] }}</th>
            <th>工作</th>
            <th>輸入</th>
            <th>輸出</th>
            <th>快取讀</th>
            <th>快取寫</th>
            <th>時間</th>
            <th v-if="money">估算費用</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in data.rows" :key="r.key" data-test="usage-row">
            <td>{{ r.label }}</td>
            <td>{{ n(r.runs) }}</td>
            <td>{{ n(r.inputTokens) }}</td>
            <td>{{ n(r.outputTokens) }}</td>
            <td>{{ n(r.cacheReadTokens) }}</td>
            <td>{{ n(r.cacheCreationTokens) }}</td>
            <td>{{ secs(r.durationMs) }}</td>
            <td v-if="money">{{ usd(r.estimatedCostUsd) }}（估算）</td>
          </tr>
          <tr v-if="data.rows.length === 0">
            <td :colspan="money ? 8 : 7">（沒有用量紀錄）</td>
          </tr>
        </tbody>
      </table>
      <p class="sub" data-test="pricing-note">價格表：{{ data.pricingNote }}</p>
    </template>
  </main>
</template>

<style scoped>
.page {
  padding: 16px;
  max-width: 1200px;
}
.sub {
  color: #666;
  font-size: 13px;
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
.mode button.on {
  font-weight: bold;
  background: #eef;
}
.cards {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  margin: 8px 0;
}
.cards div {
  border: 1px solid #ddd;
  padding: 6px 10px;
  min-width: 120px;
}
.cards span {
  display: block;
  color: #666;
  font-size: 12px;
}
.cards .est {
  background: #fff8e1;
}
table {
  border-collapse: collapse;
  width: 100%;
}
th,
td {
  border: 1px solid #ddd;
  padding: 4px 6px;
  text-align: left;
  font-size: 13px;
}
.error {
  color: #c00;
}
</style>
