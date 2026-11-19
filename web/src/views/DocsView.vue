<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { CaseDocumentsSummary, DocumentView } from '@pixel-ai-office/shared'
import * as api from '@/api/library'
import { safeHtml } from '@/lib/safeHtml'
import { useCompaniesStore } from '@/stores/companies'

// 文件部門的文件（#69）：每個案件的交接文件（給 agent）＋白話摘要（給你），每次更新一版
const route = useRoute()
const router = useRouter()
const companies = useCompaniesStore()
const companyId = ref(String(route.params.id ?? ''))
const cases = ref<CaseDocumentsSummary[]>([])
const caseId = ref<string | null>(null)
const docs = ref<DocumentView[]>([])
const version = ref<number | null>(null)
const view = ref<'summary' | 'handover'>('summary')
const error = ref<string | null>(null)

function fail(err: unknown): void {
  error.value = err instanceof Error ? err.message : String(err)
}

async function load(): Promise<void> {
  error.value = null
  cases.value = []
  docs.value = []
  if (!companyId.value) return
  try {
    cases.value = (await api.listCompanyDocs(companyId.value)).cases
    if (!caseId.value && cases.value[0]) caseId.value = cases.value[0].caseId
    if (caseId.value) await openCase(caseId.value)
  } catch (err) {
    fail(err)
  }
}

async function openCase(id: string): Promise<void> {
  caseId.value = id
  try {
    docs.value = (await api.getCaseDocs(companyId.value, id)).documents
    version.value = docs.value[0]?.version ?? null
  } catch (err) {
    fail(err)
  }
}

const current = (): DocumentView | undefined => docs.value.find((d) => d.version === version.value)

watch(
  () => route.params.id,
  (id) => {
    companyId.value = String(id ?? '')
    caseId.value = null
    void load()
  },
)
function pick(id: string): void {
  void router.push(`/companies/${encodeURIComponent(id)}/docs`)
}

onMounted(async () => {
  await companies.load().catch(() => undefined)
  await load()
})
</script>

<template>
  <main class="page">
    <h1>文件</h1>
    <label
      >公司
      <select
        :value="companyId"
        data-test="doc-company"
        @change="pick(($event.target as HTMLSelectElement).value)"
      >
        <option value="" disabled>選一家公司</option>
        <option v-for="c in companies.companies" :key="c.id" :value="c.id">
          {{ c.name }}（{{ c.id }}）
        </option>
      </select>
    </label>
    <p class="sub">
      文件部門每一關做完就更新：<strong>交接文件</strong>給接手的 agent 看（格式固定），
      <strong>白話摘要</strong>給你看。同一份也寫在公司工作區的
      <code>docs/cases/&lt;案件&gt;/</code>（容器裡 <code>/workspace/docs/cases/</code>）。
    </p>
    <p v-if="error" class="error" data-test="error">{{ error }}</p>
    <div class="layout">
      <aside>
        <h2>案件</h2>
        <ul data-test="doc-cases">
          <li
            v-for="c in cases"
            :key="c.caseId"
            :class="{ sel: c.caseId === caseId }"
            data-test="doc-case"
            @click="openCase(c.caseId)"
          >
            <strong>{{ c.caseTitle }}</strong>
            <div class="sub">
              {{ c.versions }} 版・{{ c.latestAt.slice(0, 16).replace('T', ' ') }}
            </div>
            <div class="clip">{{ c.latestSummary }}</div>
          </li>
          <li v-if="cases.length === 0">（還沒有文件）</li>
        </ul>
      </aside>
      <section v-if="docs.length > 0" class="doc">
        <div class="row">
          <label
            >版本
            <select v-model.number="version" data-test="doc-version">
              <option v-for="d in docs" :key="d.version" :value="d.version">
                第 {{ d.version }} 版（{{ d.createdAt.slice(0, 16).replace('T', ' ') }}）
              </option>
            </select>
          </label>
          <button type="button" :class="{ on: view === 'summary' }" @click="view = 'summary'">
            白話摘要
          </button>
          <button
            type="button"
            data-test="show-handover"
            :class="{ on: view === 'handover' }"
            @click="view = 'handover'"
          >
            交接文件（給 agent）
          </button>
        </div>
        <template v-if="current()">
          <p class="sub">
            工作區檔案：
            <span v-for="(f, i) in current()!.workspaceFiles" :key="f"
              ><span v-if="i > 0">、</span><code>{{ f }}</code></span
            >
          </p>
          <!-- eslint-disable-next-line vue/no-v-html -- 後端轉好並跳脫、前端再用 DOMPurify 過濾 -->
          <article
            class="md"
            data-test="doc-html"
            v-html="safeHtml(view === 'summary' ? current()!.summaryHtml : current()!.handoverHtml)"
          />
        </template>
      </section>
    </div>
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
.layout {
  display: grid;
  grid-template-columns: 280px 1fr;
  gap: 16px;
}
aside ul {
  list-style: none;
  padding: 0;
}
aside li {
  border: 1px solid #ddd;
  padding: 6px;
  margin-bottom: 6px;
  cursor: pointer;
}
aside li.sel {
  background: #eef;
}
.clip {
  font-size: 13px;
  max-height: 3.2em;
  overflow: hidden;
}
.row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
button.on {
  font-weight: bold;
}
.md {
  border: 1px solid #eee;
  padding: 8px 16px;
  background: #fcfcfc;
}
.md :deep(table) {
  border-collapse: collapse;
}
.md :deep(th),
.md :deep(td) {
  border: 1px solid #ddd;
  padding: 3px 6px;
}
.error {
  color: #c00;
}
</style>
