<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { CompanyStatus, ContainerState, GithubStatusResponse } from '@pixel-ai-office/shared'
import { getGithubStatus } from '@/api/github'
import { useCompanyEvents } from '@/building/useCompanyEvents'
import CompanyUpgradeDialog from '@/components/CompanyUpgradeDialog.vue'
import { useCompaniesStore } from '@/stores/companies'
import { useUpgradeStore } from '@/stores/upgrade'

// 第一版的簡單公司清單（/companies）；像素大樓總覽在首頁（#67）
const store = useCompaniesStore()
// 部門分工升級（#89）：哪些公司有新版可升級、哪些可以還原
const upgrade = useUpgradeStore()
const upgradeTarget = ref<{ id: string; name: string } | null>(null)
// 即時更新：別的分頁、API 開／暫停／恢復／改優先／封存公司，表格馬上換掉那一筆（跟大樓總覽同一個 reducer）
const live = useCompanyEvents({
  onEvent: (e) => {
    store.applyEvent(e)
    upgrade.onCompanyEvent(e)
  },
  // 連上與重連時重抓清單（補上連線前、斷線期間的變化；較新的事件不會被舊清單蓋掉）
  onReady: () => {
    void store.load()
    void upgrade.load()
  },
})
const newName = ref('')
const newPriority = ref(false)
// 接手現有專案（#100）：主機有設允許清單才顯示來源倉庫的欄位
const github = ref<GithubStatusResponse | null>(null)
const newRepo = ref('')
const newBranch = ref('')

const eventText: Record<string, string> = {
  'source.imported': '匯入',
  'source.import-failed': '匯入失敗',
  'pr.pushed': '推回',
  'pr.blocked': '推回被擋下',
  'pr.failed': '推回沒做成',
}

const statusText: Record<CompanyStatus, string> = {
  active: '營運中',
  paused: '暫停',
  archived: '已封存',
}

const containerText: Record<ContainerState, string> = {
  'not-created': '尚未建立',
  created: '已建立（未啟動）',
  running: '執行中',
  paused: '已凍結',
  restarting: '重新啟動中',
  exited: '已停止',
  removing: '刪除中',
  dead: '異常',
  missing: '不存在',
  disabled: 'Docker 已關閉',
  error: '錯誤',
}

async function submit(): Promise<void> {
  const name = newName.value.trim()
  if (!name) return
  const repo = github.value?.enabled ? newRepo.value.trim() : ''
  const branch = newBranch.value.trim()
  const ok = await store.create({
    name,
    priority: newPriority.value,
    ...(repo ? { source: { repo, ...(branch ? { branch } : {}) } } : {}),
  })
  if (ok) {
    newName.value = ''
    newPriority.value = false
    newRepo.value = ''
    newBranch.value = ''
  }
}

function confirmArchive(id: string, name: string): void {
  if (window.confirm(`確定要結束「${name}」嗎？公司會封存、資料保留、不再顯示。`)) {
    void store.act(id, 'archive')
  }
}

onMounted(() => {
  void store.load()
  void upgrade.load()
  live.connect()
  // 舊的後端沒有這個 API：當成沒開
  void getGithubStatus().then(
    (s) => {
      github.value = s
    },
    () => {
      github.value = null
    },
  )
})
</script>

<template>
  <main class="page">
    <h1>公司清單</h1>

    <form class="create" @submit.prevent="submit">
      <label>
        公司名稱
        <input v-model="newName" name="name" maxlength="60" placeholder="例如：零用金系統" />
      </label>
      <label class="check">
        <input v-model="newPriority" type="checkbox" name="priority" />
        優先（排隊時插隊）
      </label>
      <template v-if="github?.enabled">
        <label data-test="source-repo">
          接手現有專案：GitHub 倉庫（不填 = 從空的開始）
          <input
            v-model="newRepo"
            name="repo"
            maxlength="300"
            size="34"
            placeholder="owner/name 或 https://github.com/owner/name"
          />
        </label>
        <label data-test="source-branch">
          分支（不填 = 預設分支）
          <input v-model="newBranch" name="branch" maxlength="200" size="14" placeholder="main" />
        </label>
      </template>
      <button type="submit" :disabled="!newName.trim() || store.busyId !== null">
        {{
          store.busyId === '__new__'
            ? newRepo.trim()
              ? '匯入中（倉庫大的話要等一下）…'
              : '開公司中…'
            : newRepo.trim() && github?.enabled
              ? '匯入並開公司'
              : '開新公司'
        }}
      </button>
    </form>
    <p v-if="github?.enabled" class="sub hint" data-test="source-hint">
      可以匯入的帳號／組織：{{ github.allowedOwners.join('、') }}。平台用這台電腦已經登入的 git
      把那個分支複製進公司工作區（完整歷史）；工作區裡沒有 remote、沒有憑證，agent 推不出去。<strong
        >客戶的專案要先得到對方同意才能匯入。</strong
      >
    </p>
    <p v-else-if="github" class="sub hint" data-test="source-disabled">
      「接手現有專案」（從 GitHub 匯入、開 PR 推回）沒有開：在主機的 .env 設
      <code>PAO_GITHUB_ALLOWED_OWNERS</code> 後重開平台才會出現欄位。
    </p>

    <p v-if="store.error" class="error" role="alert">{{ store.error }}</p>

    <div class="toolbar">
      <label class="check">
        <input v-model="store.includeArchived" type="checkbox" @change="store.load()" />
        顯示已封存
      </label>
      <button type="button" :disabled="store.loading" @click="store.load()">重新整理</button>
      <span class="sub" data-test="live">{{
        live.connected.value ? '即時更新中' : '即時更新未連線（可按重新整理）'
      }}</span>
    </div>

    <p v-if="store.loading && store.companies.length === 0">載入中…</p>
    <p v-else-if="store.companies.length === 0" class="empty">還沒有公司，先在上面開一家。</p>

    <table v-else class="list">
      <thead>
        <tr>
          <th>樓層</th>
          <th>公司</th>
          <th>狀態</th>
          <th>容器</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="c in store.companies" :key="c.id" :data-company="c.id">
          <td>{{ c.floor }}F</td>
          <td>
            {{ c.name }}
            <span v-if="c.priority" class="tag">優先</span>
            <div class="sub">{{ c.id }}</div>
            <div v-if="c.source" class="source" data-test="company-source">
              接手自 <strong>{{ c.source.repo }}</strong> 的分支
              <code>{{ c.source.baseBranch }}</code
              >（起點 <code :title="c.source.baseCommit">{{ c.source.baseCommit.slice(0, 7) }}</code
              >，{{ c.source.importedAt.slice(0, 10) }} 匯入，{{ c.source.fileCount }} 個檔案、{{
                c.source.commitCount
              }}
              個 commit）
              <details v-if="(c.timeline ?? []).length > 0" data-test="company-timeline">
                <summary>匯入與推回的紀錄（{{ c.timeline.length }}）</summary>
                <ul>
                  <li v-for="(t, i) in c.timeline" :key="i">
                    {{ t.at.slice(0, 16).replace('T', ' ') }}［{{ eventText[t.type] ?? t.type }}］{{
                      t.text
                    }}
                  </li>
                </ul>
              </details>
            </div>
            <a
              v-if="c.status !== 'archived'"
              class="office-link"
              :href="`/companies/${encodeURIComponent(c.id)}/office`"
              >看辦公室</a
            >
            <div v-if="c.status !== 'archived'" class="upgrade-row">
              <button
                v-if="upgrade.of(c.id)?.state === 'available'"
                type="button"
                class="upgrade-tag"
                data-testid="upgrade-available"
                @click="upgradeTarget = { id: c.id, name: c.name }"
              >
                有新版部門分工可升級
              </button>
              <button
                v-else-if="upgrade.of(c.id)?.rollbackAvailable"
                type="button"
                class="link"
                data-testid="upgrade-rollback-open"
                @click="upgradeTarget = { id: c.id, name: c.name }"
              >
                已升級（可還原）
              </button>
            </div>
          </td>
          <td>{{ statusText[c.status] }}</td>
          <td>
            {{ containerText[c.container.state] }}
            <div v-if="c.container.lastError" class="sub error">{{ c.container.lastError }}</div>
          </td>
          <td class="actions">
            <template v-if="c.status !== 'archived'">
              <button
                v-if="c.status === 'active'"
                type="button"
                :disabled="store.busyId !== null"
                @click="store.act(c.id, 'pause')"
              >
                暫停
              </button>
              <button
                v-else
                type="button"
                :disabled="store.busyId !== null"
                @click="store.act(c.id, 'resume')"
              >
                恢復
              </button>
              <button
                v-if="c.status === 'active' && c.container.state === 'error'"
                type="button"
                :disabled="store.busyId !== null"
                @click="store.act(c.id, 'resume')"
              >
                重試容器
              </button>
              <button
                type="button"
                class="danger"
                :disabled="store.busyId !== null"
                @click="confirmArchive(c.id, c.name)"
              >
                封存
              </button>
            </template>
            <span v-if="store.busyId === c.id">處理中…</span>
          </td>
        </tr>
      </tbody>
    </table>

    <CompanyUpgradeDialog
      v-if="upgradeTarget"
      :company-id="upgradeTarget.id"
      :company-name="upgradeTarget.name"
      @changed="upgrade.load()"
      @close="upgradeTarget = null"
    />
  </main>
</template>

<style scoped>
.page {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px 16px;
}
.create,
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: end;
  margin-bottom: 16px;
}
.create label {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.check {
  display: flex;
  align-items: center;
  gap: 4px;
}
.list {
  width: 100%;
  border-collapse: collapse;
}
.list th,
.list td {
  border-bottom: 1px solid #ddd;
  padding: 8px;
  text-align: left;
  vertical-align: top;
}
.actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.sub {
  font-size: 12px;
  color: #666;
  word-break: break-all;
}
.error {
  color: #b00020;
}
.tag {
  font-size: 12px;
  background: #ffe08a;
  border-radius: 4px;
  padding: 0 4px;
}
.danger {
  color: #b00020;
}
.empty {
  color: #666;
}
.hint {
  margin: -8px 0 16px;
  word-break: normal;
}
.source {
  font-size: 12px;
  color: #334155;
  margin: 4px 0;
  word-break: normal;
}
.source ul {
  margin: 4px 0;
  padding-left: 16px;
}
code {
  background: #e2e8f0;
  padding: 0 3px;
  border-radius: 3px;
}
.upgrade-row {
  margin-top: 4px;
}
.upgrade-tag {
  font-size: 12px;
  background: #fff4d6;
  border: 1px solid #e6c36a;
  color: #6b4b00;
  border-radius: 4px;
  cursor: pointer;
}
.link {
  font-size: 12px;
  background: none;
  border: none;
  color: #1d5a7a;
  text-decoration: underline;
  cursor: pointer;
  padding: 0;
}
</style>
